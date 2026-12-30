import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BudgetLedger,
  DEFAULT_CLOUD_PRICING,
  LOCAL_FREE_PRICING,
  calculateCostUsd,
  estimateMaxCostUsd,
} from './budget.js';
import type { ModelPricing } from './types.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-03-budget-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('calculateCostUsd returns 0 for local free pricing regardless of token counts', () => {
  assert.deepEqual(LOCAL_FREE_PRICING, {
    inputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
  });

  const cost = calculateCostUsd(LOCAL_FREE_PRICING, {
    promptTokens: 250_000,
    completionTokens: 40_000,
    cachedTokens: 100_000,
  });
  assert.equal(cost, 0);
});

test('calculateCostUsd splits non-cached prompt, cached prompt discount, and completion tokens rounded to 6 decimals', () => {
  assert.deepEqual(DEFAULT_CLOUD_PRICING, {
    inputPerMillionUsd: 0.28,
    cachedInputPerMillionUsd: 0.028,
    outputPerMillionUsd: 0.42,
  });

  // 1000 prompt tokens (400 cached -> 600 non-cached) + 500 completion tokens:
  // non-cached: 600 * 0.28 / 1e6 = 0.000168
  // cached:     400 * 0.028 / 1e6 = 0.0000112
  // output:     500 * 0.42 / 1e6 = 0.00021
  // total = 0.0003892 -> rounded to 6 decimals = 0.000389
  const cost = calculateCostUsd(DEFAULT_CLOUD_PRICING, {
    promptTokens: 1000,
    cachedTokens: 400,
    completionTokens: 500,
  });
  assert.equal(cost, 0.000389);

  // cachedTokens > promptTokens clamps nonCachedPrompt to 0 and never charges negative
  const allCached = calculateCostUsd(DEFAULT_CLOUD_PRICING, {
    promptTokens: 1000,
    cachedTokens: 1500,
    completionTokens: 0,
  });
  assert.equal(allCached, 0.000028);

  // Without cachedTokens specified
  const noCache = calculateCostUsd(DEFAULT_CLOUD_PRICING, {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
  });
  assert.equal(noCache, 0.7);
});

test('estimateMaxCostUsd conservatively selects the highest-cost candidate upstream in the route chain', () => {
  const expensiveCloud: ModelPricing = {
    inputPerMillionUsd: 2.5,
    cachedInputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
  };

  // Route chain: local (free) -> cloud-primary -> expensive-cloud
  const maxCost = estimateMaxCostUsd(
    [LOCAL_FREE_PRICING, DEFAULT_CLOUD_PRICING, expensiveCloud],
    2000,
    500,
  );
  // expensiveCloud: (2000 * 2.5 + 500 * 10.0) / 1e6 = (5000 + 5000) / 1e6 = 0.01
  assert.equal(maxCost, 0.01);

  // Hybrid local + default cloud picks cloud so fallback cannot pierce budget
  const hybridMax = estimateMaxCostUsd(
    [LOCAL_FREE_PRICING, DEFAULT_CLOUD_PRICING],
    1000,
    1000,
  );
  // (1000 * 0.28 + 1000 * 0.42) / 1e6 = 0.0007
  assert.equal(hybridMax, 0.0007);

  // Empty candidate list returns 0
  assert.equal(estimateMaxCostUsd([], 1000, 500), 0);
});

test('BudgetLedger concurrent reservation prevents overspend across in-flight requests', () => {
  const ledger = new BudgetLedger();
  const budgetUsd = 0.001;

  const r1 = ledger.reserve('tenant-a', budgetUsd, 0.0007);
  assert.equal(r1.allowed, true);
  if (!r1.allowed) throw new Error('expected first reservation to succeed');
  assert.equal(r1.snapshot.reservedUsd, 0.0007);
  assert.equal(r1.snapshot.spentUsd, 0);
  assert.equal(r1.snapshot.remainingUsd, 0.0003);

  // Second concurrent request estimating 0.0007 would push reserved to 0.0014 > 0.0010 -> rejected immediately
  const r2 = ledger.reserve('tenant-a', budgetUsd, 0.0007);
  assert.equal(r2.allowed, false);
  if (r2.allowed) throw new Error('expected second reservation to be rejected');
  assert.equal(r2.reason, 'budget_exceeded');
  assert.match(r2.message, /budget|exceeded/i);
  assert.equal(r2.snapshot.reservedUsd, 0.0007);
  assert.equal(r2.snapshot.remainingUsd, 0.0003);

  // A smaller concurrent request within remaining 0.0003 succeeds
  const r3 = ledger.reserve('tenant-a', budgetUsd, 0.0003);
  assert.equal(r3.allowed, true);
  if (!r3.allowed) throw new Error('expected third reservation to succeed');
  assert.equal(r3.snapshot.reservedUsd, 0.001);
  assert.equal(r3.snapshot.remainingUsd, 0);
});

