import type { RateLimitPolicy, RateLimitSnapshot } from './types.js';

export interface RateLimitReservation {
  keyId: string;
  estimatedTokens: number;
  rpmLimit: number;
  tpmLimit: number;
  settled: boolean;
}

export type RateLimitAcquireResult =
  | {
      allowed: true;
      reservation: RateLimitReservation;
      snapshot: RateLimitSnapshot;
    }
  | {
      allowed: false;
      snapshot: RateLimitSnapshot;
    };

const CJK_REGEX =
  /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g;

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.2 + otherCount / 4);
}

function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') {
    return estimateTextTokens(content);
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (typeof part === 'string') {
        total += estimateTextTokens(part);
      } else if (part && typeof part === 'object') {
        const block = part as Record<string, unknown>;
        if (typeof block.text === 'string') {
          total += estimateTextTokens(block.text);
        } else if (block.type === 'image_url' || block.image_url !== undefined) {
          total += 85;
        } else {
          total += estimateTextTokens(JSON.stringify(block));
        }
      }
    }
    return total;
  }
  if (content && typeof content === 'object') {
    return estimateTextTokens(JSON.stringify(content));
  }
  return 0;
}

export function estimatePromptTokens(messages: unknown[]): number {
  if (!Array.isArray(messages) || messages.length === 0) {
    return 0;
  }

  let total = 3; // assistant priming overhead
  for (const item of messages) {
    total += 4; // per-message framing overhead
    if (!item || typeof item !== 'object') {
      continue;
    }
    const msg = item as Record<string, unknown>;
    if (typeof msg.name === 'string') {
      total += estimateTextTokens(msg.name) + 1;
    }
    if (msg.content !== undefined && msg.content !== null) {
      total += estimateContentTokens(msg.content);
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const call = tc as Record<string, unknown>;
        const fn = call.function as Record<string, unknown> | undefined;
        total += 4;
        if (fn && typeof fn === 'object') {
          if (typeof fn.name === 'string') {
            total += estimateTextTokens(fn.name);
          }
          if (typeof fn.arguments === 'string') {
            total += estimateTextTokens(fn.arguments);
          } else if (fn.arguments !== undefined) {
            total += estimateTextTokens(JSON.stringify(fn.arguments));
          }
        } else {
          total += estimateTextTokens(JSON.stringify(call));
        }
      }
    }
  }
  return total;
}

export function estimateRequestTokens(body: Record<string, unknown>): number {
  const promptTokens = Array.isArray(body.messages)
    ? estimatePromptTokens(body.messages)
    : 0;
  const toolsTokens =
    Array.isArray(body.tools) && body.tools.length > 0
      ? estimateTextTokens(JSON.stringify(body.tools))
      : 0;

  const rawMaxTokens =
    typeof body.max_completion_tokens === 'number' &&
    Number.isFinite(body.max_completion_tokens) &&
    body.max_completion_tokens > 0
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number' &&
          Number.isFinite(body.max_tokens) &&
          body.max_tokens > 0
        ? body.max_tokens
        : 512;

  const completionReserve = Math.min(Math.ceil(rawMaxTokens), 2048);
  return Math.max(1, promptTokens + toolsTokens + completionReserve);
}

interface BucketState {
  rpmTokens: number;
  tpmTokens: number;
  rpmLimit: number;
  tpmLimit: number;
  lastRefillMs: number;
}

// #region dual-token-bucket
/**
 * 双维度连续令牌桶限流器（RPM + TPM）：
 * - 按毫秒连续补充 RPM 与 TPM 令牌，上限随策略动态夹紧
 * - 原子双检（tryAcquire）：RPM 与 TPM 必须同时满足才扣减，任一失败绝不误扣另一维度
 * - 预扣回滚（rollback）：后续预算检查拒绝时幂等返还 1 RPM + 预估 TPM
 * - 事后对账（reconcile）：按真实 total_tokens 差额多退少补（超额透支下限夹紧至 -tpmLimit）
 */
export class DualTokenBucketLimiter {
  private readonly nowFn: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private getOrCreateRefilled(keyId: string, policy: RateLimitPolicy): BucketState {
    const now = this.nowFn();
    const existing = this.buckets.get(keyId);
    if (!existing) {
      const fresh: BucketState = {
        rpmTokens: Math.max(0, policy.rpmLimit),
        tpmTokens: Math.max(0, policy.tpmLimit),
        rpmLimit: Math.max(0, policy.rpmLimit),
        tpmLimit: Math.max(0, policy.tpmLimit),
        lastRefillMs: now,
      };
      this.buckets.set(keyId, fresh);
      return fresh;
    }

    this.refillInPlace(existing, policy, now);
    return existing;
  }

  private refillInPlace(
    state: BucketState,
    policy: RateLimitPolicy,
    now: number,
  ): void {
    const rpmCap = Math.max(0, policy.rpmLimit);
    const tpmCap = Math.max(0, policy.tpmLimit);
    const elapsedMs = Math.max(0, now - state.lastRefillMs);

    const refilledRpm = state.rpmTokens + (elapsedMs * rpmCap) / 60_000;
    const refilledTpm = state.tpmTokens + (elapsedMs * tpmCap) / 60_000;

    state.rpmTokens = Math.max(0, Math.min(rpmCap, refilledRpm));
    state.tpmTokens = Math.max(-tpmCap, Math.min(tpmCap, refilledTpm));
    state.rpmLimit = rpmCap;
    state.tpmLimit = tpmCap;
    state.lastRefillMs = Math.max(state.lastRefillMs, now);
  }

