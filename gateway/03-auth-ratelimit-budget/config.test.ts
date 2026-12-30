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
import { DEFAULT_CLOUD_PRICING, LOCAL_FREE_PRICING } from './budget.js';

function withTempJson(
  content: string,
  fn: (filePath: string) => void,
): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-03-config-'));
  const filePath = path.join(dir, 'gateway.config.json');
  try {
    fs.writeFileSync(filePath, content, 'utf8');
    fn(filePath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('isSelfLoopUrl detects symmetric loopback/wildcard hosts and implicit default ports', () => {
  assert.equal(isSelfLoopUrl('http://127.0.0.1:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://localhost:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://[::1]:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://127.0.0.1:3100/v1', '0.0.0.0', 3100), true);
  assert.equal(isSelfLoopUrl('http://0.0.0.0:3100/v1', '127.0.0.1', 3100), true);
  assert.equal(isSelfLoopUrl('http://127.0.0.1/v1', '127.0.0.1', 80), true);
  assert.equal(isSelfLoopUrl('https://localhost/v1', '127.0.0.1', 443), true);

  assert.equal(isSelfLoopUrl('http://127.0.0.1:8080/v1', '127.0.0.1', 3100), false);
  assert.equal(isSelfLoopUrl('https://api.deepseek.com/v1', '127.0.0.1', 3100), false);
  assert.equal(isSelfLoopUrl('not-a-valid-url', '127.0.0.1', 3100), false);
});

test('buildConfigFromEnv builds hybrid local+cloud config with pricing, random gw-admin key, and 2 demo keys', () => {
  const { config, warnings } = buildConfigFromEnv({
    LOCAL_MODEL_PATH: './models/Qwen3-30B-A3B-4bit',
    LOCAL_ENGINE_HOST: '127.0.0.1',
    LOCAL_ENGINE_PORT: '8080',
    LLM_BASE_URL: 'https://api.deepseek.com///',
    LLM_API_KEY: 'sk-test-cloud',
    LLM_MODEL: 'deepseek-chat',
  });

  assert.deepEqual(warnings, []);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3100);
  assert.equal(config.defaultRoute, 'agent-auto');

  // Auto-generated admin key starts with gw-admin-
  assert.match(config.adminKey, /^gw-admin-[a-f0-9]{16,}$/);

  // Upstreams & routes
  assert.deepEqual(
    config.upstreams.map((u) => u.id),
    ['local-qwen', 'cloud-primary'],
  );
  assert.deepEqual(
    config.routes.map((r) => r.alias),
    ['agent-auto', 'agent-local', 'agent-cloud'],
  );

  // Pricing defaults
  assert.deepEqual(config.pricing['local-qwen'], LOCAL_FREE_PRICING);
  assert.deepEqual(config.pricing['cloud-primary'], DEFAULT_CLOUD_PRICING);
  assert.deepEqual(config.defaultPricing, DEFAULT_CLOUD_PRICING);

  // 2 auto-provisioned demo keys
  assert.ok(config.initialKeys);
  assert.equal(config.initialKeys.length, 2);

  const demoDev = config.initialKeys.find((k) => k.id === 'demo-dev');
  const demoLocal = config.initialKeys.find((k) => k.id === 'demo-local-only');
  assert.ok(demoDev);
  assert.deepEqual(demoDev.allowedModels, ['*']);
  assert.equal(demoDev.rpmLimit, 20);
  assert.equal(demoDev.tpmLimit, 40_000);
  assert.ok(demoDev.budgetUsd !== null && demoDev.budgetUsd > 0);

  assert.ok(demoLocal);
  assert.deepEqual(demoLocal.allowedModels, ['agent-local']);
});

test('buildConfigFromEnv uses explicit GATEWAY_ADMIN_KEY / overrides, skips self-loop cloud, and omits demo-local-only when no local upstream', () => {
  // Explicit admin key from env + self-loop cloud skipped
  const localOnly = buildConfigFromEnv(
    {
      GATEWAY_HOST: '127.0.0.1',
      GATEWAY_PORT: '3100',
      GATEWAY_ADMIN_KEY: 'gw-admin-fixed-env',
      LOCAL_MODEL_PATH: './models/qwen',
      LLM_BASE_URL: 'http://localhost:3100/v1',
      LLM_API_KEY: 'sk-loop',
    },
    { adminKey: 'gw-admin-cli-override' },
  );

  assert.equal(localOnly.config.adminKey, 'gw-admin-cli-override');
  assert.deepEqual(
    localOnly.config.upstreams.map((u) => u.id),
    ['local-qwen'],
  );
  assert.ok(localOnly.warnings.some((w) => /cloud-primary|self-loop|死循环/i.test(w)));
  assert.equal(localOnly.config.initialKeys?.length, 2);

  // Cloud-only omits demo-local-only
  const cloudOnly = buildConfigFromEnv({
    GATEWAY_ADMIN_KEY: 'gw-admin-env-only',
    LLM_BASE_URL: 'https://api.deepseek.com/v1',
    LLM_API_KEY: 'sk-cloud',
    LLM_MODEL: 'deepseek-chat',
  });

  assert.equal(cloudOnly.config.adminKey, 'gw-admin-env-only');
  assert.deepEqual(
    cloudOnly.config.upstreams.map((u) => u.id),
    ['cloud-primary'],
  );
  assert.deepEqual(
    cloudOnly.config.initialKeys?.map((k) => k.id),
    ['demo-dev'],
  );
});

test('loadConfigFromFile loads governed JSON with ${ENV_VAR} adminKey, pricing, initialKeys, upstreams, and routes', () => {
  const raw = JSON.stringify({
    host: '127.0.0.1',
    port: 3100,
    adminKey: '${CUSTOM_ADMIN_KEY}',
    upstreams: [
      {
        id: 'local-a',
        baseUrl: 'http://127.0.0.1:8080/v1/',
        defaultModel: '${LOCAL_MODEL_PATH}',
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
          { upstreamId: 'local-a', priority: 1, weight: 1 },
          { upstreamId: 'cloud-a', priority: 2, weight: 1 },
        ],
      },
      {
        alias: 'agent-local',
        targets: [{ upstreamId: 'local-a', priority: 1, weight: 1 }],
      },
    ],
    defaultRoute: 'agent-auto',
    pricing: {
      'local-a': {
        inputPerMillionUsd: 0,
        cachedInputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
      },
      'cloud-a': {
        inputPerMillionUsd: 0.5,
        cachedInputPerMillionUsd: 0.05,
        outputPerMillionUsd: 1.5,
      },
    },
    defaultPricing: {
      inputPerMillionUsd: 0.3,
      cachedInputPerMillionUsd: 0.03,
      outputPerMillionUsd: 0.6,
    },
    initialKeys: [
      {
        id: 'team-alpha',
        tenantId: 'alpha',
        name: 'Alpha Key',
        allowedModels: ['agent-auto', 'agent-local'],
        rpmLimit: 30,
        tpmLimit: 50000,
        budgetUsd: 2.5,
        rawKey: '${ALPHA_RAW_KEY}',
      },
      {
        id: 'team-unlimited',
        tenantId: 'beta',
        name: 'Beta Unlimited',
        rpmLimit: 10,
        tpmLimit: 10000,
        budgetUsd: null,
      },
    ],
  });

  withTempJson(raw, (filePath) => {
    const { config, warnings } = loadConfigFromFile(
      filePath,
      {
        CUSTOM_ADMIN_KEY: 'gw-admin-from-env',
        LOCAL_MODEL_PATH: './models/qwen3',
        CLOUD_UPSTREAM_URL: 'https://api.deepseek.com/',
        CLOUD_UPSTREAM_API_KEY: 'sk-cloud-secret',
        ALPHA_RAW_KEY: 'gw-alpha-fixed-secret',
      },
      { port: 3188 },
    );

    assert.deepEqual(warnings, []);
    assert.equal(config.port, 3188);
    assert.equal(config.adminKey, 'gw-admin-from-env');
    assert.equal(config.upstreams[0].defaultModel, './models/qwen3');
    assert.equal(config.upstreams[1].apiKey, 'sk-cloud-secret');
    assert.deepEqual(config.pricing['cloud-a'], {
      inputPerMillionUsd: 0.5,
      cachedInputPerMillionUsd: 0.05,
      outputPerMillionUsd: 1.5,
    });
    assert.deepEqual(config.defaultPricing, {
      inputPerMillionUsd: 0.3,
      cachedInputPerMillionUsd: 0.03,
      outputPerMillionUsd: 0.6,
    });
    assert.equal(config.initialKeys?.length, 2);
    assert.equal(config.initialKeys?.[0].rawKey, 'gw-alpha-fixed-secret');
    assert.equal(config.initialKeys?.[0].budgetUsd, 2.5);
    assert.equal(config.initialKeys?.[1].budgetUsd, null);
  });
});

