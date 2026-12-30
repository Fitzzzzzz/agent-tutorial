import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelRouter } from './router.js';
import type { RouteRule, UpstreamTarget } from './types.js';

function makeUpstream(
  id: string,
  defaultModel: string,
  port = 18000,
): UpstreamTarget {
  return {
    id,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    defaultModel,
  };
}

test('exact logical alias match sorts by priority ascending and marks isFallback for backup groups', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('local-qwen', 'qwen3-30b', 8080),
    makeUpstream('cloud-deepseek', 'deepseek-chat', 9001),
    makeUpstream('cloud-backup', 'gpt-4o-mini', 9002),
  ];

  // Intentionally declare targets out of priority order to verify sorting
  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'cloud-backup', priority: 3, weight: 1 },
        { upstreamId: 'local-qwen', priority: 1, weight: 1 },
        {
          upstreamId: 'cloud-deepseek',
          model: 'deepseek-reasoner',
          priority: 2,
          weight: 1,
        },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'agent-auto');
  const res = router.resolve('agent-auto');

  assert.equal(res.routeAlias, 'agent-auto');
  assert.equal(res.candidates.length, 3);

  assert.deepEqual(
    res.candidates.map((c) => ({
      id: c.upstream.id,
      model: c.model,
      priority: c.priority,
      weight: c.weight,
      isFallback: c.isFallback,
    })),
    [
      {
        id: 'local-qwen',
        model: 'qwen3-30b',
        priority: 1,
        weight: 1,
        isFallback: false,
      },
      {
        id: 'cloud-deepseek',
        model: 'deepseek-reasoner',
        priority: 2,
        weight: 1,
        isFallback: true,
      },
      {
        id: 'cloud-backup',
        model: 'gpt-4o-mini',
        priority: 3,
        weight: 1,
        isFallback: true,
      },
    ],
  );
});

test('same-priority group uses Nginx Smooth Weighted Round-Robin (A:3, B:1 -> A, A, B, A) and preserves intra-group fallback order', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('node-a', 'model-a', 8081),
    makeUpstream('node-b', 'model-b', 8082),
    makeUpstream('cloud-fallback', 'model-cloud', 9090),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'weighted-pool',
      targets: [
        { upstreamId: 'node-a', priority: 1, weight: 3 },
        { upstreamId: 'node-b', priority: 1, weight: 1 },
        { upstreamId: 'cloud-fallback', priority: 2, weight: 1 },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'weighted-pool');

  const primaries: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const res = router.resolve('weighted-pool');
    assert.equal(res.routeAlias, 'weighted-pool');
    assert.equal(res.candidates.length, 3);

    primaries.push(res.candidates[0].upstream.id);

    // Every candidate list must include both priority-1 targets (isFallback: false)
    // followed by the priority-2 target (isFallback: true).
    const primaryGroupIds = res.candidates
      .slice(0, 2)
      .map((c) => c.upstream.id);
    assert.deepEqual(new Set(primaryGroupIds), new Set(['node-a', 'node-b']));
    assert.equal(res.candidates[0].isFallback, false);
    assert.equal(res.candidates[1].isFallback, false);
    assert.equal(res.candidates[2].upstream.id, 'cloud-fallback');
    assert.equal(res.candidates[2].isFallback, true);
  }

  // Strictly smooth distribution: A, A, B, A repeating (not bunched A, A, A, B)
  assert.deepEqual(primaries, [
    'node-a',
    'node-a',
    'node-b',
    'node-a',
    'node-a',
    'node-a',
    'node-b',
    'node-a',
  ]);
});

test('Nginx SWRR handles 3 targets (5, 1, 1) with canonical smooth sequence A, A, B, A, C, A, A', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('a', 'model-a', 8081),
    makeUpstream('b', 'model-b', 8082),
    makeUpstream('c', 'model-c', 8083),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'tri-pool',
      targets: [
        { upstreamId: 'a', priority: 1, weight: 5 },
        { upstreamId: 'b', priority: 1, weight: 1 },
        { upstreamId: 'c', priority: 1, weight: 1 },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'tri-pool');
  const picked: string[] = [];

  for (let i = 0; i < 7; i += 1) {
    const res = router.resolve('tri-pool');
    picked.push(res.candidates[0].upstream.id);
    assert.deepEqual(
      new Set(res.candidates.map((c) => c.upstream.id)),
      new Set(['a', 'b', 'c']),
    );
    assert.ok(res.candidates.every((c) => c.isFallback === false));
  }

  assert.deepEqual(picked, ['a', 'a', 'b', 'a', 'c', 'a', 'a']);
});

