import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DualTokenBucketLimiter,
  estimatePromptTokens,
  estimateRequestTokens,
} from './rate-limiter.js';

function createClock(initialMs = 1_750_000_000_000) {
  let now = initialMs;
  return {
    nowFn: () => now,
    advance(ms: number) {
      now += ms;
    },
    current() {
      return now;
    },
  };
}

test('estimatePromptTokens handles ASCII, CJK, array content blocks, and tool_calls', () => {
  assert.equal(estimatePromptTokens([]), 0);

  const asciiTokens = estimatePromptTokens([
    { role: 'user', content: 'Hello world, this is a simple English prompt.' },
  ]);
  const cjkTokens = estimatePromptTokens([
    { role: 'user', content: '你好世界，这是一段测试中文提示词的估算长度。' },
  ]);

  assert.ok(asciiTokens > 0);
  // CJK characters carry higher token density than equal-length ASCII
  assert.ok(cjkTokens > asciiTokens);

  const arrayBlockTokens = estimatePromptTokens([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this architecture diagram in detail.' },
        { type: 'image_url', image_url: { url: 'https://example.com/arch.png' } },
      ],
    },
  ]);
  assert.ok(arrayBlockTokens > asciiTokens);

  const toolCallTokens = estimatePromptTokens([
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'search_docs',
            arguments: JSON.stringify({ query: 'token bucket rate limit', limit: 10 }),
          },
        },
      ],
    },
  ]);
  assert.ok(toolCallTokens > 10);
});

test('estimateRequestTokens includes prompt estimate and caps completion reserve at min(max_tokens ?? 512, 2048)', () => {
  const messages = [{ role: 'user', content: 'ping' }];
  const promptOnly = estimatePromptTokens(messages);

  // Default reserve = 512 when max_tokens omitted
  const defaultEst = estimateRequestTokens({ model: 'agent-local', messages });
  assert.equal(defaultEst, promptOnly + 512);

  // Explicit small max_tokens respected
  const smallEst = estimateRequestTokens({
    model: 'agent-local',
    messages,
    max_tokens: 128,
  });
  assert.equal(smallEst, promptOnly + 128);

  // Large max_tokens capped at 2048
  const cappedEst = estimateRequestTokens({
    model: 'agent-local',
    messages,
    max_tokens: 16_384,
  });
  assert.equal(cappedEst, promptOnly + 2048);
});

test('DualTokenBucketLimiter continuously refills RPM and TPM over elapsed ms up to capacity', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);
  const policy = { rpmLimit: 6, tpmLimit: 600 };

  // Exhaust 3 RPM and 300 TPM immediately
  for (let i = 0; i < 3; i += 1) {
    const res = limiter.tryAcquire('k1', policy, 100);
    assert.equal(res.allowed, true);
  }

  let snap = limiter.peek('k1', policy);
  assert.equal(snap.rpmRemaining, 3);
  assert.equal(snap.tpmRemaining, 300);

  // Advance 20 seconds -> refills +2 RPM (6/60*20) and +200 TPM (600/60*20)
  clock.advance(20_000);
  snap = limiter.peek('k1', policy);
  assert.equal(snap.rpmRemaining, 5);
  assert.equal(snap.tpmRemaining, 500);

  // Advance 120 seconds -> clamped to capacity (6 RPM, 600 TPM)
  clock.advance(120_000);
  snap = limiter.peek('k1', policy);
  assert.equal(snap.rpmRemaining, 6);
  assert.equal(snap.tpmRemaining, 600);
});