test('loadConfigFromFile rejects nulls, bad pricing, bad initialKeys, self-loop, and missing env vars cleanly without TypeError', () => {
  const baseValid = {
    upstreams: [
      { id: 'u1', baseUrl: 'http://127.0.0.1:8080/v1', defaultModel: 'm1' },
    ],
    routes: [
      { alias: 'agent-auto', targets: [{ upstreamId: 'u1', priority: 1, weight: 1 }] },
    ],
    defaultRoute: 'agent-auto',
  };

  // 1. adminKey: null
  withTempJson(JSON.stringify({ ...baseValid, adminKey: null }), (filePath) => {
    assert.throws(
      () => loadConfigFromFile(filePath, {}),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof TypeError) &&
        /adminKey/i.test(err.message),
    );
  });

  // 2. pricing: null
  withTempJson(JSON.stringify({ ...baseValid, pricing: null }), (filePath) => {
    assert.throws(
      () => loadConfigFromFile(filePath, {}),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof TypeError) &&
        /pricing/i.test(err.message),
    );
  });

  // 3. pricing entry with negative rate or null
  withTempJson(
    JSON.stringify({
      ...baseValid,
      pricing: {
        u1: {
          inputPerMillionUsd: -1,
          cachedInputPerMillionUsd: 0,
          outputPerMillionUsd: 0,
        },
      },
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /inputPerMillionUsd|pricing/i.test(err.message),
      );
    },
  );

  // 4. initialKeys: null or invalid key entry (negative budgetUsd, null item)
  withTempJson(JSON.stringify({ ...baseValid, initialKeys: null }), (filePath) => {
    assert.throws(
      () => loadConfigFromFile(filePath, {}),
      (err: unknown) =>
        err instanceof Error &&
        !(err instanceof TypeError) &&
        /initialKeys/i.test(err.message),
    );
  });

  withTempJson(
    JSON.stringify({
      ...baseValid,
      initialKeys: [
        {
          tenantId: 't1',
          name: 'bad',
          rpmLimit: 10,
          tpmLimit: 1000,
          budgetUsd: -0.5,
        },
      ],
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /budgetUsd/i.test(err.message),
      );
    },
  );

  // 5. Empty or whitespace-only rpmLimit / tpmLimit in initialKeys throws clean validation Error
  withTempJson(
    JSON.stringify({
      ...baseValid,
      initialKeys: [
        {
          tenantId: 't1',
          name: 'empty-rpm',
          rpmLimit: '',
          tpmLimit: 1000,
          budgetUsd: 1,
        },
      ],
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /rpmLimit/i.test(err.message),
      );
    },
  );

  withTempJson(
    JSON.stringify({
      ...baseValid,
      initialKeys: [
        {
          tenantId: 't1',
          name: 'empty-tpm',
          rpmLimit: 10,
          tpmLimit: '   ',
          budgetUsd: 1,
        },
      ],
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        (err: unknown) =>
          err instanceof Error &&
          !(err instanceof TypeError) &&
          /tpmLimit/i.test(err.message),
      );
    },
  );

  // 6. Missing env placeholder in adminKey
  withTempJson(
    JSON.stringify({ ...baseValid, adminKey: '${MISSING_ADMIN_KEY}' }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /MISSING_ADMIN_KEY/,
      );
    },
  );

  // 6. Self-loop upstream rejected
  withTempJson(
    JSON.stringify({
      host: '127.0.0.1',
      port: 3100,
      upstreams: [
        { id: 'loop', baseUrl: 'http://localhost:3100/v1', defaultModel: 'm1' },
      ],
      routes: [
        { alias: 'agent-auto', targets: [{ upstreamId: 'loop', priority: 1, weight: 1 }] },
      ],
      defaultRoute: 'agent-auto',
    }),
    (filePath) => {
      assert.throws(
        () => loadConfigFromFile(filePath, {}),
        /self-loop|死循环/i,
      );
    },
  );
});
