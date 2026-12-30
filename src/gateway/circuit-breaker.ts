import type {
  CircuitBreakerConfig,
  CircuitState,
  UpstreamHealthSnapshot,
  UpstreamTarget,
} from './types.js';

export interface AcquireResult {
  allowed: boolean;
  state: CircuitState;
  probe: boolean;
  retryAfterMs: number;
}

export type CircuitStateChangeListener = (
  from: CircuitState,
  to: CircuitState,
  reason?: string,
) => void;

export interface CircuitBreakerRegistryOptions {
  nowFn?: () => number;
  onStateChange?: (
    upstreamId: string,
    from: CircuitState,
    to: CircuitState,
    reason?: string,
  ) => void;
}

function clampThreshold(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function clampCooldown(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

// #region circuit-breaker
/**
 * 三态熔断器（Closed / Open / Half-Open）：
 * - Closed：正常放行，连续失败达到 failureThreshold 后跳闸进入 Open
 * - Open：冷却期（cooldownMs）内直接拒绝并返回剩余 retryAfterMs，避免反复打挂故障上游
 * - Half-Open：冷却期满后通过 halfOpenInFlight 锁只放行 1 个探测请求（防惊群）；
 *   探测成功则彻底恢复 Closed，探测失败则立即重开 Open 并刷新冷却计时；
 *   若探测因客户端主动取消而中断，调用 releaseProbe() 释放锁但不记故障。
 */
export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowFn: () => number;
  private readonly onStateChange?: CircuitStateChangeListener;

  private state: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private halfOpenInFlight = false;

  private totalRequests = 0;
  private totalSuccesses = 0;
  private totalFailures = 0;
  private lastError?: string;
  private lastFailureAt?: string;
  private lastSuccessAt?: string;

  constructor(
    config: CircuitBreakerConfig,
    nowFn: () => number = () => Date.now(),
    onStateChange?: CircuitStateChangeListener,
  ) {
    this.failureThreshold = clampThreshold(config.failureThreshold);
    this.cooldownMs = clampCooldown(config.cooldownMs);
    this.nowFn = nowFn;
    this.onStateChange = onStateChange;
  }

  /**
   * 计算当前有效状态（只读，不触发状态变更钩子）。
   * 当处于 open 且冷却期已满时，返回 'half_open' 表示可接受探测。
   */
  getState(): CircuitState {
    return this.computeState(this.nowFn());
  }

  /**
   * 尝试获取一次上游调用许可。
   * 仅在实际放行（allowed === true）时递增 totalRequests。
   */
  acquire(): AcquireResult {
    const now = this.nowFn();

    if (this.state === 'closed') {
      this.totalRequests += 1;
      return { allowed: true, state: 'closed', probe: false, retryAfterMs: 0 };
    }

    if (this.state === 'open') {
      const retryAfterMs = this.computeRetryAfterMs(now);
      if (retryAfterMs > 0) {
        return { allowed: false, state: 'open', probe: false, retryAfterMs };
      }

      // 冷却期满：首个请求把状态切换为 half_open 并独占探测名额
      this.state = 'half_open';
      this.halfOpenInFlight = true;
      this.totalRequests += 1;
      this.onStateChange?.('open', 'half_open');
      return { allowed: true, state: 'half_open', probe: true, retryAfterMs: 0 };
    }

    // half_open：若已有探测在途则拒绝后续并发（防惊群）
    if (this.halfOpenInFlight) {
      return { allowed: false, state: 'half_open', probe: false, retryAfterMs: 0 };
    }

    this.halfOpenInFlight = true;
    this.totalRequests += 1;
    return { allowed: true, state: 'half_open', probe: true, retryAfterMs: 0 };
  }

  recordSuccess(): void {
    const now = this.nowFn();
    this.totalSuccesses += 1;
    this.lastSuccessAt = new Date(now).toISOString();

    if (this.state === 'closed') {
      this.consecutiveFailures = 0;
      return;
    }

    if (this.state === 'half_open') {
      this.state = 'closed';
      this.consecutiveFailures = 0;
      this.halfOpenInFlight = false;
      this.openedAt = null;
      this.onStateChange?.('half_open', 'closed');
    }
  }

  recordFailure(reason?: string): void {
    const now = this.nowFn();
    this.consecutiveFailures += 1;
    this.totalFailures += 1;
    this.lastFailureAt = new Date(now).toISOString();
    if (reason !== undefined) {
      this.lastError = reason;
    }

    if (this.state === 'half_open') {
      this.state = 'open';
      this.openedAt = now;
      this.halfOpenInFlight = false;
      this.onStateChange?.('half_open', 'open', reason);
      return;
    }

    if (this.state === 'closed' && this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedAt = now;
      this.halfOpenInFlight = false;
      this.onStateChange?.('closed', 'open', reason);
    }
  }

  /**
   * 客户端主动中止（client_aborted）时释放 half_open 探测锁，
   * 不计入上游故障，也不重新打开熔断器，让下一次请求继续探测。
   */
  releaseProbe(): void {
    if (this.state === 'half_open') {
      this.halfOpenInFlight = false;
    }
  }

  getSnapshot(target: UpstreamTarget): UpstreamHealthSnapshot {
    const now = this.nowFn();
    const retryAfterMs = this.computeRetryAfterMs(now);
    const effectiveState = this.computeState(now);

    return {
      id: target.id,
      baseUrl: target.baseUrl,
      defaultModel: target.defaultModel,
      state: effectiveState,
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      retryAfterMs,
      totalRequests: this.totalRequests,
      totalSuccesses: this.totalSuccesses,
      totalFailures: this.totalFailures,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
      ...(this.lastFailureAt !== undefined ? { lastFailureAt: this.lastFailureAt } : {}),
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
    };
  }

  private computeState(now: number): CircuitState {
    if (this.state === 'open' && this.openedAt !== null) {
      if (now - this.openedAt >= this.cooldownMs) {
        return 'half_open';
      }
    }
    return this.state;
  }

  private computeRetryAfterMs(now: number): number {
    if (this.state !== 'open' || this.openedAt === null) {
      return 0;
    }
    const remaining = this.cooldownMs - (now - this.openedAt);
    return remaining > 0 ? remaining : 0;
  }
}
// #endregion circuit-breaker

/**
 * 按 UpstreamTarget 维度维护所有上游的熔断器实例，
 * 提供统一的许可申请、状态查询、结果上报与健康快照导出。
 */
export class CircuitBreakerRegistry {
  private readonly entries = new Map<
    string,
    { target: UpstreamTarget; breaker: CircuitBreaker }
  >();

  constructor(
    upstreams: UpstreamTarget[],
    config: CircuitBreakerConfig,
    options: CircuitBreakerRegistryOptions = {},
  ) {
    const nowFn = options.nowFn ?? (() => Date.now());
    const onStateChange = options.onStateChange;

    for (const target of upstreams) {
      const breaker = new CircuitBreaker(
        config,
        nowFn,
        onStateChange
          ? (from, to, reason) => onStateChange(target.id, from, to, reason)
          : undefined,
      );
      this.entries.set(target.id, { target, breaker });
    }
  }

  acquire(upstreamId: string): AcquireResult {
    return this.mustGet(upstreamId).breaker.acquire();
  }

  peekState(upstreamId: string): CircuitState {
    return this.mustGet(upstreamId).breaker.getState();
  }

  recordSuccess(upstreamId: string): void {
    this.mustGet(upstreamId).breaker.recordSuccess();
  }

  recordFailure(upstreamId: string, reason?: string): void {
    this.mustGet(upstreamId).breaker.recordFailure(reason);
  }

  releaseProbe(upstreamId: string): void {
    this.mustGet(upstreamId).breaker.releaseProbe();
  }

  getSnapshots(): UpstreamHealthSnapshot[] {
    const snapshots: UpstreamHealthSnapshot[] = [];
    for (const { target, breaker } of this.entries.values()) {
      snapshots.push(breaker.getSnapshot(target));
    }
    return snapshots;
  }

  private mustGet(upstreamId: string): {
    target: UpstreamTarget;
    breaker: CircuitBreaker;
  } {
    const entry = this.entries.get(upstreamId);
    if (!entry) {
      throw new Error(`Unknown upstream: ${upstreamId}`);
    }
    return entry;
  }
}
