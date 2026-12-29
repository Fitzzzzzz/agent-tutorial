import fs from 'node:fs';
import path from 'node:path';
import type { GatewayMetricsSummary, GatewayRequestLog } from './types.js';

export interface AccessLogStoreOptions {
  logDir?: string;
  maxBufferSize?: number;
  onLog?: (entry: GatewayRequestLog) => void;
}

const MAX_METRIC_SAMPLES = 1000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function percentile(sortedSamples: number[], p: number): number | null {
  if (sortedSamples.length === 0) return null;
  const idx = Math.min(
    sortedSamples.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedSamples.length) - 1),
  );
  return round2(sortedSamples[idx]);
}

// #region access-log-store
/**
 * 网关访问日志与指标聚合存储：
 * - 维护定长内存环形缓冲（支持 /gateway/logs 倒序查询）
 * - 维护滚动样本窗口（最多 1000 条）以计算 TTFT p50/p95 与平均吞吐
 * - 可选追加落盘到 <logDir>/access.jsonl，每条请求一行标准 JSON
 */
export class AccessLogStore {
  private readonly maxBufferSize: number;
  private readonly logFilePath: string | null;
  private readonly onLog?: (entry: GatewayRequestLog) => void;

  private readonly ring: GatewayRequestLog[] = [];
  private readonly ttftSamples: number[] = [];
  private readonly tpsSamples: number[] = [];

  private totalRequests = 0;
  private okRequests = 0;
  private errorRequests = 0;
  private abortedRequests = 0;
  private streamRequests = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  private totalCachedTokens = 0;

  constructor(options: AccessLogStoreOptions = {}) {
    const requestedSize = options.maxBufferSize ?? 200;
    this.maxBufferSize = Number.isFinite(requestedSize)
      ? Math.max(1, Math.floor(requestedSize))
      : 200;
    this.onLog = options.onLog;

    if (options.logDir && options.logDir.trim().length > 0) {
      fs.mkdirSync(options.logDir, { recursive: true });
      this.logFilePath = path.join(options.logDir, 'access.jsonl');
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
    }

    if (entry.stream) this.streamRequests += 1;
    if (entry.promptTokens !== null) this.totalPromptTokens += entry.promptTokens;
    if (entry.completionTokens !== null) this.totalCompletionTokens += entry.completionTokens;
    if (entry.cachedTokens !== null) this.totalCachedTokens += entry.cachedTokens;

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

    this.ring.push({ ...entry });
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

    return {
      totalRequests: this.totalRequests,
      okRequests: this.okRequests,
      errorRequests: this.errorRequests,
      abortedRequests: this.abortedRequests,
      streamRequests: this.streamRequests,
      ttftP50Ms: percentile(sortedTtft, 50),
      ttftP95Ms: percentile(sortedTtft, 95),
      avgTokensPerSec,
      totalPromptTokens: this.totalPromptTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      totalCachedTokens: this.totalCachedTokens,
    };
  }
}
// #endregion access-log-store