  private buildSnapshot(
    rpmTokens: number,
    tpmTokens: number,
    policy: RateLimitPolicy,
    retryAfterSec: number,
    reason?: 'rpm_exceeded' | 'tpm_exceeded',
  ): RateLimitSnapshot {
    return {
      rpmLimit: Math.max(0, policy.rpmLimit),
      rpmRemaining: Math.max(0, Math.floor(rpmTokens)),
      tpmLimit: Math.max(0, policy.tpmLimit),
      tpmRemaining: Math.max(0, Math.floor(tpmTokens)),
      retryAfterSec,
      ...(reason !== undefined ? { reason } : {}),
    };
  }

  tryAcquire(
    keyId: string,
    policy: RateLimitPolicy,
    estimatedTokens: number,
  ): RateLimitAcquireResult {
    const state = this.getOrCreateRefilled(keyId, policy);
    const estimated =
      Number.isFinite(estimatedTokens) && estimatedTokens > 0
        ? estimatedTokens
        : 0;

    // 1. Atomic check: RPM first (do not mutate either bucket on failure)
    if (policy.rpmLimit <= 0 || state.rpmTokens < 1) {
      const retryAfterSec =
        policy.rpmLimit <= 0
          ? 60
          : Math.max(1, Math.ceil(((1 - state.rpmTokens) * 60) / policy.rpmLimit));
      return {
        allowed: false,
        snapshot: this.buildSnapshot(
          state.rpmTokens,
          state.tpmTokens,
          policy,
          retryAfterSec,
          'rpm_exceeded',
        ),
      };
    }

    // 2. Atomic check: TPM next (do not mutate RPM on TPM failure)
    if (
      policy.tpmLimit <= 0 ||
      estimated > policy.tpmLimit ||
      state.tpmTokens < estimated
    ) {
      const retryAfterSec =
        policy.tpmLimit <= 0 || estimated > policy.tpmLimit
          ? 60
          : Math.max(
              1,
              Math.ceil(((estimated - state.tpmTokens) * 60) / policy.tpmLimit),
            );
      return {
        allowed: false,
        snapshot: this.buildSnapshot(
          state.rpmTokens,
          state.tpmTokens,
          policy,
          retryAfterSec,
          'tpm_exceeded',
        ),
      };
    }

    // 3. Both checks passed -> commit both deductions atomically
    state.rpmTokens -= 1;
    state.tpmTokens -= estimated;

    const reservation: RateLimitReservation = {
      keyId,
      estimatedTokens: estimated,
      rpmLimit: policy.rpmLimit,
      tpmLimit: policy.tpmLimit,
      settled: false,
    };

    return {
      allowed: true,
      reservation,
      snapshot: this.buildSnapshot(state.rpmTokens, state.tpmTokens, policy, 0),
    };
  }

  rollback(reservation: RateLimitReservation): void {
    if (reservation.settled) return;
    reservation.settled = true;

    const state = this.buckets.get(reservation.keyId);
    if (!state) return;

    const policy: RateLimitPolicy = {
      rpmLimit: state.rpmLimit,
      tpmLimit: state.tpmLimit,
    };
    this.refillInPlace(state, policy, this.nowFn());

    state.rpmTokens = Math.min(state.rpmLimit, state.rpmTokens + 1);
    state.tpmTokens = Math.min(
      state.tpmLimit,
      state.tpmTokens + reservation.estimatedTokens,
    );
  }

  reconcile(reservation: RateLimitReservation, actualTotalTokens: number): void {
    if (reservation.settled) return;
    reservation.settled = true;

    const state = this.buckets.get(reservation.keyId);
    if (!state) return;

    const policy: RateLimitPolicy = {
      rpmLimit: state.rpmLimit,
      tpmLimit: state.tpmLimit,
    };
    this.refillInPlace(state, policy, this.nowFn());

    const actual =
      Number.isFinite(actualTotalTokens) && actualTotalTokens > 0
        ? actualTotalTokens
        : 0;
    const delta = reservation.estimatedTokens - actual;
    state.tpmTokens = Math.max(
      -state.tpmLimit,
      Math.min(state.tpmLimit, state.tpmTokens + delta),
    );
  }

  peek(keyId: string, policy: RateLimitPolicy): RateLimitSnapshot {
    const existing = this.buckets.get(keyId);
    const rpmCap = Math.max(0, policy.rpmLimit);
    const tpmCap = Math.max(0, policy.tpmLimit);

    if (!existing) {
      return this.buildSnapshot(rpmCap, tpmCap, policy, 0);
    }

    const elapsedMs = Math.max(0, this.nowFn() - existing.lastRefillMs);
    const rpmTokens = Math.max(
      0,
      Math.min(rpmCap, existing.rpmTokens + (elapsedMs * rpmCap) / 60_000),
    );
    const tpmTokens = Math.max(
      -tpmCap,
      Math.min(tpmCap, existing.tpmTokens + (elapsedMs * tpmCap) / 60_000),
    );

    return this.buildSnapshot(rpmTokens, tpmTokens, policy, 0);
  }
}
// #endregion dual-token-bucket
