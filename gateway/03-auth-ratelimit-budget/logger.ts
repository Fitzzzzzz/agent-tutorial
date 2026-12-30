import fs from 'node:fs';
import path from 'node:path';
import type {
  GatewayMetricsSummary,
  GatewayRequestLog,
  TenantMetrics,
  UpstreamMetrics,
} from './types.js';

export interface AccessLogStoreOptions {
  logDir?: string;
  maxBufferSize?: number;
  onLog?: (entry: GatewayRequestLog) => void;
}

const MAX_METRIC_SAMPLES = 1000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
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

// #region access-log-store
/**
 * 网关访问日志与多维度指标聚合存储（含租户与治理拒绝统计）：
 * - 维护定长内存环形缓冲（支持 /gateway/logs 倒序查询）
 * - 维护滚动样本窗口（最多 1000 条）以计算 TTFT p50/p95 与平均吞吐
 * - 追踪鉴权/授权拒绝、限流、预算超限、熔断拒绝、Fallback 命中以及按上游与按租户维度的请求/费用/Token 统计
 * - 可选追加落盘到 <logDir>/access.jsonl，每条请求一行标准 JSON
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
      }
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

    const cloned: GatewayRequestLog = entry.attemptErrors
      ? { ...entry, attemptErrors: [...entry.attemptErrors] }
      : { ...entry };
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
    return this.ring.slice(-clamped).reverse();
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
