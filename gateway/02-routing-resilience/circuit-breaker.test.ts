import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
} from './circuit-breaker.js';
import type { CircuitState, UpstreamTarget } from './types.js';

function createClock(initialMs = 1_700_000_000_000) {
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

function makeTarget(id: string, port = 18000): UpstreamTarget {
  return {
    id,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    defaultModel: `${id}-model`,
  };
}

test('closed state: stays closed below failureThreshold and resets consecutiveFailures on success', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 3, cooldownMs: 10_000 },
    clock.nowFn,
  );
  const target = makeTarget('local-qwen');

  assert.equal(breaker.getState(), 'closed');

  assert.deepEqual(breaker.acquire(), {
    allowed: true,
    state: 'closed',
    probe: false,
    retryAfterMs: 0,
  });
  breaker.recordFailure('HTTP 503');
  assert.equal(breaker.getState(), 'closed');

  assert.equal(breaker.acquire().allowed, true);
  breaker.recordFailure('ECONNREFUSED');
  assert.equal(breaker.getState(), 'closed');

  let snap = breaker.getSnapshot(target);
  assert.equal(snap.consecutiveFailures, 2);
  assert.equal(snap.totalRequests, 2);
  assert.equal(snap.totalFailures, 2);
  assert.equal(snap.lastError, 'ECONNREFUSED');
  assert.equal(snap.lastFailureAt, new Date(clock.current()).toISOString());

  // A success resets consecutiveFailures back to 0
  clock.advance(500);
  assert.equal(breaker.acquire().allowed, true);
  breaker.recordSuccess();

  snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'closed');
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.totalRequests, 3);
  assert.equal(snap.totalSuccesses, 1);
  assert.equal(snap.totalFailures, 2);
  assert.equal(snap.lastSuccessAt, new Date(clock.current()).toISOString());

  // Two more failures still remain closed (below threshold 3)
  breaker.acquire();
  breaker.recordFailure('timeout 1');
  breaker.acquire();
  breaker.recordFailure('timeout 2');
  assert.equal(breaker.getState(), 'closed');
});

test('open state: trips at failureThreshold and rejects with decreasing retryAfterMs during cooldown', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 2, cooldownMs: 10_000 },
    clock.nowFn,
  );
  const target = makeTarget('local-qwen');

  breaker.acquire();
  breaker.recordFailure('502');
  breaker.acquire();
  breaker.recordFailure('503');

  assert.equal(breaker.getState(), 'open');

  const rejected1 = breaker.acquire();
  assert.deepEqual(rejected1, {
    allowed: false,
    state: 'open',
    probe: false,
    retryAfterMs: 10_000,
  });

  // Advance clock by 3500ms -> retryAfterMs decreases to 6500ms
  clock.advance(3_500);
  const rejected2 = breaker.acquire();
  assert.deepEqual(rejected2, {
    allowed: false,
    state: 'open',
    probe: false,
    retryAfterMs: 6_500,
  });

  // Rejected acquire() calls must NOT increment totalRequests
  const snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'open');
  assert.equal(snap.retryAfterMs, 6_500);
  assert.equal(snap.totalRequests, 2);
  assert.equal(snap.totalFailures, 2);
});

test('half_open probe lock: transitions after cooldown, blocks concurrent thundering herd, recovers on success', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 2, cooldownMs: 5_000 },
    clock.nowFn,
  );
  const target = makeTarget('local-qwen');

  breaker.acquire();
  breaker.recordFailure('err-1');
  breaker.acquire();
  breaker.recordFailure('err-2');
  assert.equal(breaker.getState(), 'open');

  // Elapse full cooldown
  clock.advance(5_000);
  assert.equal(breaker.getState(), 'half_open');

  // First acquire enters half_open and grabs single probe lock
  const probeAcquire = breaker.acquire();
  assert.deepEqual(probeAcquire, {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });

  let snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'half_open');
  assert.equal(snap.halfOpenInFlight, true);
  assert.equal(snap.retryAfterMs, 0);
  assert.equal(snap.totalRequests, 3);

  // Thundering-herd protection: second concurrent acquire is blocked
  const concurrentAcquire = breaker.acquire();
  assert.deepEqual(concurrentAcquire, {
    allowed: false,
    state: 'half_open',
    probe: false,
    retryAfterMs: 0,
  });
  assert.equal(breaker.getSnapshot(target).totalRequests, 3);

  // Probe succeeds -> transitions back to closed, resets counters and lock
  clock.advance(200);
  breaker.recordSuccess();

  snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'closed');
  assert.equal(snap.consecutiveFailures, 0);
  assert.equal(snap.halfOpenInFlight, false);
  assert.equal(snap.totalSuccesses, 1);
  assert.equal(snap.lastSuccessAt, new Date(clock.current()).toISOString());

  // Subsequent traffic flows normally in closed state
  assert.deepEqual(breaker.acquire(), {
    allowed: true,
    state: 'closed',
    probe: false,
    retryAfterMs: 0,
  });
});

test('half_open probe failure: immediately reopens circuit and refreshes cooldown timer', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 2, cooldownMs: 8_000 },
    clock.nowFn,
  );
  const target = makeTarget('local-qwen');

  breaker.acquire();
  breaker.recordFailure('err-1');
  breaker.acquire();
  breaker.recordFailure('err-2');

  clock.advance(8_000);
  const probe = breaker.acquire();
  assert.equal(probe.allowed, true);
  assert.equal(probe.probe, true);

  clock.advance(300);
  breaker.recordFailure('503');

  assert.equal(breaker.getState(), 'open');
  const snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'open');
  assert.equal(snap.halfOpenInFlight, false);
  assert.equal(snap.lastError, '503');
  assert.equal(snap.lastFailureAt, new Date(clock.current()).toISOString());
  assert.equal(snap.retryAfterMs, 8_000);

  // Cooldown was refreshed from failure timestamp
  clock.advance(7_999);
  assert.deepEqual(breaker.acquire(), {
    allowed: false,
    state: 'open',
    probe: false,
    retryAfterMs: 1,
  });

  clock.advance(1);
  assert.deepEqual(breaker.acquire(), {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });
});

