import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessLogStore } from './logger.js';
import type { GatewayRequestLog } from './types.js';

function makeLogEntry(
  overrides: Partial<GatewayRequestLog> = {},
): GatewayRequestLog {
  return {
    requestId: 'req-1',
    timestamp: '2026-01-01T00:00:01.000Z',
    method: 'POST',
    path: '/v1/chat/completions',
    tenantId: 'team-alpha',
    keyId: 'key-1',
    clientModel: 'agent-auto',
    routeAlias: 'agent-auto',
    upstreamId: 'local-a',
    upstreamModel: 'qwen-local',
    stream: true,
    statusCode: 200,
    outcome: 'ok',
    attempts: 1,
    fallbackUsed: false,
    ttftMs: 42.5,
    totalMs: 120.25,
    tpotMs: 10.5,
    tokensPerSec: 80.2,
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    cachedTokens: 40,
    costUsd: 0.001234,
    toolCallCount: 0,
    finishReason: 'stop',
    affinityStatus: 'miss',
    ...overrides,
  };
}

test('AccessLogStore.getByTraceId reads access.jsonl resiliently, deduplicates requestId, sorts by agentStep + timestamp, and aggregates totals', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-logger-test-'));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const store = new AccessLogStore({ logDir: tmpDir, maxBufferSize: 10 });

  // Record step 2 first (out of order) and step 1 twice (same requestId to test dedup)
  store.record(
    makeLogEntry({
      requestId: 'req-step-2',
      traceId: 'trace-abc',
      agentStep: 2,
      timestamp: '2026-01-01T00:00:02.000Z',
      totalMs: 200.5,
      promptTokens: 300,
      completionTokens: 80,
      cachedTokens: 200,
      costUsd: 0.002,
      affinityStatus: 'hit',
    }),
  );
  store.record(
    makeLogEntry({
      requestId: 'req-step-1',
      traceId: 'trace-abc',
      agentStep: 1,
      timestamp: '2026-01-01T00:00:01.000Z',
      totalMs: 100.25,
      promptTokens: 150,
      completionTokens: 40,
      cachedTokens: 0,
      costUsd: 0.001,
      affinityStatus: 'miss',
    }),
  );
  // Duplicate requestId for step 1 with updated metrics (latest should win)
  store.record(
    makeLogEntry({
      requestId: 'req-step-1',
      traceId: 'trace-abc',
      agentStep: 1,
      timestamp: '2026-01-01T00:00:01.500Z',
      totalMs: 110.25,
      promptTokens: 160,
      completionTokens: 45,
      cachedTokens: 10,
      costUsd: 0.0015,
      affinityStatus: 'miss',
    }),
  );
  // Unrelated trace should be excluded
  store.record(
    makeLogEntry({
      requestId: 'req-other',
      traceId: 'trace-other',
      agentStep: 1,
    }),
  );

  // Append malformed JSONL lines, non-object JSON, null array fields, and non-string timestamp
  const accessFile = path.join(tmpDir, 'access.jsonl');
  const corruptedLines = [
    '{not valid json',
    '[]',
    '123',
    JSON.stringify({
      ...makeLogEntry({
        requestId: 'req-step-none-b',
        traceId: 'trace-abc',
        timestamp: '2026-01-01T00:00:04.000Z',
        totalMs: 50,
        promptTokens: 20,
        completionTokens: 10,
        cachedTokens: 5,
        costUsd: 0.0005,
      }),
      agentStep: undefined,
      attemptErrors: null,
      guardrailFindings: [
        null,
        { category: 'secret', rule: 'openai_api_key', action: 'redacted', count: 1 },
      ],
    }),
    JSON.stringify({
      ...makeLogEntry({
        requestId: 'req-step-none-a',
        traceId: 'trace-abc',
        totalMs: 30,
        promptTokens: 10,
        completionTokens: 5,
        cachedTokens: 0,
        costUsd: 0.0002,
      }),
      agentStep: undefined,
      timestamp: 12345, // corrupted non-string timestamp
      guardrailFindings: null,
    }),
  ];
  fs.appendFileSync(accessFile, `${corruptedLines.join('\n')}\n`, 'utf-8');

  const view = store.getByTraceId('trace-abc');
  assert.equal(view.traceId, 'trace-abc');
  assert.equal(view.totalSteps, 4);
  assert.deepEqual(
    view.steps.map((s) => s.requestId),
    ['req-step-1', 'req-step-2', 'req-step-none-a', 'req-step-none-b'],
  );

  // Dedup check: step 1 should carry the latest values (110.25ms, 160 prompt tokens)
  assert.equal(view.steps[0].totalMs, 110.25);
  assert.equal(view.steps[0].promptTokens, 160);

  // Malformed array field sanitization
  assert.equal(view.steps[2].guardrailFindings, undefined);
  assert.equal(view.steps[3].attemptErrors, undefined);
  assert.equal(view.steps[3].guardrailFindings?.length, 1);
  assert.equal(view.steps[3].guardrailFindings?.[0].rule, 'openai_api_key');

  // Totals aggregation: 110.25 + 200.5 + 30 + 50 = 390.75
  assert.equal(view.totalMs, 390.75);
  assert.equal(view.totalPromptTokens, 160 + 300 + 10 + 20);
  assert.equal(view.totalCompletionTokens, 45 + 80 + 5 + 10);
  assert.equal(view.totalCachedTokens, 10 + 200 + 0 + 5);
  assert.equal(view.totalCostUsd, 0.0042);
});

