import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildConfigFromEnv,
  isSelfLoopUrl,
  loadConfigFromFile,
} from './config.js';

function withTempJson(
  content: string,
  fn: (filePath: string) => void,
): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-02-config-'));
  const filePath = path.join(dir, 'gateway.config.json');
  try {
    fs.writeFileSync(filePath, content, 'utf8');
    fn(filePath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('isSelfLoopUrl detects symmetric loopback/wildcard hosts, implicit default ports, and exact host matches', () => {
  assert.equal(isSelfLoopUrl('http://127.0.0.1:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://localhost:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://[::1]:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://127.0.0.1:3100/v1', '0.0.0.0', 3100), true);
  assert.equal(isSelfLoopUrl('http://0.0.0.0:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://127.0.0.1/v1', '127.0.0.1', 80), true);
  assert.equal(isSelfLoopUrl('https://localhost/v1', '127.0.0.1', 443), true);
  assert.equal(isSelfLoopUrl('http://192.168.1.50:3100/v1', '192.168.1.50', 3100), true);

  // Different port or external host -> not a self-loop
  assert.equal(isSelfLoopUrl('http://127.0.0.1:8080/v1', '127.0.0.1', 3100), false);
  assert.equal(isSelfLoopUrl('https://api.deepseek.com/v1', '127.0.0.1', 3100), false);
  assert.equal(isSelfLoopUrl('http://192.168.1.51:3100/v1', '192.168.1.50', 3100), false);
  assert.equal(isSelfLoopUrl('not-a-valid-url', '127.0.0.1', 3100), false);
});

test('buildConfigFromEnv auto-builds hybrid local + cloud config with agent-auto/local/cloud routes', () => {
  const { config, warnings } = buildConfigFromEnv({
    LOCAL_MODEL_PATH: './models/Qwen3-30B-A3B-4bit',
    LOCAL_ENGINE_HOST: '127.0.0.1',
    LOCAL_ENGINE_PORT: '8080',
    LLM_BASE_URL: 'https://api.deepseek.com///',
    LLM_API_KEY: 'sk-test-cloud',
    LLM_MODEL: 'deepseek-chat',
    GATEWAY_CB_THRESHOLD: '4',
    GATEWAY_CB_COOLDOWN_MS: '20000',
    GATEWAY_MAX_RETRIES: '2',
    GATEWAY_RETRY_BASE_MS: '300',
  });

  assert.deepEqual(warnings, []);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3100);
  assert.equal(config.defaultRoute, 'agent-auto');
  assert.equal(config.circuitBreaker.failureThreshold, 4);
  assert.equal(config.circuitBreaker.cooldownMs, 20_000);
  assert.equal(config.retry.maxRetriesPerTarget, 2);
  assert.equal(config.retry.baseDelayMs, 300);

  assert.equal(config.upstreams.length, 2);
  const local = config.upstreams.find((u) => u.id === 'local-qwen');
  const cloud = config.upstreams.find((u) => u.id === 'cloud-primary');

  assert.ok(local);
  assert.equal(local.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal(local.defaultModel, './models/Qwen3-30B-A3B-4bit');

  assert.ok(cloud);
  // Preserves https://api.deepseek.com without forcing /v1, stripping trailing slashes
  assert.equal(cloud.baseUrl, 'https://api.deepseek.com');
  assert.equal(cloud.apiKey, 'sk-test-cloud');
  assert.equal(cloud.defaultModel, 'deepseek-chat');

  const routeMap = new Map(config.routes.map((r) => [r.alias, r]));
  assert.deepEqual([...routeMap.keys()], ['agent-auto', 'agent-local', 'agent-cloud']);
  assert.deepEqual(routeMap.get('agent-auto')?.targets, [
    { upstreamId: 'local-qwen', priority: 1, weight: 1 },
    { upstreamId: 'cloud-primary', priority: 2, weight: 1 },
  ]);
  assert.deepEqual(routeMap.get('agent-local')?.targets, [
    { upstreamId: 'local-qwen', priority: 1, weight: 1 },
  ]);
  assert.deepEqual(routeMap.get('agent-cloud')?.targets, [
    { upstreamId: 'cloud-primary', priority: 1, weight: 1 },
  ]);
});

test('buildConfigFromEnv prefers CLOUD_UPSTREAM_* over LLM_* and applies CLI overrides', () => {
  const { config, warnings } = buildConfigFromEnv(
    {
      LOCAL_MODEL_PATH: './models/qwen',
      // LLM_BASE_URL points to gateway itself, but CLOUD_UPSTREAM_URL should win!
      LLM_BASE_URL: 'http://127.0.0.1:3100/v1',
      LLM_API_KEY: 'sk-llm',
      LLM_MODEL: 'llm-model',
      CLOUD_UPSTREAM_URL: 'https://api.openai.com/v1/',
      CLOUD_UPSTREAM_API_KEY: 'sk-cloud-override',
      CLOUD_UPSTREAM_MODEL: 'gpt-4o-mini',
    },
    {
      host: '0.0.0.0',
      port: 3200,
      logDir: '/tmp/custom-logs',
      cbThreshold: 5,
      cbCooldownMs: 30_000,
      maxRetries: 3,
      retryBaseMs: 500,
    },
  );

  assert.deepEqual(warnings, []);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 3200);
  assert.equal(config.logDir, '/tmp/custom-logs');
  assert.equal(config.circuitBreaker.failureThreshold, 5);
  assert.equal(config.circuitBreaker.cooldownMs, 30_000);
  assert.equal(config.retry.maxRetriesPerTarget, 3);
  assert.equal(config.retry.baseDelayMs, 500);

  const cloud = config.upstreams.find((u) => u.id === 'cloud-primary');
  assert.ok(cloud);
  assert.equal(cloud.baseUrl, 'https://api.openai.com/v1');
  assert.equal(cloud.apiKey, 'sk-cloud-override');
  assert.equal(cloud.defaultModel, 'gpt-4o-mini');
});

test('buildConfigFromEnv skips cloud-primary and records warning when LLM_BASE_URL self-loops to gateway', () => {
  const { config, warnings } = buildConfigFromEnv({
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: '3100',
    LOCAL_MODEL_PATH: './models/Qwen3-30B-A3B-4bit',
    LLM_BASE_URL: 'http://localhost:3100/v1',
    LLM_API_KEY: 'sk-dummy',
    LLM_MODEL: 'agent-auto',
  });

  assert.equal(config.upstreams.length, 1);
  assert.equal(config.upstreams[0].id, 'local-qwen');
  assert.ok(warnings.length >= 1);
  assert.match(warnings[0], /cloud-primary|死循环|self-loop/i);

  const aliases = config.routes.map((r) => r.alias);
  assert.deepEqual(aliases, ['agent-auto', 'agent-local']);
});

test('buildConfigFromEnv works cleanly with ONLY local or ONLY cloud configured', () => {
  const onlyLocal = buildConfigFromEnv({
    LOCAL_MODEL_PATH: './models/Qwen3-30B-A3B-4bit',
  });
  assert.deepEqual(onlyLocal.warnings, []);
  assert.deepEqual(
    onlyLocal.config.upstreams.map((u) => u.id),
    ['local-qwen'],
  );
  assert.deepEqual(
    onlyLocal.config.routes.map((r) => r.alias),
    ['agent-auto', 'agent-local'],
  );
  assert.equal(onlyLocal.config.defaultRoute, 'agent-auto');

  const onlyCloud = buildConfigFromEnv({
    LLM_BASE_URL: 'https://api.deepseek.com/v1',
    LLM_API_KEY: 'sk-only-cloud',
    LLM_MODEL: 'deepseek-chat',
  });
  assert.deepEqual(onlyCloud.warnings, []);
  assert.deepEqual(
    onlyCloud.config.upstreams.map((u) => u.id),
    ['cloud-primary'],
  );
  assert.deepEqual(
    onlyCloud.config.routes.map((r) => r.alias),
    ['agent-auto', 'agent-cloud'],
  );
  assert.equal(onlyCloud.config.defaultRoute, 'agent-auto');
});

test('buildConfigFromEnv supports G1-style GATEWAY_UPSTREAM_URL/MODEL/API_KEY and validates LOCAL_ENGINE_PORT 1..65535', () => {
  const { config, warnings } = buildConfigFromEnv({
    GATEWAY_UPSTREAM_URL: 'http://127.0.0.1:11434/v1/',
    GATEWAY_UPSTREAM_MODEL: 'qwen3:30b',
    GATEWAY_UPSTREAM_API_KEY: 'sk-local-token',
  });

  assert.deepEqual(warnings, []);
  assert.equal(config.upstreams.length, 1);
  assert.equal(config.upstreams[0].id, 'local-qwen');
  assert.equal(config.upstreams[0].baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(config.upstreams[0].defaultModel, 'qwen3:30b');
  assert.equal(config.upstreams[0].apiKey, 'sk-local-token');
  assert.deepEqual(
    config.routes.map((r) => r.alias),
    ['agent-auto', 'agent-local'],
  );

  // Self-loop guard still applies to GATEWAY_UPSTREAM_URL
  const loopRes = buildConfigFromEnv({
    GATEWAY_HOST: '127.0.0.1',
    GATEWAY_PORT: '3100',
    GATEWAY_UPSTREAM_URL: 'http://0.0.0.0:3100/v1',
    GATEWAY_UPSTREAM_MODEL: 'qwen3',
  });
  assert.equal(loopRes.config.upstreams.length, 0);
  assert.ok(loopRes.warnings.some((w) => /local-qwen|self-loop|死循环/i.test(w)));

  // LOCAL_ENGINE_PORT must be in 1..65535
  assert.throws(
    () =>
      buildConfigFromEnv({
        LOCAL_MODEL_PATH: './models/qwen',
        LOCAL_ENGINE_PORT: '0',
      }),
    /LOCAL_ENGINE_PORT.*1\.\.65535/,
  );
});

test('loadConfigFromFile loads valid JSON, expands ${ENV_VAR} placeholders, and applies overrides', () => {
  const raw = JSON.stringify({
    host: '127.0.0.1',
    port: 3100,
    upstreams: [
      {
        id: 'local-a',
        baseUrl: 'http://127.0.0.1:8080/v1/',
        defaultModel: '${LOCAL_MODEL_PATH}',
        timeoutMs: 90000,
      },
      {
        id: 'cloud-a',
        baseUrl: '${CLOUD_UPSTREAM_URL}',
        apiKey: '${CLOUD_UPSTREAM_API_KEY}',
        defaultModel: 'deepseek-chat',
      },
    ],
    routes: [
      {
        alias: 'agent-auto',
        targets: [
          { upstreamId: 'local-a', priority: 1, weight: 3 },
          { upstreamId: 'cloud-a', priority: 2, weight: 1 },
        ],
      },
    ],
    defaultRoute: 'agent-auto',
  });

  withTempJson(raw, (filePath) => {
    const { config, warnings } = loadConfigFromFile(
      filePath,
      {
        LOCAL_MODEL_PATH: './models/qwen3',
        CLOUD_UPSTREAM_URL: 'https://api.deepseek.com/',
        CLOUD_UPSTREAM_API_KEY: 'sk-secret-123',
      },
      { port: 3199, cbThreshold: 2 },
    );

    assert.deepEqual(warnings, []);
    assert.equal(config.port, 3199);
    assert.equal(config.circuitBreaker.failureThreshold, 2);
    assert.equal(config.upstreams[0].baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(config.upstreams[0].defaultModel, './models/qwen3');
    assert.equal(config.upstreams[1].baseUrl, 'https://api.deepseek.com');
    assert.equal(config.upstreams[1].apiKey, 'sk-secret-123');
    assert.equal(config.defaultRoute, 'agent-auto');
  });
});

test('loadConfigFromFile rejects missing env placeholder, malformed JSON, duplicate ids, invalid refs, invalid weights/priorities, bad defaultRoute, and self-loop', () => {
  // 1. Missing env var placeholder
  withTempJson(
    JSON.stringify({
      upstreams: [
        {
          id: 'cloud-a',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: '${MISSING_KEY}',
          defaultModel: 'deepseek-chat',
        },
      ],
      routes: [
        {
          alias: 'agent-auto',
          targets: [{ upstreamId: 'cloud-a', priority: 1, weight: 1 }],
        },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /MISSING_KEY/,
      );
    },
  );

  // 2. Malformed JSON
  withTempJson('{ not valid json', (filePath) => {
    assert.throws(
      () => loadConfigFromFile(filePath, {}),
      /JSON/i,
    );
  });

  // 3. Duplicate upstream.id
  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'dup', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
        { id: 'dup', baseUrl: 'http://127.0.0.1:8081/v1', defaultModel: 'm2' },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'dup', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /dup/,
      );
    },
  );

  // 4. Invalid baseUrl
  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'bad-url', baseUrl: 'ftp://not-http', defaultModel: 'm1' },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'bad-url', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /baseUrl/i,
      );
    },
  );

  // 5. Unknown upstreamId in route target
  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        {
          alias: 'agent-auto',
          targets: [{ upstreamId: 'ghost-upstream', priority: 1, weight: 1 }],
        },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /ghost-upstream/,
      );
    },
  );

  // 6. Invalid priority (< 1) and weight (< 1)
  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        {
          alias: 'agent-auto',
          targets: [{ upstreamId: 'u1', priority: 0, weight: 1 }],
        },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /priority/i,
      );
    },
  );

  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        {
          alias: 'agent-auto',
          targets: [{ upstreamId: 'u1', priority: 1, weight: 0 }],
        },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /weight/i,
      );
    },
  );

  // 7. defaultRoute does not exist in routes
  withTempJson(
    JSON.stringify({
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        {
          alias: 'agent-local',
          targets: [{ upstreamId: 'u1', priority: 1, weight: 1 }],
        },
      ],
      defaultRoute: 'agent-missing',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /agent-missing|defaultRoute/i,
      );
    },
  );

  // 8. Self-loop against gateway host:port
  withTempJson(
    JSON.stringify({
      host: '127.0.0.1',
      port: 3100,
      upstreams: [
        { id: 'loop', baseUrl: 'http://localhost:3100/v1', defaultModel: 'm1' },
      ],
      routes: [
        {
          alias: 'agent-auto',
          targets: [{ upstreamId: 'loop', priority: 1, weight: 1 }],
        },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /死循环|self-loop|loop/i,
      );
    },
  );

  // 9. Null / non-primitive numeric fields & array retry/circuitBreaker throw clean validation Error (not TypeError)
  withTempJson(
    JSON.stringify({
      port: null,
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'u1', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /config\.port/i.test(err.message),
      );
    },
  );

  withTempJson(
    JSON.stringify({
      upstreams: [
        {
          id: 'u1',
          baseUrl: 'http://127.0.0.1:8080/v1',
          defaultModel: 'm1',
          timeoutMs: null,
        },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'u1', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /timeoutMs/i.test(err.message),
      );
    },
  );

  withTempJson(
    JSON.stringify({
      retry: [],
      upstreams: [
        { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'u1', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /retry/i.test(err.message),
      );
    },
  );
});
