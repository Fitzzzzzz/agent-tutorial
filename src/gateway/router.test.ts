import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter, computeAffinityKey } from './router.js';
import type { AffinityConfig, RouteRule, UpstreamTarget } from './types.js';

function createClock(initialMs = 1_750_000_000_000) {
  let now = initialMs;
  return {
    nowFn: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function makeUpstreams(): UpstreamTarget[] {
  return [
    {
      id: 'local-a',
      baseUrl: 'http://127.0.0.1:8081/v1',
      defaultModel: 'qwen-local',
    },
    {
      id: 'local-b',
      baseUrl: 'http://127.0.0.1:8082/v1',
      defaultModel: 'qwen-local',
    },
    {
      id: 'cloud-backup',
      baseUrl: 'https://cloud.example.com/v1',
      defaultModel: 'deepseek-chat',
    },
  ];
}

test('computeAffinityKey prefers trimmed x-session-id over system/tools prefix hash', () => {
  const key = computeAffinityKey('  sess-42  ', {
    messages: [{ role: 'system', content: 'You are a helpful coding assistant.' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
  });

  assert.equal(key, 'session:sess-42');
});

test('computeAffinityKey falls back to deterministic prefix:<16-hex> from system messages + tools across multi-turn appends', () => {
  const systemMsg = { role: 'system', content: 'You are Mini-Agent v4.' };
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  ];

  const turn1Key = computeAffinityKey(undefined, {
    messages: [systemMsg, { role: 'user', content: '帮我看下 package.json' }],
    tools,
  });

  const turn2Key = computeAffinityKey('   ', {
    messages: [
      systemMsg,
      { role: 'user', content: '帮我看下 package.json' },
      { role: 'assistant', content: '好的，我先读取文件。' },
      { role: 'tool', tool_call_id: 'call_1', content: '{"name":"agent-tutorial"}' },
      { role: 'user', content: '再帮我检查一下依赖' },
    ],
    tools,
  });

  assert.ok(turn1Key);
  assert.match(turn1Key, /^prefix:[0-9a-f]{16}$/);
  assert.equal(turn2Key, turn1Key);

  // Changing system prompt or tools produces a different prefix hash
  const differentSystemKey = computeAffinityKey(undefined, {
    messages: [{ role: 'system', content: 'Different system prompt.' }],
    tools,
  });
  assert.ok(differentSystemKey);
  assert.match(differentSystemKey, /^prefix:[0-9a-f]{16}$/);
  assert.notEqual(differentSystemKey, turn1Key);
});

test('computeAffinityKey returns undefined when neither x-session-id nor system/tools exist', () => {
  assert.equal(
    computeAffinityKey(undefined, {
      messages: [{ role: 'user', content: 'hello' }],
    }),
    undefined,
  );
  assert.equal(
    computeAffinityKey('  ', {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
    }),
    undefined,
  );
  assert.equal(computeAffinityKey(undefined, {}), undefined);
});

test('ModelRouter preserves Nginx SWRR (A:3, B:1 -> A, A, B, A) when affinity is disabled or key omitted', () => {
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'weighted',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 3 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
      ],
    },
  ];

  // Disabled affinity config
  const disabledRouter = new ModelRouter(
    upstreams,
    routes,
    'weighted',
    { enabled: false, ttlMs: 60_000, maxEntries: 100 },
  );

  const picksDisabled: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = disabledRouter.resolve('weighted', 'session:s1');
    assert.equal(res.affinityStatus, 'disabled');
    assert.equal(res.pinnedUpstreamId, undefined);
    picksDisabled.push(res.candidates[0].upstream.id);
  }
  assert.deepEqual(picksDisabled, ['local-a', 'local-a', 'local-b', 'local-a']);

  // Enabled affinity config, but affinityKey omitted
  const enabledNoKeyRouter = new ModelRouter(
    upstreams,
    routes,
    'weighted',
    { enabled: true, ttlMs: 60_000, maxEntries: 100 },
  );

  const picksNoKey: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = enabledNoKeyRouter.resolve('weighted');
    assert.equal(res.affinityStatus, 'disabled');
    assert.equal(res.affinityKey, undefined);
    picksNoKey.push(res.candidates[0].upstream.id);
  }
  assert.deepEqual(picksNoKey, ['local-a', 'local-a', 'local-b', 'local-a']);
});

test('ModelRouter sticky affinity lifecycle sticks session:s1 to local-a while keeping local-b as fallback and letting session:s2 balance independently', () => {
  const clock = createClock();
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 1 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
        { upstreamId: 'cloud-backup', priority: 2, weight: 1 },
      ],
    },
  ];
  const affinity: AffinityConfig = { enabled: true, ttlMs: 600_000, maxEntries: 100 };
  const router = new ModelRouter(upstreams, routes, 'agent-auto', affinity, clock.nowFn);

  // Turn 1 with session:s1 -> miss, SWRR picks local-a
  const turn1 = router.resolve('agent-auto', 'session:s1');
  assert.equal(turn1.routeAlias, 'agent-auto');
  assert.equal(turn1.affinityKey, 'session:s1');
  assert.equal(turn1.affinityStatus, 'miss');
  assert.equal(turn1.pinnedUpstreamId, undefined);
  assert.equal(turn1.candidates[0].upstream.id, 'local-a');
  assert.deepEqual(
    turn1.candidates.map((c) => c.upstream.id),
    ['local-a', 'local-b', 'cloud-backup'],
  );

  // Caller records binding after upstream success
  router.recordAffinity('agent-auto', 'session:s1', 'local-a');
  assert.equal(router.getAffinityStats().activeBindings, 1);

  // Turn 2 & Turn 3 with session:s1 -> hit, sticks to local-a with local-b & cloud-backup as fallbacks
  for (const turn of [2, 3]) {
    const res = router.resolve('agent-auto', 'session:s1');
    assert.equal(res.affinityStatus, 'hit', `turn ${turn} should hit`);
    assert.equal(res.pinnedUpstreamId, 'local-a');
    assert.equal(res.candidates[0].upstream.id, 'local-a');
    assert.equal(res.candidates[1].upstream.id, 'local-b');
    assert.equal(res.candidates[2].upstream.id, 'cloud-backup');
    assert.equal(res.candidates[0].isFallback, false);
    assert.equal(res.candidates[1].isFallback, false);
    assert.equal(res.candidates[2].isFallback, true);
  }

  // Different session session:s2 is NOT pinned to local-a -> SWRR picks local-b
  const s2Turn1 = router.resolve('agent-auto', 'session:s2');
  assert.equal(s2Turn1.affinityStatus, 'miss');
  assert.equal(s2Turn1.pinnedUpstreamId, undefined);
  assert.equal(s2Turn1.candidates[0].upstream.id, 'local-b');
});