test('SWRR state is isolated per (alias, priority) group', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('a', 'model-a', 8081),
    makeUpstream('b', 'model-b', 8082),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'pool-1',
      targets: [
        { upstreamId: 'a', priority: 1, weight: 1 },
        { upstreamId: 'b', priority: 1, weight: 1 },
      ],
    },
    {
      alias: 'pool-2',
      targets: [
        { upstreamId: 'a', priority: 1, weight: 1 },
        { upstreamId: 'b', priority: 1, weight: 1 },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'pool-1');

  assert.equal(router.resolve('pool-1').candidates[0].upstream.id, 'a');
  // pool-2 starts fresh at 'a' despite pool-1 having advanced
  assert.equal(router.resolve('pool-2').candidates[0].upstream.id, 'a');
  assert.equal(router.resolve('pool-1').candidates[0].upstream.id, 'b');
  assert.equal(router.resolve('pool-2').candidates[0].upstream.id, 'b');
});

test('physical model direct match resolves with routeAlias "direct" and isFallback false', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('local-qwen', 'Qwen3-30B-A3B-4bit', 8080),
    makeUpstream('cloud-primary', 'deepseek-chat', 9001),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-qwen', priority: 1, weight: 1 },
        { upstreamId: 'cloud-primary', priority: 2, weight: 1 },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'agent-auto');
  const res = router.resolve('deepseek-chat');

  assert.equal(res.routeAlias, 'direct');
  assert.equal(res.candidates.length, 1);
  assert.equal(res.candidates[0].upstream.id, 'cloud-primary');
  assert.equal(res.candidates[0].model, 'deepseek-chat');
  assert.equal(res.candidates[0].isFallback, false);
});

test('unknown or empty model falls back to defaultRoute', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('local-qwen', 'qwen3', 8080),
    makeUpstream('cloud-primary', 'deepseek-chat', 9001),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'agent-local',
      targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }],
    },
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-qwen', priority: 1, weight: 1 },
        { upstreamId: 'cloud-primary', priority: 2, weight: 1 },
      ],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'agent-auto');

  const unknownRes = router.resolve('gpt-99-ultra');
  assert.equal(unknownRes.routeAlias, 'agent-auto');
  assert.deepEqual(
    unknownRes.candidates.map((c) => c.upstream.id),
    ['local-qwen', 'cloud-primary'],
  );

  const emptyRes = router.resolve('   ');
  assert.equal(emptyRes.routeAlias, 'agent-auto');
  assert.equal(emptyRes.candidates[0].upstream.id, 'local-qwen');
});

test('listLogicalModels preserves declaration order and getRoutes returns shallow-cloned rules', () => {
  const upstreams: UpstreamTarget[] = [
    makeUpstream('local-qwen', 'qwen3', 8080),
    makeUpstream('cloud-primary', 'deepseek-chat', 9001),
  ];

  const routes: RouteRule[] = [
    {
      alias: 'agent-auto',
      targets: [
        { upstreamId: 'local-qwen', priority: 1, weight: 1 },
        { upstreamId: 'cloud-primary', priority: 2, weight: 1 },
      ],
    },
    {
      alias: 'agent-local',
      targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }],
    },
    {
      alias: 'agent-cloud',
      targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }],
    },
  ];

  const router = new ModelRouter(upstreams, routes, 'agent-auto');

  assert.deepEqual(router.listLogicalModels(), [
    'agent-auto',
    'agent-local',
    'agent-cloud',
  ]);

  const snapshot = router.getRoutes();
  assert.deepEqual(snapshot, routes);

  // Mutating returned snapshot must NOT affect router internals
  snapshot[0].alias = 'mutated';
  snapshot[0].targets.push({ upstreamId: 'cloud-primary', priority: 9, weight: 9 });
  snapshot[0].targets[0].priority = 99;
  snapshot.pop();

  assert.deepEqual(router.listLogicalModels(), [
    'agent-auto',
    'agent-local',
    'agent-cloud',
  ]);
  const fresh = router.getRoutes();
  assert.equal(fresh.length, 3);
  assert.equal(fresh[0].alias, 'agent-auto');
  assert.equal(fresh[0].targets.length, 2);
  assert.equal(fresh[0].targets[0].priority, 1);
});
