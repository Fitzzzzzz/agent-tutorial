import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BudgetSnapshot, LedgerEntry, ModelPricing } from './types.js';

export const LOCAL_FREE_PRICING: ModelPricing = {
  inputPerMillionUsd: 0,
  cachedInputPerMillionUsd: 0,
  outputPerMillionUsd: 0,
};

export const DEFAULT_CLOUD_PRICING: ModelPricing = {
  inputPerMillionUsd: 0.28,
  cachedInputPerMillionUsd: 0.028,
  outputPerMillionUsd: 0.42,
};

export interface BudgetReservation {
  id: string;
  tenantId: string;
  estimatedCostUsd: number;
  settled: boolean;
}

export type BudgetReserveResult =
  | {
      allowed: true;
      reservation: BudgetReservation;
      snapshot: BudgetSnapshot;
    }
  | {
      allowed: false;
      reason: 'budget_exceeded';
      snapshot: BudgetSnapshot;
      message: string;
    };

export interface BudgetLedgerOptions {
  logDir?: string;
  pricing?: Record<string, ModelPricing>;
  defaultPricing?: ModelPricing;
}

interface TenantLedgerState {
  spentUsd: number;
  reservedUsd: number;
  totalRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
}

function round6(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function sanitizeCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function sanitizeUsd(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return round6(value);
}

function sanitizeRate(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

function emptyTenantState(): TenantLedgerState {
  return {
    spentUsd: 0,
    reservedUsd: 0,
    totalRequests: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedTokens: 0,
  };
}

export function calculateCostUsd(
  pricing: ModelPricing,
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
  },
): number {
  const promptTokens = sanitizeCount(usage.promptTokens);
  const completionTokens = sanitizeCount(usage.completionTokens);
  const rawCached = sanitizeCount(usage.cachedTokens);
  const cachedTokens = Math.min(promptTokens, rawCached);
  const nonCachedPrompt = Math.max(0, promptTokens - cachedTokens);

  const inputRate = sanitizeRate(pricing.inputPerMillionUsd);
  const cachedRate = sanitizeRate(pricing.cachedInputPerMillionUsd);
  const outputRate = sanitizeRate(pricing.outputPerMillionUsd);

  const usd =
    (nonCachedPrompt * inputRate +
      cachedTokens * cachedRate +
      completionTokens * outputRate) /
    1_000_000;
  return round6(usd);
}

export function estimateMaxCostUsd(
  pricingList: ModelPricing[],
  estimatedPromptTokens: number,
  estimatedCompletionTokens: number,
): number {
  if (pricingList.length === 0) return 0;

  let maxUsd = 0;
  for (const pricing of pricingList) {
    const candidateUsd = calculateCostUsd(pricing, {
      promptTokens: estimatedPromptTokens,
      completionTokens: estimatedCompletionTokens,
      cachedTokens: 0,
    });
    if (candidateUsd > maxUsd) {
      maxUsd = candidateUsd;
    }
  }
  return maxUsd;
}

// #region budget-ledger
/**
 * 多租户预算预占与持久化账本（Budget Ledger）：
 * - 并发预占（reserve）：在请求转发前按路由链最贵候选上游预留估算费用（reservedUsd），
 *   防止并发请求与 Local -> Cloud Fallback 击穿预算上限
 * - 精确结算（commit）：上游返回真实 usage 后释放预占、计入精确费用并追加写入 <logDir>/ledger.jsonl（幂等）
 * - 异常回滚（release）：上游失败或客户端中断时释放预占费用，不计入已消费额度（幂等）
 * - 重启恢复：初始化时重放 ledger.jsonl 还原各租户历史消费与 Token 计数（容忍尾行残缺）
 */
export class BudgetLedger {
  private readonly defaultPricing: ModelPricing;
  private readonly pricingMap = new Map<string, ModelPricing>();
  private readonly tenants = new Map<string, TenantLedgerState>();
  private readonly ledgerFilePath: string | null;

  constructor(options: BudgetLedgerOptions = {}) {
    this.defaultPricing = options.defaultPricing
      ? { ...options.defaultPricing }
      : { ...DEFAULT_CLOUD_PRICING };

    if (options.pricing) {
      for (const [upstreamId, pricing] of Object.entries(options.pricing)) {
        this.pricingMap.set(upstreamId, { ...pricing });
      }
    }

    const trimmedDir = options.logDir?.trim();
    if (trimmedDir) {
      fs.mkdirSync(trimmedDir, { recursive: true });
      this.ledgerFilePath = path.join(trimmedDir, 'ledger.jsonl');
      if (fs.existsSync(this.ledgerFilePath)) {
        this.replayFromDisk(this.ledgerFilePath);
      }
    } else {
      this.ledgerFilePath = null;
    }
  }

  private replayFromDisk(filePath: string): void {
    const content = fs.readFileSync(filePath, 'utf8');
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

      const rec = parsed as Record<string, unknown>;
      if (typeof rec.tenantId !== 'string' || !rec.tenantId.trim()) {
        continue;
      }

      const state = this.getOrCreateState(rec.tenantId);
      const costUsd =
        typeof rec.costUsd === 'number' ? sanitizeUsd(rec.costUsd) : 0;
      const promptTokens =
        typeof rec.promptTokens === 'number'
          ? sanitizeCount(rec.promptTokens)
          : 0;
      const completionTokens =
        typeof rec.completionTokens === 'number'
          ? sanitizeCount(rec.completionTokens)
          : 0;
      const cachedTokens =
        typeof rec.cachedTokens === 'number'
          ? sanitizeCount(rec.cachedTokens)
          : 0;

      state.spentUsd = round6(state.spentUsd + costUsd);
      state.totalRequests += 1;
      state.totalPromptTokens += promptTokens;
      state.totalCompletionTokens += completionTokens;
      state.totalCachedTokens += cachedTokens;
    }
  }

  private getOrCreateState(tenantId: string): TenantLedgerState {
    let state = this.tenants.get(tenantId);
    if (!state) {
      state = emptyTenantState();
      this.tenants.set(tenantId, state);
    }
    return state;
  }

  getPricing(upstreamId: string): ModelPricing {
    const found = this.pricingMap.get(upstreamId);
    return found ? { ...found } : { ...this.defaultPricing };
  }

  reserve(
    tenantId: string,
    budgetUsd: number | null,
    estimatedCostUsd: number,
  ): BudgetReserveResult {
    const existing = this.tenants.get(tenantId) ?? emptyTenantState();
    const estimated = sanitizeUsd(estimatedCostUsd);

    if (budgetUsd !== null) {
      const limit = Number.isFinite(budgetUsd) ? round6(Math.max(0, budgetUsd)) : 0;
      const exceeded =
        estimated > 0
          ? round6(existing.spentUsd + existing.reservedUsd + estimated) > limit
          : (limit > 0 && existing.spentUsd >= limit) || existing.spentUsd > limit;

      if (exceeded) {
        const snapshot = this.getTenantSnapshot(tenantId, limit);
        return {
          allowed: false,
          reason: 'budget_exceeded',
          snapshot,
          message: `Tenant "${tenantId}" budget exceeded (spent=$${snapshot.spentUsd.toFixed(6)}, reserved=$${snapshot.reservedUsd.toFixed(6)}, estimated=$${estimated.toFixed(6)}, limit=$${limit.toFixed(6)})`,
        };
      }
    }

    const state = this.getOrCreateState(tenantId);
    state.reservedUsd = round6(state.reservedUsd + estimated);
    const reservation: BudgetReservation = {
      id: `res_${randomBytes(6).toString('hex')}`,
      tenantId,
      estimatedCostUsd: estimated,
      settled: false,
    };

    return {
      allowed: true,
      reservation,
      snapshot: this.getTenantSnapshot(tenantId, budgetUsd),
    };
  }

  commit(
    reservation: BudgetReservation,
    entry: Omit<LedgerEntry, 'costUsd'> & { costUsd?: number },
  ): LedgerEntry {
    const promptTokens = sanitizeCount(entry.promptTokens);
    const completionTokens = sanitizeCount(entry.completionTokens);
    const cachedTokens = sanitizeCount(entry.cachedTokens);

    const actualCostUsd =
      entry.costUsd !== undefined && Number.isFinite(entry.costUsd)
        ? sanitizeUsd(entry.costUsd)
        : calculateCostUsd(this.getPricing(entry.upstreamId), {
            promptTokens,
            completionTokens,
            cachedTokens,
          });

    const fullEntry: LedgerEntry = {
      timestamp: entry.timestamp,
      requestId: entry.requestId,
      tenantId: entry.tenantId,
      keyId: entry.keyId,
      upstreamId: entry.upstreamId,
      model: entry.model,
      promptTokens,
      completionTokens,
      cachedTokens,
      costUsd: actualCostUsd,
    };

    if (reservation.settled) {
      return fullEntry;
    }
    reservation.settled = true;

    const reserveState = this.getOrCreateState(reservation.tenantId);
    reserveState.reservedUsd = round6(
      Math.max(0, reserveState.reservedUsd - reservation.estimatedCostUsd),
    );

    const targetState = this.getOrCreateState(fullEntry.tenantId);
    targetState.spentUsd = round6(targetState.spentUsd + fullEntry.costUsd);
    targetState.totalRequests += 1;
    targetState.totalPromptTokens += fullEntry.promptTokens;
    targetState.totalCompletionTokens += fullEntry.completionTokens;
    targetState.totalCachedTokens += fullEntry.cachedTokens;

    if (this.ledgerFilePath) {
      fs.appendFileSync(
        this.ledgerFilePath,
        `${JSON.stringify(fullEntry)}\n`,
        'utf8',
      );
    }

    return fullEntry;
  }

  release(reservation: BudgetReservation): void {
    if (reservation.settled) return;
    reservation.settled = true;

    const state = this.tenants.get(reservation.tenantId);
    if (!state) return;

    state.reservedUsd = round6(
      Math.max(0, state.reservedUsd - reservation.estimatedCostUsd),
    );
  }

  getTenantSnapshot(
    tenantId: string,
    budgetUsd: number | null,
  ): BudgetSnapshot {
    const state = this.tenants.get(tenantId) ?? emptyTenantState();
    const spentUsd = round6(state.spentUsd);
    const reservedUsd = round6(state.reservedUsd);
    const normalizedBudget =
      budgetUsd === null
        ? null
        : Number.isFinite(budgetUsd)
          ? round6(Math.max(0, budgetUsd))
          : 0;
    const remainingUsd =
      normalizedBudget === null
        ? null
        : round6(Math.max(0, normalizedBudget - spentUsd - reservedUsd));

    return {
      tenantId,
      budgetUsd: normalizedBudget,
      spentUsd,
      reservedUsd,
      remainingUsd,
      totalRequests: state.totalRequests,
      totalPromptTokens: state.totalPromptTokens,
      totalCompletionTokens: state.totalCompletionTokens,
      totalCachedTokens: state.totalCachedTokens,
    };
  }

  getAllSnapshots(tenantBudgets: Map<string, number | null>): BudgetSnapshot[] {
    const seen = new Set<string>();
    const snapshots: BudgetSnapshot[] = [];

    for (const [tenantId, budgetUsd] of tenantBudgets.entries()) {
      seen.add(tenantId);
      snapshots.push(this.getTenantSnapshot(tenantId, budgetUsd));
    }

    for (const tenantId of this.tenants.keys()) {
      if (seen.has(tenantId)) continue;
      snapshots.push(this.getTenantSnapshot(tenantId, null));
    }

    return snapshots;
  }
}
// #endregion budget-ledger