test('ModelRouter expires affinity bindings after ttlMs and re-elects via SWRR', () => {
  const clock = createClock();
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 1 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
      ],
    },
  ];
  const router = new ModelRouter(
    upstreams,
    routes,
    'agent-auto',
    { enabled: true, ttlMs: 30_000, maxEntries: 10 },
    clock.nowFn,
  );

  const first = router.resolve('agent-auto', 'session:s1');
  assert.equal(first.affinityStatus, 'miss');
  assert.equal(first.candidates[0].upstream.id, 'local-a');
  router.recordAffinity('agent-auto', 'session:s1', 'local-a');

  // Before TTL expires -> hit
  clock.advance(29_999);
  const beforeExpiry = router.resolve('agent-auto', 'session:s1');
  assert.equal(beforeExpiry.affinityStatus, 'hit');
  assert.equal(beforeExpiry.pinnedUpstreamId, 'local-a');

  // Advance past TTL -> miss & re-elect via SWRR (local-b is next in SWRR)
  clock.advance(2);
  const afterExpiry = router.resolve('agent-auto', 'session:s1');
  assert.equal(afterExpiry.affinityStatus, 'miss');
  assert.equal(afterExpiry.pinnedUpstreamId, undefined);
  assert.equal(afterExpiry.candidates[0].upstream.id, 'local-b');
  assert.equal(router.getAffinityStats().activeBindings, 0);
});

test('ModelRouter evicts oldest affinity entry when exceeding maxEntries', () => {
  const clock = createClock();
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 1 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
      ],
    },
  ];
  const router = new ModelRouter(
    upstreams,
    routes,
    'agent-auto',
    { enabled: true, ttlMs: 60_000, maxEntries: 3 },
    clock.nowFn,
  );

  router.recordAffinity('agent-auto', 'session:s1', 'local-a');
  router.recordAffinity('agent-auto', 'session:s2', 'local-b');
  router.recordAffinity('agent-auto', 'session:s3', 'local-a');
  assert.equal(router.getAffinityStats().activeBindings, 3);

  // Inserting maxEntries + 1 evicts the oldest key (session:s1)
  router.recordAffinity('agent-auto', 'session:s4', 'local-b');
  assert.equal(router.getAffinityStats().activeBindings, 3);

  assert.equal(router.resolve('agent-auto', 'session:s1').affinityStatus, 'miss');
  assert.equal(router.resolve('agent-auto', 'session:s2').affinityStatus, 'hit');
  assert.equal(router.resolve('agent-auto', 'session:s3').affinityStatus, 'hit');
  assert.equal(router.resolve('agent-auto', 'session:s4').affinityStatus, 'hit');
});

test('ModelRouter failover refresh updates pin to new upstream cleanly', () => {
  const clock = createClock();
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 1 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
      ],
    },
  ];
  const router = new ModelRouter(
    upstreams,
    routes,
    'agent-auto',
    { enabled: true, ttlMs: 60_000, maxEntries: 10 },
    clock.nowFn,
  );

  router.recordAffinity('agent-auto', 'session:s1', 'local-a');
  assert.equal(router.resolve('agent-auto', 'session:s1').pinnedUpstreamId, 'local-a');

  // Failover happens: local-a fails, local-b succeeds -> refresh pin to local-b
  router.recordAffinity('agent-auto', 'session:s1', 'local-b');

  const afterFailover = router.resolve('agent-auto', 'session:s1');
  assert.equal(afterFailover.affinityStatus, 'hit');
  assert.equal(afterFailover.pinnedUpstreamId, 'local-b');
  assert.equal(afterFailover.candidates[0].upstream.id, 'local-b');
  assert.equal(afterFailover.candidates[1].upstream.id, 'local-a');
  assert.equal(router.getAffinityStats().activeBindings, 1);
});

test('ModelRouter falls back to safe AffinityConfig defaults when ttlMs or maxEntries are non-finite', () => {
  const upstreams = makeUpstreams();
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-a', priority: 1, weight: 1 },
        { upstreamId: 'local-b', priority: 1, weight: 1 },
      ],
    },
  ];
  const router = new ModelRouter(upstreams, routes, 'agent-auto', {
    enabled: true,
    ttlMs: Number.NaN,
    maxEntries: Number.POSITIVE_INFINITY,
  });

  const stats = router.getAffinityStats();
  assert.equal(stats.enabled, true);
  assert.equal(stats.ttlMs, 600_000);
  assert.equal(stats.maxEntries, 1000);
});