test('half_open client-abort probe release: clears halfOpenInFlight without failing or reopening', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 2, cooldownMs: 5_000 },
    clock.nowFn,
  );
  const target = makeTarget('local-qwen');

  breaker.acquire();
  breaker.recordFailure('err-1');
  breaker.acquire();
  breaker.recordFailure('err-2');

  clock.advance(5_000);
  const probe1 = breaker.acquire();
  assert.deepEqual(probe1, {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });

  // Concurrent request blocked while probe1 is in-flight
  assert.equal(breaker.acquire().allowed, false);

  // Client aborts probe1 -> releaseProbe() frees the probe slot cleanly
  breaker.releaseProbe();

  const snap = breaker.getSnapshot(target);
  assert.equal(snap.state, 'half_open');
  assert.equal(snap.halfOpenInFlight, false);
  assert.equal(snap.consecutiveFailures, 2);
  assert.equal(snap.totalFailures, 2);

  // Next request can immediately become the new half_open probe
  const probe2 = breaker.acquire();
  assert.deepEqual(probe2, {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });

  // Calling releaseProbe() in closed state is a safe no-op
  breaker.recordSuccess();
  breaker.releaseProbe();
  assert.equal(breaker.getState(), 'closed');
});

test('config clamping: guards failureThreshold >= 1 and cooldownMs >= 0', () => {
  const clock = createClock();
  const breaker = new CircuitBreaker(
    { failureThreshold: 0, cooldownMs: -500 },
    clock.nowFn,
  );

  // failureThreshold clamped to 1, cooldownMs clamped to 0
  breaker.acquire();
  breaker.recordFailure('boom');
  // Since cooldownMs is 0, effective state is immediately half_open
  assert.equal(breaker.getState(), 'half_open');
  assert.deepEqual(breaker.acquire(), {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });
});

test('CircuitBreakerRegistry: manages per-upstream breakers, snapshots, and onStateChange hook', () => {
  const clock = createClock();
  const transitions: Array<{
    upstreamId: string;
    from: CircuitState;
    to: CircuitState;
    reason?: string;
  }> = [];

  const local = makeTarget('local-qwen', 18000);
  const cloud = makeTarget('cloud-primary', 18001);

  const registry = new CircuitBreakerRegistry(
    [local, cloud],
    { failureThreshold: 2, cooldownMs: 4_000 },
    {
      nowFn: clock.nowFn,
      onStateChange(upstreamId, from, to, reason) {
        transitions.push({ upstreamId, from, to, reason });
      },
    },
  );

  assert.equal(registry.peekState('local-qwen'), 'closed');
  assert.equal(registry.peekState('cloud-primary'), 'closed');

  // Fail local-qwen twice -> trips open; cloud-primary remains unaffected
  assert.equal(registry.acquire('local-qwen').allowed, true);
  registry.recordFailure('local-qwen', 'ECONNREFUSED');
  assert.equal(registry.acquire('local-qwen').allowed, true);
  registry.recordFailure('local-qwen', 'HTTP 503');

  assert.equal(registry.peekState('local-qwen'), 'open');
  assert.equal(registry.peekState('cloud-primary'), 'closed');
  assert.equal(registry.acquire('cloud-primary').allowed, true);
  registry.recordSuccess('cloud-primary');

  // Advance cooldown -> probe -> client abort release -> second probe fails -> reopen
  clock.advance(4_000);
  assert.equal(registry.peekState('local-qwen'), 'half_open');
  assert.deepEqual(registry.acquire('local-qwen'), {
    allowed: true,
    state: 'half_open',
    probe: true,
    retryAfterMs: 0,
  });
  registry.releaseProbe('local-qwen');
  assert.equal(registry.acquire('local-qwen').probe, true);
  registry.recordFailure('local-qwen', 'HTTP 502');
  assert.equal(registry.peekState('local-qwen'), 'open');

  // Advance cooldown again -> probe succeeds -> closed
  clock.advance(4_000);
  assert.equal(registry.acquire('local-qwen').probe, true);
  registry.recordSuccess('local-qwen');
  assert.equal(registry.peekState('local-qwen'), 'closed');

  assert.deepEqual(transitions, [
    { upstreamId: 'local-qwen', from: 'closed', to: 'open', reason: 'HTTP 503' },
    { upstreamId: 'local-qwen', from: 'open', to: 'half_open', reason: undefined },
    { upstreamId: 'local-qwen', from: 'half_open', to: 'open', reason: 'HTTP 502' },
    { upstreamId: 'local-qwen', from: 'open', to: 'half_open', reason: undefined },
    { upstreamId: 'local-qwen', from: 'half_open', to: 'closed', reason: undefined },
  ]);

  const snapshots = registry.getSnapshots();
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].id, 'local-qwen');
  assert.equal(snapshots[0].state, 'closed');
  assert.equal(snapshots[0].totalSuccesses, 1);
  assert.equal(snapshots[0].totalFailures, 3);
  assert.equal(snapshots[1].id, 'cloud-primary');
  assert.equal(snapshots[1].state, 'closed');
  assert.equal(snapshots[1].totalSuccesses, 1);

  // Unknown upstream throws
  assert.throws(() => registry.acquire('non-existent'), /Unknown upstream/);
});