test('BudgetLedger commit releases reservation, records exact cost, writes JSONL, and is idempotent', () => {
  withTempDir((dir) => {
    const ledger = new BudgetLedger({
      logDir: dir,
      pricing: {
        'local-qwen': LOCAL_FREE_PRICING,
        'cloud-primary': DEFAULT_CLOUD_PRICING,
      },
    });

    const res = ledger.reserve('tenant-a', 0.01, 0.002);
    assert.equal(res.allowed, true);
    if (!res.allowed) throw new Error('expected reservation');

    const entryInput = {
      timestamp: '2026-12-30T07:00:00.000Z',
      requestId: 'req_1',
      tenantId: 'tenant-a',
      keyId: 'key_1',
      upstreamId: 'cloud-primary',
      model: 'deepseek-chat',
      promptTokens: 1000,
      completionTokens: 500,
      cachedTokens: 400,
    };

    const committed = ledger.commit(res.reservation, entryInput);
    assert.equal(committed.costUsd, 0.000389);
    assert.equal(res.reservation.settled, true);

    const snap1 = ledger.getTenantSnapshot('tenant-a', 0.01);
    assert.equal(snap1.reservedUsd, 0);
    assert.equal(snap1.spentUsd, 0.000389);
    assert.equal(snap1.remainingUsd, 0.009611);
    assert.equal(snap1.totalRequests, 1);
    assert.equal(snap1.totalPromptTokens, 1000);
    assert.equal(snap1.totalCompletionTokens, 500);
    assert.equal(snap1.totalCachedTokens, 400);

    // Idempotency: calling commit again or release after commit must not double-count or go negative
    ledger.commit(res.reservation, entryInput);
    ledger.release(res.reservation);

    const snap2 = ledger.getTenantSnapshot('tenant-a', 0.01);
    assert.deepEqual(snap2, snap1);

    const ledgerFile = path.join(dir, 'ledger.jsonl');
    const lines = fs
      .readFileSync(ledgerFile, 'utf8')
      .trim()
      .split('\n');
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]), committed);
  });
});

test('BudgetLedger release frees reservedUsd on upstream failure without touching spentUsd and is idempotent', () => {
  const ledger = new BudgetLedger();
  const res = ledger.reserve('tenant-b', 0.001, 0.0008);
  assert.equal(res.allowed, true);
  if (!res.allowed) throw new Error('expected reservation');

  ledger.release(res.reservation);
  assert.equal(res.reservation.settled, true);
  // Second release is a no-op (never negative)
  ledger.release(res.reservation);

  const snap = ledger.getTenantSnapshot('tenant-b', 0.001);
  assert.equal(snap.reservedUsd, 0);
  assert.equal(snap.spentUsd, 0);
  assert.equal(snap.remainingUsd, 0.001);
  assert.equal(snap.totalRequests, 0);

  // Subsequent reservation can now use the full budget
  const res2 = ledger.reserve('tenant-b', 0.001, 0.0009);
  assert.equal(res2.allowed, true);
});

test('BudgetLedger free local calls respect budget exhaustion and unlimited (null) budget', () => {
  const ledger = new BudgetLedger({
    pricing: {
      'local-qwen': LOCAL_FREE_PRICING,
      'cloud-primary': DEFAULT_CLOUD_PRICING,
    },
  });

  // 1. Free call allowed while spentUsd < budgetUsd
  const freeOk = ledger.reserve('tenant-c', 0.001, 0);
  assert.equal(freeOk.allowed, true);
  if (freeOk.allowed) ledger.release(freeOk.reservation);

  // Exhaust budget with a cloud call
  const paid = ledger.reserve('tenant-c', 0.001, 0.001);
  assert.equal(paid.allowed, true);
  if (!paid.allowed) throw new Error('expected paid reservation');
  ledger.commit(paid.reservation, {
    timestamp: '2026-12-30T07:05:00.000Z',
    requestId: 'req_exhaust',
    tenantId: 'tenant-c',
    keyId: 'key_c',
    upstreamId: 'cloud-primary',
    model: 'deepseek-chat',
    promptTokens: 1000,
    completionTokens: 1000,
    cachedTokens: 0,
    costUsd: 0.001,
  });

  // 2. Once spentUsd >= budgetUsd (with budgetUsd > 0), even a free local call is rejected
  const freeBlocked = ledger.reserve('tenant-c', 0.001, 0);
  assert.equal(freeBlocked.allowed, false);
  if (freeBlocked.allowed) throw new Error('expected free call to be rejected once exhausted');
  assert.equal(freeBlocked.reason, 'budget_exceeded');
  assert.equal(freeBlocked.snapshot.remainingUsd, 0);

  // 3. When budgetUsd === null (unlimited), both paid and free calls are always allowed
  const unlimitedPaid = ledger.reserve('tenant-c', null, 50.0);
  assert.equal(unlimitedPaid.allowed, true);
  if (unlimitedPaid.allowed) {
    assert.equal(unlimitedPaid.snapshot.budgetUsd, null);
    assert.equal(unlimitedPaid.snapshot.remainingUsd, null);
    ledger.release(unlimitedPaid.reservation);
  }
  const unlimitedFree = ledger.reserve('tenant-c', null, 0);
  assert.equal(unlimitedFree.allowed, true);
});