test('AccessLogStore.getByTraceId falls back to in-memory ring when logDir is omitted', () => {
  const store = new AccessLogStore({ maxBufferSize: 10 });

  store.record(
    makeLogEntry({
      requestId: 'mem-2',
      traceId: 'trace-mem',
      agentStep: 2,
      timestamp: '2026-01-01T00:00:02.000Z',
      totalMs: 80,
      promptTokens: 50,
      completionTokens: 25,
      cachedTokens: 10,
      costUsd: 0.0005,
    }),
  );
  store.record(
    makeLogEntry({
      requestId: 'mem-1',
      traceId: 'trace-mem',
      agentStep: 1,
      timestamp: '2026-01-01T00:00:01.000Z',
      totalMs: 40,
      promptTokens: 30,
      completionTokens: 15,
      cachedTokens: 0,
      costUsd: 0.0003,
    }),
  );

  const view = store.getByTraceId('trace-mem');
  assert.equal(view.totalSteps, 2);
  assert.deepEqual(
    view.steps.map((s) => s.requestId),
    ['mem-1', 'mem-2'],
  );
  assert.equal(view.totalMs, 120);
  assert.equal(view.totalPromptTokens, 80);
  assert.equal(view.totalCompletionTokens, 40);
  assert.equal(view.totalCachedTokens, 10);
  assert.equal(view.totalCostUsd, 0.0008);
});

test('AccessLogStore.getSummary tracks guardrail and affinity counters accurately', () => {
  const store = new AccessLogStore({ maxBufferSize: 20 });

  // 1. Guardrail blocked + affinity disabled
  store.record(
    makeLogEntry({
      requestId: 'r1',
      outcome: 'guardrail_blocked',
      statusCode: 400,
      upstreamId: 'none',
      affinityStatus: 'disabled',
      guardrailFindings: [
        { category: 'prompt_injection', rule: 'ignore_previous_instructions_en', action: 'blocked', count: 1 },
      ],
    }),
  );

  // 2. Guardrail redacted + output audited + affinity miss
  store.record(
    makeLogEntry({
      requestId: 'r2',
      outcome: 'ok',
      affinityStatus: 'miss',
      guardrailFindings: [
        { category: 'secret', rule: 'openai_api_key', action: 'redacted', count: 1 },
        { category: 'output_secret', rule: 'aws_access_key', action: 'audit', count: 1 },
      ],
    }),
  );

  // 3. Guardrail audited only + affinity hit
  store.record(
    makeLogEntry({
      requestId: 'r3',
      outcome: 'ok',
      affinityStatus: 'hit',
      guardrailFindings: [
        { category: 'pii', rule: 'email', action: 'audit', count: 2 },
      ],
    }),
  );

  // 4. Affinity fallback (pinned upstream failed, succeeded on backup)
  store.record(
    makeLogEntry({
      requestId: 'r4',
      outcome: 'ok',
      fallbackUsed: true,
      affinityStatus: 'fallback',
    }),
  );

  const summary = store.getSummary();
  assert.equal(summary.totalRequests, 4);
  assert.equal(summary.okRequests, 3);
  assert.equal(summary.errorRequests, 1);
  assert.equal(summary.guardrailBlockedRequests, 1);
  assert.equal(summary.guardrailRedactedRequests, 1);
  assert.equal(summary.guardrailAuditedRequests, 2);
  assert.equal(summary.affinityHits, 1);
  assert.equal(summary.affinityMisses, 1);
  assert.equal(summary.affinityFallbacks, 1);
  assert.equal(summary.fallbackRequests, 1);
});