test('atomic dual-check: TPM rejection does NOT consume RPM, and RPM rejection does NOT consume TPM', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);

  // Case 1: TPM fails while RPM is available -> RPM must stay untouched
  const policyTpmTight = { rpmLimit: 10, tpmLimit: 500 };
  const first = limiter.tryAcquire('k-tpm', policyTpmTight, 400);
  assert.equal(first.allowed, true);
  assert.equal(first.snapshot.rpmRemaining, 9);
  assert.equal(first.snapshot.tpmRemaining, 100);

  const rejectedTpm = limiter.tryAcquire('k-tpm', policyTpmTight, 200);
  assert.equal(rejectedTpm.allowed, false);
  assert.equal(rejectedTpm.snapshot.reason, 'tpm_exceeded');
  assert.equal(rejectedTpm.snapshot.rpmRemaining, 9);
  assert.equal(rejectedTpm.snapshot.tpmRemaining, 100);
  // Needed 200, available 100 -> deficit 100 at 500/60s => 12s
  assert.equal(rejectedTpm.snapshot.retryAfterSec, 12);

  // Verify peek still has 9 RPM
  assert.equal(limiter.peek('k-tpm', policyTpmTight).rpmRemaining, 9);

  // Case 2: RPM fails while TPM is available -> TPM must stay untouched
  const policyRpmTight = { rpmLimit: 2, tpmLimit: 10_000 };
  assert.equal(limiter.tryAcquire('k-rpm', policyRpmTight, 100).allowed, true);
  assert.equal(limiter.tryAcquire('k-rpm', policyRpmTight, 100).allowed, true);

  const rejectedRpm = limiter.tryAcquire('k-rpm', policyRpmTight, 500);
  assert.equal(rejectedRpm.allowed, false);
  assert.equal(rejectedRpm.snapshot.reason, 'rpm_exceeded');
  assert.equal(rejectedRpm.snapshot.rpmRemaining, 0);
  assert.equal(rejectedRpm.snapshot.tpmRemaining, 9_800);
  // Needed 1 RPM, available 0 -> deficit 1 at 2/60s => 30s
  assert.equal(rejectedRpm.snapshot.retryAfterSec, 30);

  assert.equal(limiter.peek('k-rpm', policyRpmTight).tpmRemaining, 9_800);
});

test('retryAfterSec enforces minimum 1s on small deficit and 60s when estimatedTokens > tpmLimit', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);

  // Single request larger than total tpmLimit -> retryAfterSec = 60
  const policy = { rpmLimit: 60, tpmLimit: 1_000 };
  const tooBig = limiter.tryAcquire('k-big', policy, 1_500);
  assert.equal(tooBig.allowed, false);
  assert.equal(tooBig.snapshot.reason, 'tpm_exceeded');
  assert.equal(tooBig.snapshot.retryAfterSec, 60);
  assert.equal(tooBig.snapshot.rpmRemaining, 60);

  // Tiny deficit still yields minimum retryAfterSec = 1
  const highRatePolicy = { rpmLimit: 600, tpmLimit: 600_000 };
  assert.equal(limiter.tryAcquire('k-fast', highRatePolicy, 600_000).allowed, true);
  const tinyDeficit = limiter.tryAcquire('k-fast', highRatePolicy, 10);
  assert.equal(tinyDeficit.allowed, false);
  assert.equal(tinyDeficit.snapshot.reason, 'tpm_exceeded');
  assert.equal(tinyDeficit.snapshot.retryAfterSec, 1);
});

test('rollback restores both RPM and TPM (clamped to capacity) and is strictly idempotent', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);
  const policy = { rpmLimit: 5, tpmLimit: 1_000 };

  const res = limiter.tryAcquire('k-rb', policy, 400);
  assert.equal(res.allowed, true);
  if (!res.allowed) return;

  assert.equal(limiter.peek('k-rb', policy).rpmRemaining, 4);
  assert.equal(limiter.peek('k-rb', policy).tpmRemaining, 600);

  // Rollback restores 1 RPM and 400 TPM
  limiter.rollback(res.reservation);
  assert.equal(res.reservation.settled, true);
  assert.equal(limiter.peek('k-rb', policy).rpmRemaining, 5);
  assert.equal(limiter.peek('k-rb', policy).tpmRemaining, 1_000);

  // Calling rollback again does not double-refund
  const res2 = limiter.tryAcquire('k-rb', policy, 300);
  assert.equal(res2.allowed, true);
  limiter.rollback(res.reservation); // already settled -> no-op
  assert.equal(limiter.peek('k-rb', policy).rpmRemaining, 4);
  assert.equal(limiter.peek('k-rb', policy).tpmRemaining, 700);
});

