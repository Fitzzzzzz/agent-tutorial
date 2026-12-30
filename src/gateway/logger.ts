import fs from 'node:fs';
import path from 'node:path';
import type {
  GatewayMetricsSummary,
  GatewayRequestLog,
  TenantMetrics,
  TraceCorrelationView,
  UpstreamMetrics,
} from './types.js';

export interface AccessLogStoreOptions {
  logDir?: string;
  maxBufferSize?: number;
  onLog?: (entry: GatewayRequestLog) => void;
}

const MAX_METRIC_SAMPLES = 1000;

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function round6(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function percentile(sortedSamples: number[], p: number): number | null {
  if (sortedSamples.length === 0) return null;
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedSamples.length) - 1),
  );
  return round2(sortedSamples[idx]);
}

function emptyUpstreamMetrics(): UpstreamMetrics {
  return {
    requests: 0,
    successes: 0,
    errors: 0,
    fallbacksToHere: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
}

function emptyTenantMetrics(): TenantMetrics {
  return {
    requests: 0,
    successes: 0,
    rateLimited: 0,
    budgetExceeded: 0,
    costUsd: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
}

function cloneRequestLog(entry: GatewayRequestLog): GatewayRequestLog {
  const cloned: GatewayRequestLog = { ...entry };
  if (Array.isArray(entry.attemptErrors)) {
    cloned.attemptErrors = [...entry.attemptErrors];
  } else {
    delete cloned.attemptErrors;
  }
  if (Array.isArray(entry.guardrailFindings)) {
    cloned.guardrailFindings = entry.guardrailFindings
      .filter(
        (f): f is NonNullable<typeof f> =>
          f !== null && typeof f === 'object' && !Array.isArray(f),
      )
      .map((f) => ({ ...f }));
  } else {
    delete cloned.guardrailFindings;
  }
  return cloned;
}

function compareTraceSteps(a: GatewayRequestLog, b: GatewayRequestLog): number {
  const stepA =
    typeof a.agentStep === 'number' && Number.isFinite(a.agentStep)
      ? a.agentStep
      : Number.POSITIVE_INFINITY;
  const stepB =
    typeof b.agentStep === 'number' && Number.isFinite(b.agentStep)
      ? b.agentStep
      : Number.POSITIVE_INFINITY;
  if (stepA !== stepB) {
    return stepA - stepB;
  }

  const tsA = typeof a.timestamp === 'string' ? a.timestamp : '';
  const tsB = typeof b.timestamp === 'string' ? b.timestamp : '';
  const timeA = Date.parse(tsA);
  const timeB = Date.parse(tsB);
  if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return tsA.localeCompare(tsB);
}

// #region access-log-store
/**
 * 网关访问日志、Agent Trace 关联与多维度指标聚合存储：
 * - 维护定长内存环形缓冲（支持 /gateway/logs 倒序查询）
 * - 维护滚动样本窗口（最多 1000 条）以计算 TTFT p50/p95 与平均吞吐
 * - 追踪鉴权/授权拒绝、限流、预算超限、熔断拒绝、护栏拦截/脱敏/审计、会话亲和命中/未命中/回退、Fallback 以及按上游/租户维度的费用与 Token 统计
 * - 支持按 traceId 跨多步 Agent 调用聚合完整链路视图（优先从持久化 access.jsonl 读取，兼容无落盘内存模式）
 */
export class AccessLogStore {
  private readonly maxBufferSize: number;
  private readonly logFilePath: string | null;
  private readonly onLog?: (entry: GatewayRequestLog) => void;

  private readonly ring: GatewayRequestLog[] = [];
  private readonly ttftSamples: number[] = [];
  private readonly tpsSamples: number[] = [];
  private readonly byUpstream = new Map<string, UpstreamMetrics>();
  private readonly byTenant = new Map<string, TenantMetrics>();

  private totalRequests = 0;
  private okRequests = 0;
  private errorRequests = 0;
  private abortedRequests = 0;
  private circuitOpenRequests = 0;
  private unauthorizedRequests = 0;
  private forbiddenRequests = 0;
  private rateLimitedRequests = 0;
  private budgetExceededRequests = 0;
  private guardrailBlockedRequests = 0;
  private guardrailRedactedRequests = 0;
  private guardrailAuditedRequests = 0;
  private affinityHits = 0;
  private affinityMisses = 0;
  private affinityFallbacks = 0;
  private fallbackRequests = 0;
  private streamRequests = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  private totalCachedTokens = 0;
  private totalCostUsd = 0;

  constructor(options: AccessLogStoreOptions = {}) {
    const requestedSize = options.maxBufferSize ?? 200;
    this.maxBufferSize = Number.isFinite(requestedSize)
      ? Math.max(1, Math.floor(requestedSize))
      : 200;
    this.onLog = options.onLog;

    const trimmedDir = options.logDir?.trim();
    if (trimmedDir) {
      fs.mkdirSync(trimmedDir, { recursive: true });
      this.logFilePath = path.join(trimmedDir, 'access.jsonl');
    } else {
      this.logFilePath = null;
    }
  }

  record(entry: GatewayRequestLog): void {
    this.totalRequests += 1;
    if (entry.outcome === 'ok') {
      this.okRequests += 1;
    } else if (entry.outcome === 'client_aborted') {
      this.abortedRequests += 1;
    } else {
      this.errorRequests += 1;
      if (entry.outcome === 'circuit_open') {
        this.circuitOpenRequests += 1;
      } else if (entry.outcome === 'unauthorized') {
        this.unauthorizedRequests += 1;
      } else if (entry.outcome === 'forbidden') {
        this.forbiddenRequests += 1;
      } else if (entry.outcome === 'rate_limited') {
        this.rateLimitedRequests += 1;
      } else if (entry.outcome === 'budget_exceeded') {
        this.budgetExceededRequests += 1;
      } else if (entry.outcome === 'guardrail_blocked') {
        this.guardrailBlockedRequests += 1;
      }
    }

    if (entry.guardrailFindings && entry.guardrailFindings.length > 0) {
      if (entry.guardrailFindings.some((f) => f.action === 'redacted')) {
        this.guardrailRedactedRequests += 1;
      }
      if (entry.guardrailFindings.some((f) => f.action === 'audit')) {
        this.guardrailAuditedRequests += 1;
      }
    }

    if (entry.affinityStatus === 'hit') {
      this.affinityHits += 1;
    } else if (entry.affinityStatus === 'miss') {
      this.affinityMisses += 1;
    } else if (entry.affinityStatus === 'fallback') {
      this.affinityFallbacks += 1;
    }

    if (entry.fallbackUsed) this.fallbackRequests += 1;
    if (entry.stream) this.streamRequests += 1;
    if (entry.promptTokens !== null) this.totalPromptTokens += entry.promptTokens;
    if (entry.completionTokens !== null) this.totalCompletionTokens += entry.completionTokens;
    if (entry.cachedTokens !== null) this.totalCachedTokens += entry.cachedTokens;
    if (Number.isFinite(entry.costUsd)) {
      this.totalCostUsd += entry.costUsd;
    }

    const upstreamId = entry.upstreamId.trim();
    if (upstreamId.length > 0 && upstreamId !== 'none') {
      let upstreamStats = this.byUpstream.get(upstreamId);
      if (!upstreamStats) {
        upstreamStats = emptyUpstreamMetrics();
        this.byUpstream.set(upstreamId, upstreamStats);
      }
      upstreamStats.requests += 1;
      if (entry.outcome === 'ok') {
        upstreamStats.successes += 1;
      } else if (entry.outcome !== 'client_aborted') {
        upstreamStats.errors += 1;
      }
      if (entry.fallbackUsed) {
        upstreamStats.fallbacksToHere += 1;
      }
      if (entry.promptTokens !== null) {
        upstreamStats.promptTokens += entry.promptTokens;
      }
      if (entry.completionTokens !== null) {
        upstreamStats.completionTokens += entry.completionTokens;
      }
    }

    const tenantId = entry.tenantId.trim();
    if (tenantId.length > 0 && tenantId !== 'anonymous') {
      let tenantStats = this.byTenant.get(tenantId);
      if (!tenantStats) {
        tenantStats = emptyTenantMetrics();
        this.byTenant.set(tenantId, tenantStats);
      }
      tenantStats.requests += 1;
      if (entry.outcome === 'ok') {
        tenantStats.successes += 1;
      } else if (entry.outcome === 'rate_limited') {
        tenantStats.rateLimited += 1;
      } else if (entry.outcome === 'budget_exceeded') {
        tenantStats.budgetExceeded += 1;
      }
      if (Number.isFinite(entry.costUsd)) {
        tenantStats.costUsd += entry.costUsd;
      }
      if (entry.promptTokens !== null) {
        tenantStats.promptTokens += entry.promptTokens;
      }
      if (entry.completionTokens !== null) {
        tenantStats.completionTokens += entry.completionTokens;
      }
    }

    if (entry.ttftMs !== null && Number.isFinite(entry.ttftMs)) {
      this.ttftSamples.push(entry.ttftMs);
      if (this.ttftSamples.length > MAX_METRIC_SAMPLES) {
        this.ttftSamples.shift();
      }
    }

    if (entry.tokensPerSec !== null && Number.isFinite(entry.tokensPerSec)) {
      this.tpsSamples.push(entry.tokensPerSec);
      if (this.tpsSamples.length > MAX_METRIC_SAMPLES) {
        this.tpsSamples.shift();
      }
    }

    const cloned = cloneRequestLog(entry);
    this.ring.push(cloned);
    if (this.ring.length > this.maxBufferSize) {
      this.ring.shift();
    }

    if (this.logFilePath) {
      fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf-8');
    }

    this.onLog?.(entry);
  }

  getRecent(limit = 20): GatewayRequestLog[] {
    const numericLimit = Number.isFinite(limit) ? Math.floor(limit) : 20;
    const clamped = Math.min(Math.max(1, numericLimit), this.maxBufferSize);
    return this.ring.slice(-clamped).reverse().map(cloneRequestLog);
  }

  getByTraceId(traceId: string): TraceCorrelationView {
    const matched: GatewayRequestLog[] = [];

    if (this.logFilePath && fs.existsSync(this.logFilePath)) {
      const content = fs.readFileSync(this.logFilePath, 'utf-8');
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          continue;
        }

        const candidate = parsed as Partial<GatewayRequestLog>;
        if (candidate.traceId === traceId) {
          matched.push(cloneRequestLog(candidate as GatewayRequestLog));
        }
      }
    } else {
      for (const entry of this.ring) {
        if (entry.traceId === traceId) {
          matched.push(cloneRequestLog(entry));
        }
      }
    }

    const deduped: GatewayRequestLog[] = [];
    const seenRequestIds = new Map<string, number>();
    for (const item of matched) {
      if (typeof item.requestId === 'string' && item.requestId.length > 0) {
        const existingIdx = seenRequestIds.get(item.requestId);
        if (existingIdx !== undefined) {
          deduped[existingIdx] = item;
          continue;
        }
        seenRequestIds.set(item.requestId, deduped.length);
      }
      deduped.push(item);
    }

    deduped.sort(compareTraceSteps);

    let totalMs = 0;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCachedTokens = 0;
    let totalCostUsd = 0;

    for (const step of deduped) {
      if (typeof step.totalMs === 'number' && Number.isFinite(step.totalMs)) {
        totalMs += step.totalMs;
      }
      if (typeof step.promptTokens === 'number' && Number.isFinite(step.promptTokens)) {
        totalPromptTokens += step.promptTokens;
      }
      if (typeof step.completionTokens === 'number' && Number.isFinite(step.completionTokens)) {
        totalCompletionTokens += step.completionTokens;
      }
      if (typeof step.cachedTokens === 'number' && Number.isFinite(step.cachedTokens)) {
        totalCachedTokens += step.cachedTokens;
      }
      if (typeof step.costUsd === 'number' && Number.isFinite(step.costUsd)) {
        totalCostUsd += step.costUsd;
      }
    }

    return {
      traceId,
      totalSteps: deduped.length,
      totalMs: round2(totalMs),
      totalPromptTokens,
      totalCompletionTokens,
      totalCachedTokens,
      totalCostUsd: round6(totalCostUsd),
      steps: deduped,
    };
  }

  getSummary(): GatewayMetricsSummary {
    const sortedTtft = [...this.ttftSamples].sort((a, b) => a - b);
    const avgTokensPerSec =
      this.tpsSamples.length > 0
        ? round2(
            this.tpsSamples.reduce((sum, n) => sum + n, 0) / this.tpsSamples.length,
          )
        : null;

    const byUpstreamSnapshot: Record<string, UpstreamMetrics> = {};
    for (const [id, metrics] of this.byUpstream.entries()) {
      byUpstreamSnapshot[id] = { ...metrics };
    }

    const byTenantSnapshot: Record<string, TenantMetrics> = {};
    for (const [id, metrics] of this.byTenant.entries()) {
      byTenantSnapshot[id] = {
        ...metrics,
        costUsd: round6(metrics.costUsd),
      };
    }

    return {
      totalRequests: this.totalRequests,
      okRequests: this.okRequests,
      errorRequests: this.errorRequests,
      abortedRequests: this.abortedRequests,
      circuitOpenRequests: this.circuitOpenRequests,
      unauthorizedRequests: this.unauthorizedRequests,
      forbiddenRequests: this.forbiddenRequests,
      rateLimitedRequests: this.rateLimitedRequests,
      budgetExceededRequests: this.budgetExceededRequests,
      guardrailBlockedRequests: this.guardrailBlockedRequests,
      guardrailRedactedRequests: this.guardrailRedactedRequests,
      guardrailAuditedRequests: this.guardrailAuditedRequests,
      affinityHits: this.affinityHits,
      affinityMisses: this.affinityMisses,
      affinityFallbacks: this.affinityFallbacks,
      fallbackRequests: this.fallbackRequests,
      streamRequests: this.streamRequests,
      ttftP50Ms: percentile(sortedTtft, 50),
      ttftP95Ms: percentile(sortedTtft, 95),
      avgTokensPerSec,
      totalPromptTokens: this.totalPromptTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      totalCachedTokens: this.totalCachedTokens,
      totalCostUsd: round6(this.totalCostUsd),
      byUpstream: byUpstreamSnapshot,
      byTenant: byTenantSnapshot,
    };
  }
}
// #endregion access-log-store