test('BudgetLedger budgetUsd === 0 blocks paid calls without creating empty tenant state, while allowing free local calls', () => {
  const ledger = new BudgetLedger();

  // Paid call rejected immediately on budgetUsd === 0 and does not pollute internal tenant map
  const paidBlocked = ledger.reserve('tenant-zero', 0, 0.0001);
  assert.equal(paidBlocked.allowed, false);
  if (paidBlocked.allowed) throw new Error('expected paid call to be rejected on zero budget');
  assert.equal(paidBlocked.reason, 'budget_exceeded');
  assert.equal(paidBlocked.snapshot.budgetUsd, 0);
  assert.equal(paidBlocked.snapshot.remainingUsd, 0);
  assert.deepEqual(ledger.getAllSnapshots(new Map()), []);

  // Free local call (estimatedCostUsd === 0) is allowed when budgetUsd === 0 and spentUsd === 0
  const freeAllowed = ledger.reserve('tenant-zero', 0, 0);
  assert.equal(freeAllowed.allowed, true);
  if (freeAllowed.allowed) {
    assert.equal(freeAllowed.snapshot.budgetUsd, 0);
    assert.equal(freeAllowed.snapshot.remainingUsd, 0);
    ledger.release(freeAllowed.reservation);
  }

  // Non-finite pricing fields safely evaluate to 0 rather than NaN
  const nanCost = calculateCostUsd(
    {
      inputPerMillionUsd: Number.NaN,
      cachedInputPerMillionUsd: Number.POSITIVE_INFINITY,
      outputPerMillionUsd: -1,
    },
    { promptTokens: 1000, cachedTokens: 200, completionTokens: 500 },
  );
  assert.equal(nanCost, 0);
});

test('BudgetLedger replays ledger.jsonl across restarts and tolerates blank/malformed trailing lines', () => {
  withTempDir((dir) => {
    const ledger1 = new BudgetLedger({
      logDir: dir,
      pricing: {
        'local-qwen': LOCAL_FREE_PRICING,
        'cloud-primary': DEFAULT_CLOUD_PRICING,
      },
    });

    const r1 = ledger1.reserve('tenant-x', 0.05, 0.002);
    assert.equal(r1.allowed, true);
    if (!r1.allowed) throw new Error('expected r1');
    ledger1.commit(r1.reservation, {
      timestamp: '2026-12-30T07:10:00.000Z',
      requestId: 'req_a',
      tenantId: 'tenant-x',
      keyId: 'key_x',
      upstreamId: 'cloud-primary',
      model: 'deepseek-chat',
      promptTokens: 2000,
      completionTokens: 1000,
      cachedTokens: 500,
      costUsd: 0.000854,
    });

    const r2 = ledger1.reserve('tenant-x', 0.05, 0.002);
    assert.equal(r2.allowed, true);
    if (!r2.allowed) throw new Error('expected r2');
    ledger1.commit(r2.reservation, {
      timestamp: '2026-12-30T07:11:00.000Z',
      requestId: 'req_b',
      tenantId: 'tenant-x',
      keyId: 'key_x',
      upstreamId: 'local-qwen',
      model: 'qwen3',
      promptTokens: 300,
      completionTokens: 200,
      cachedTokens: 0,
      costUsd: 0,
    });

    // Simulate crash leaving a blank line and a truncated JSON line at EOF
    const ledgerFile = path.join(dir, 'ledger.jsonl');
    fs.appendFileSync(ledgerFile, '\n{"truncated": true\n   \n', 'utf8');

    // Create fresh instance pointed at same logDir
    const ledger2 = new BudgetLedger({ logDir: dir });
    const snap = ledger2.getTenantSnapshot('tenant-x', 0.05);
    assert.equal(snap.spentUsd, 0.000854);
    assert.equal(snap.reservedUsd, 0);
    assert.equal(snap.remainingUsd, 0.049146);
    assert.equal(snap.totalRequests, 2);
    assert.equal(snap.totalPromptTokens, 2300);
    assert.equal(snap.totalCompletionTokens, 1200);
    assert.equal(snap.totalCachedTokens, 500);

    // getAllSnapshots includes both configured tenants and replayed tenants
    const all = ledger2.getAllSnapshots(
      new Map<string, number | null>([
        ['tenant-x', 0.05],
        ['tenant-idle', null],
      ]),
    );
    assert.equal(all.length, 2);
    const idleSnap = all.find((s) => s.tenantId === 'tenant-idle');
    assert.ok(idleSnap);
    assert.equal(idleSnap.budgetUsd, null);
    assert.equal(idleSnap.remainingUsd, null);
    assert.equal(idleSnap.spentUsd, 0);
    assert.equal(idleSnap.totalRequests, 0);
  });
});