test('reconcile refunds under-usage (including 0 on upstream error), charges over-usage debt (clamped at -tpmLimit), and is idempotent', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);
  const policy = { rpmLimit: 60, tpmLimit: 1_000 };

  // 1. Under-usage refund (actual = 150 < estimated = 400 -> refund 250)
  const r1 = limiter.tryAcquire('k-rec', policy, 400);
  assert.equal(r1.allowed, true);
  if (!r1.allowed) return;
  limiter.reconcile(r1.reservation, 150);
  assert.equal(limiter.peek('k-rec', policy).tpmRemaining, 850);
  // RPM is NOT refunded by reconcile (the request was sent)
  assert.equal(limiter.peek('k-rec', policy).rpmRemaining, 59);

  // Idempotent: second reconcile and rollback after reconcile are no-ops
  limiter.reconcile(r1.reservation, 0);
  limiter.rollback(r1.reservation);
  assert.equal(limiter.peek('k-rec', policy).tpmRemaining, 850);
  assert.equal(limiter.peek('k-rec', policy).rpmRemaining, 59);

  // 2. Upstream failure (actual = 0 -> full TPM refund, capped at tpmLimit)
  const r2 = limiter.tryAcquire('k-fail', policy, 600);
  assert.equal(r2.allowed, true);
  if (!r2.allowed) return;
  limiter.reconcile(r2.reservation, 0);
  assert.equal(limiter.peek('k-fail', policy).tpmRemaining, 1_000);

  // 3. Over-usage debt pushes bucket negative and forces subsequent request to wait
  const r3 = limiter.tryAcquire('k-debt', policy, 400);
  assert.equal(r3.allowed, true);
  if (!r3.allowed) return;
  // Remaining was 600; actual was 1500 => delta = -1100 => bucket becomes -500
  limiter.reconcile(r3.reservation, 1_500);
  assert.equal(limiter.peek('k-debt', policy).tpmRemaining, 0);

  const blocked = limiter.tryAcquire('k-debt', policy, 200);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.snapshot.reason, 'tpm_exceeded');
  // Deficit is 200 - (-500) = 700 at 1000/60s => 42s
  assert.equal(blocked.snapshot.retryAfterSec, 42);

  // Advancing 42s refills 700 tokens (-500 + 700 = 200), allowing the 200-token request
  clock.advance(42_000);
  const unblocked = limiter.tryAcquire('k-debt', policy, 200);
  assert.equal(unblocked.allowed, true);

  // 4. Extreme over-usage is clamped at -tpmLimit floor (-1000)
  const r4 = limiter.tryAcquire('k-floor', policy, 400);
  assert.equal(r4.allowed, true);
  if (!r4.allowed) return;
  limiter.reconcile(r4.reservation, 10_000);
  // Clamped at -1000: a 100-token request needs 1100 tokens -> 66s
  const blockedFloor = limiter.tryAcquire('k-floor', policy, 100);
  assert.equal(blockedFloor.allowed, false);
  assert.equal(blockedFloor.snapshot.reason, 'tpm_exceeded');
  assert.equal(blockedFloor.snapshot.retryAfterSec, 66);
});

test('dynamic policy updates clamp buckets cleanly when limits shrink or grow', () => {
  const clock = createClock();
  const limiter = new DualTokenBucketLimiter(clock.nowFn);

  // Start with generous policy
  const high = { rpmLimit: 100, tpmLimit: 10_000 };
  const r1 = limiter.tryAcquire('k-dyn', high, 1_000);
  assert.equal(r1.allowed, true);
  assert.equal(r1.snapshot.rpmRemaining, 99);
  assert.equal(r1.snapshot.tpmRemaining, 9_000);

  // Shrink policy -> bucket clamps to new lower capacity immediately
  const low = { rpmLimit: 5, tpmLimit: 500 };
  const snapLow = limiter.peek('k-dyn', low);
  assert.equal(snapLow.rpmLimit, 5);
  assert.equal(snapLow.rpmRemaining, 5);
  assert.equal(snapLow.tpmLimit, 500);
  assert.equal(snapLow.tpmRemaining, 500);

  const r2 = limiter.tryAcquire('k-dyn', low, 200);
  assert.equal(r2.allowed, true);
  assert.equal(r2.snapshot.rpmRemaining, 4);
  assert.equal(r2.snapshot.tpmRemaining, 300);

  // Grow policy again -> refills toward higher capacity over time
  clock.advance(30_000);
  const higher = { rpmLimit: 20, tpmLimit: 2_000 };
  const snapHigher = limiter.peek('k-dyn', higher);
  assert.equal(snapHigher.rpmLimit, 20);
  assert.equal(snapHigher.rpmRemaining, 14); // 4 + 10
  assert.equal(snapHigher.tpmLimit, 2_000);
  assert.equal(snapHigher.tpmRemaining, 1_300); // 300 + 1000
});
