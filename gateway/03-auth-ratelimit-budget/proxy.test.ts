import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import {
  BudgetLedger,
  DEFAULT_CLOUD_PRICING,
  LOCAL_FREE_PRICING,
} from './budget.js';
import { createGovernedProxyServer } from './proxy.js';
import type {
  BudgetSnapshot,
  GatewayMetricsSummary,
  GatewayRequestLog,
  GovernedGatewayConfig,
  VirtualKeyPublicView,
} from './types.js';

function startServer(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function readJsonBody(
  req: http.IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
}

function makeCompletionJson(
  model: string,
  content: string,
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens: number };
  } = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
): string {
  return JSON.stringify({
    id: `cmpl-${model}`,
    object: 'chat.completion',
    created: 1,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens:
        usage.total_tokens ?? usage.prompt_tokens + usage.completion_tokens,
      ...(usage.prompt_tokens_details
        ? { prompt_tokens_details: usage.prompt_tokens_details }
        : {}),
    },
  });
}

const ADMIN_KEY = 'admin-secret-test-key';

function createBaseConfig(
  localBase: string,
  cloudBase: string,
  overrides: Partial<GovernedGatewayConfig> = {},
): GovernedGatewayConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    adminKey: ADMIN_KEY,
    upstreams: [
      {
        id: 'local-qwen',
        baseUrl: `${localBase}/v1`,
        defaultModel: 'qwen-local',
        timeoutMs: 5_000,
      },
      {
        id: 'cloud-primary',
        baseUrl: `${cloudBase}/v1`,
        apiKey: 'sk-cloud-upstream-secret',
        defaultModel: 'cloud-model',
        timeoutMs: 5_000,
      },
    ],
    routes: [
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
    ],
    defaultRoute: 'agent-auto',
    retry: {
      maxRetriesPerTarget: 0,
      baseDelayMs: 10,
      maxDelayMs: 50,
      jitterRatio: 0,
    },
    circuitBreaker: {
      failureThreshold: 3,
      cooldownMs: 15_000,
    },
    pricing: {
      'local-qwen': LOCAL_FREE_PRICING,
      'cloud-primary': DEFAULT_CLOUD_PRICING,
    },
    defaultPricing: DEFAULT_CLOUD_PRICING,
    requestTimeoutMs: 10_000,
    maxBodyBytes: 1024 * 1024,
    initialKeys: [
      {
        id: 'key_full',
        tenantId: 'tenant-full',
        name: 'Full Access',
        allowedModels: ['*'],
        rpmLimit: 60,
        tpmLimit: 100_000,
        budgetUsd: 10,
      },
      {
        id: 'key_local_only',
        tenantId: 'tenant-local',
        name: 'Local Only',
        allowedModels: ['agent-local'],
        rpmLimit: 60,
        tpmLimit: 100_000,
        budgetUsd: 0,
      },
    ],
    ...overrides,
  };
}

describe('createGovernedProxyServer', () => {
  const serversToClose: http.Server[] = [];
  const tempDirs: string[] = [];

  let localHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let cloudHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let localBase = '';
  let cloudBase = '';

  beforeEach(async () => {
    localHandler = async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeCompletionJson('qwen-local', 'hello from local'));
    };
    cloudHandler = async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeCompletionJson('cloud-model', 'hello from cloud'));
    };

    const localServer = http.createServer((req, res) => localHandler(req, res));
    const cloudServer = http.createServer((req, res) => cloudHandler(req, res));
    serversToClose.push(localServer, cloudServer);

    localBase = await startServer(localServer);
    cloudBase = await startServer(cloudServer);
  });

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const srv = serversToClose.pop()!;
      await stopServer(srv).catch(() => {});
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw03-proxy-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('1. enforces Bearer virtual key auth (401) and NEVER leaks gw-... virtual key to upstreams', async () => {
    const localAuthHeaders: Array<string | undefined> = [];
    const cloudAuthHeaders: Array<string | undefined> = [];

    localHandler = async (req, res) => {
      await readJsonBody(req);
      localAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeCompletionJson('qwen-local', 'local ok'));
    };
    cloudHandler = async (req, res) => {
      await readJsonBody(req);
      cloudAuthHeaders.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeCompletionJson('cloud-model', 'cloud ok'));
    };

    const gw = createGovernedProxyServer(createBaseConfig(localBase, cloudBase), {
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const fullKey = gw.initialIssuedKeys.find((k) => k.key.id === 'key_full')!.rawKey;
    assert.ok(fullKey.startsWith('gw-'));

    // Missing Authorization header -> 401
    const missingRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'agent-local',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(missingRes.status, 401);
    const missingBody = (await missingRes.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(missingBody.error.type, 'authentication_error');
    assert.equal(missingBody.error.code, 'invalid_api_key');

    // Wrong Bearer key -> 401
    const wrongRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer gw-deadbeef-00000000000000000000000000000000',
      },
      body: JSON.stringify({
        model: 'agent-local',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(wrongRes.status, 401);
    const wrongBody = (await wrongRes.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(wrongBody.error.type, 'authentication_error');
    assert.equal(wrongBody.error.code, 'invalid_api_key');

    // Valid virtual key to local upstream (no upstream apiKey) -> upstream MUST NOT receive Authorization
    const localOk = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fullKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        messages: [{ role: 'user', content: 'hi local' }],
      }),
    });
    assert.equal(localOk.status, 200);
    assert.deepEqual(localAuthHeaders, [undefined]);

    // Valid virtual key to cloud upstream -> upstream receives ONLY cloud apiKey, NEVER gw-...
    const cloudOk = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${fullKey}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        messages: [{ role: 'user', content: 'hi cloud' }],
      }),
    });
    assert.equal(cloudOk.status, 200);
    assert.deepEqual(cloudAuthHeaders, ['Bearer sk-cloud-upstream-secret']);
    assert.equal(cloudAuthHeaders[0]?.includes(fullKey), false);

    const summary = gw.logStore.getSummary();
    assert.equal(summary.unauthorizedRequests, 2);
    assert.equal(summary.okRequests, 2);
  });

  it('2. enforces Model ACL (403) and filters GET /v1/models per virtual key', async () => {
    const gw = createGovernedProxyServer(createBaseConfig(localBase, cloudBase), {
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);

    const localOnlyKey = gw.initialIssuedKeys.find(
      (k) => k.key.id === 'key_local_only',
    )!.rawKey;
    const fullKey = gw.initialIssuedKeys.find((k) => k.key.id === 'key_full')!.rawKey;

    // Restricted key sees only agent-local in /v1/models
    const restrictedModelsRes = await fetch(`${gwUrl}/v1/models`, {
      headers: { authorization: `Bearer ${localOnlyKey}` },
    });
    assert.equal(restrictedModelsRes.status, 200);
    const restrictedModels = (await restrictedModelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    assert.deepEqual(
      restrictedModels.data.map((m) => m.id),
      ['agent-local'],
    );

    // Full key sees all logical models
    const fullModelsRes = await fetch(`${gwUrl}/v1/models`, {
      headers: { authorization: `Bearer ${fullKey}` },
    });
    assert.equal(fullModelsRes.status, 200);
    const fullModels = (await fullModelsRes.json()) as {
      data: Array<{ id: string }>;
    };
    assert.deepEqual(
      fullModels.data.map((m) => m.id),
      ['agent-auto', 'agent-local', 'agent-cloud'],
    );

    // Allowed model succeeds with costUsd === 0
    const okRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${localOnlyKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        messages: [{ role: 'user', content: 'hello local' }],
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(
      gw.budgetLedger.getTenantSnapshot('tenant-local', 0).spentUsd,
      0,
    );

    // Disallowed model returns 403 model_not_allowed
    const deniedRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${localOnlyKey}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        messages: [{ role: 'user', content: 'sneak into cloud' }],
      }),
    });
    assert.equal(deniedRes.status, 403);
    const deniedBody = (await deniedRes.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(deniedBody.error.code, 'model_not_allowed');
    assert.equal(gw.logStore.getSummary().forbiddenRequests, 1);
  });

  it('3. enforces dual RPM + TPM rate limits (429) with headers and post-flight token reconcile', async () => {
    let nowMs = 1_700_000_000_000;
    localHandler = async (req, res) => {
      await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        makeCompletionJson('qwen-local', 'short', {
          prompt_tokens: 10,
          completion_tokens: 10,
          total_tokens: 20,
        }),
      );
    };

    const config = createBaseConfig(localBase, cloudBase, {
      initialKeys: [
        {
          id: 'key_rpm',
          tenantId: 'tenant-rpm',
          name: 'Tight RPM',
          allowedModels: ['*'],
          rpmLimit: 2,
          tpmLimit: 100_000,
          budgetUsd: null,
        },
        {
          id: 'key_tpm',
          tenantId: 'tenant-tpm',
          name: 'Tight TPM',
          allowedModels: ['*'],
          rpmLimit: 20,
          tpmLimit: 800,
          budgetUsd: null,
        },
      ],
    });

    const gw = createGovernedProxyServer(config, {
      nowFn: () => nowMs,
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);

    const rpmKey = gw.initialIssuedKeys.find((k) => k.key.id === 'key_rpm')!.rawKey;
    const tpmKey = gw.initialIssuedKeys.find((k) => k.key.id === 'key_tpm')!.rawKey;

    // --- 3a. RPM limit ---
    const r1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'req 1' }],
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('x-ratelimit-limit-requests'), '2');
    assert.equal(r1.headers.get('x-ratelimit-remaining-requests'), '1');

    const r2 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'req 2' }],
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('x-ratelimit-remaining-requests'), '0');

    const r3 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'req 3' }],
      }),
    });
    assert.equal(r3.status, 429);
    assert.equal(r3.headers.get('x-ratelimit-limit-requests'), '2');
    assert.equal(r3.headers.get('x-ratelimit-remaining-requests'), '0');
    assert.equal(r3.headers.get('x-ratelimit-limit-tokens'), '100000');
    assert.ok(r3.headers.get('x-ratelimit-remaining-tokens') !== null);
    assert.equal(r3.headers.get('x-ratelimit-reason'), 'rpm_exceeded');
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);
    const r3Body = (await r3.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(r3Body.error.code, 'rate_limit_exceeded');

    // Refill 1 RPM token after 30s
    nowMs += 30_000;
    const r4 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'req 4 after refill' }],
      }),
    });
    assert.equal(r4.status, 200);

    // --- 3b. TPM limit & post-flight reconcile ---
    const oversizedRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 200,
        messages: [{ role: 'user', content: 'a'.repeat(4_000) }],
      }),
    });
    assert.equal(oversizedRes.status, 429);
    assert.equal(oversizedRes.headers.get('x-ratelimit-reason'), 'tpm_exceeded');
    assert.equal(oversizedRes.headers.get('x-ratelimit-remaining-requests'), '20');
    assert.ok(Number(oversizedRes.headers.get('retry-after')) >= 1);

    // Request 1 estimates ~610 tokens (max_tokens=600) out of 800 TPM, but actual usage is 20 tokens.
    const t1 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 600,
        messages: [{ role: 'user', content: 'tiny prompt 1' }],
      }),
    });
    assert.equal(t1.status, 200);

    // Without post-flight reconcile, only ~190 TPM tokens would remain and a second max_tokens=600 request would fail.
    // With reconcile refunding the over-estimate, ~780 TPM tokens remain -> Request 2 succeeds immediately!
    const t2 = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tpmKey}`,
      },
      body: JSON.stringify({
        model: 'agent-local',
        max_tokens: 600,
        messages: [{ role: 'user', content: 'tiny prompt 2' }],
      }),
    });
    assert.equal(t2.status, 200);
  });

  it('4. prevents concurrent budget overspend (429 insufficient_quota) and rolls back RPM/TPM reservation', async () => {
    let releaseSlowUpstream!: () => void;
    let firstArrivedResolve!: () => void;
    const firstArrived = new Promise<void>((resolve) => {
      firstArrivedResolve = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseSlowUpstream = resolve;
    });
    let cloudCalls = 0;

    cloudHandler = async (req, res) => {
      cloudCalls += 1;
      await readJsonBody(req);
      firstArrivedResolve();
      await gate;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        makeCompletionJson('cloud-model', 'done', {
          prompt_tokens: 100,
          completion_tokens: 100,
          total_tokens: 200,
        }),
      );
    };

    const config = createBaseConfig(localBase, cloudBase, {
      initialKeys: [
        {
          id: 'key_budget',
          tenantId: 'tenant-tight-budget',
          name: 'Tight Budget',
          allowedModels: ['*'],
          rpmLimit: 5,
          tpmLimit: 10_000,
          budgetUsd: 0.0005,
        },
      ],
    });

    const gw = createGovernedProxyServer(config, {
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const budgetKey = gw.initialIssuedKeys[0].rawKey;

    // Each request with max_tokens=700 estimates ~(100*0.28 + 700*0.42)/1e6 ≈ $0.0003
    const payload = JSON.stringify({
      model: 'agent-cloud',
      max_tokens: 700,
      messages: [{ role: 'user', content: 'x'.repeat(200) }],
    });

    // Launch request 1 and wait until it is in-flight at the slow cloud upstream
    const req1Promise = fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${budgetKey}`,
      },
      body: payload,
    });
    await firstArrived;

    // While request 1 is in-flight holding ~$0.0003 reservation, request 2 must be immediately rejected
    const req2Res = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${budgetKey}`,
      },
      body: payload,
    });
    assert.equal(req2Res.status, 429);
    const req2Body = (await req2Res.json()) as {
      error: { type: string; code: string };
    };
    assert.equal(req2Body.error.type, 'insufficient_quota');
    assert.equal(req2Body.error.code, 'budget_exceeded');

    // Only 1 request reached upstream, and request 2 rolled back its RPM/TPM reservation cleanly
    assert.equal(cloudCalls, 1);
    const rlAfterReject = gw.rateLimiter.peek('key_budget', {
      rpmLimit: 5,
      tpmLimit: 10_000,
    });
    assert.equal(rlAfterReject.rpmRemaining, 4);

    // Let request 1 finish
    releaseSlowUpstream();
    const req1Res = await req1Promise;
    assert.equal(req1Res.status, 200);

    const snap = gw.budgetLedger.getTenantSnapshot('tenant-tight-budget', 0.0005);
    assert.equal(snap.reservedUsd, 0);
    assert.ok(snap.spentUsd > 0 && snap.spentUsd <= 0.0005);
    assert.equal(gw.logStore.getSummary().budgetExceededRequests, 1);
  });

  it('5. bills $0 for local vs exact cloud pricing (with cached_tokens discount) on fallback and persists ledger.jsonl', async () => {
    const tmpDir = makeTempDir();
    let localShouldFail = false;

    localHandler = async (req, res) => {
      await readJsonBody(req);
      if (localShouldFail) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'local overloaded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        makeCompletionJson('qwen-local', 'local free', {
          prompt_tokens: 500,
          completion_tokens: 200,
          total_tokens: 700,
        }),
      );
    };

    cloudHandler = async (req, res) => {
      await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        makeCompletionJson('cloud-model', 'cloud fallback answer', {
          prompt_tokens: 1_000_000,
          completion_tokens: 500_000,
          total_tokens: 1_500_000,
          prompt_tokens_details: { cached_tokens: 400_000 },
        }),
      );
    };

    const config = createBaseConfig(localBase, cloudBase, {
      logDir: tmpDir,
      initialKeys: [
        {
          id: 'key_billing',
          tenantId: 'tenant-billing',
          name: 'Billing Tenant',
          allowedModels: ['*'],
          rpmLimit: 60,
          tpmLimit: 100_000,
          budgetUsd: 5,
        },
      ],
    });

    const gw = createGovernedProxyServer(config, { sleepFn: async () => {} });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const key = gw.initialIssuedKeys[0].rawKey;

    // 1. Local hit -> $0
    const localRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: 'agent-auto',
        messages: [{ role: 'user', content: 'run local' }],
      }),
    });
    assert.equal(localRes.status, 200);
    assert.equal(localRes.headers.get('x-gateway-upstream'), 'local-qwen');
    assert.equal(localRes.headers.get('x-gateway-cost-usd'), '0');
    assert.equal(
      gw.budgetLedger.getTenantSnapshot('tenant-billing', 5).spentUsd,
      0,
    );

    // 2. Local fails -> fallback to cloud-primary -> exact cloud pricing with cached discount
    // (600_000 * 0.28 + 400_000 * 0.028 + 500_000 * 0.42) / 1_000_000 = 0.168 + 0.0112 + 0.21 = 0.3892
    localShouldFail = true;
    const fallbackRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: 'agent-auto',
        messages: [{ role: 'user', content: 'trigger fallback' }],
      }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get('x-gateway-upstream'), 'cloud-primary');
    assert.equal(fallbackRes.headers.get('x-gateway-fallback'), 'true');
    assert.equal(fallbackRes.headers.get('x-gateway-cost-usd'), '0.3892');

    const snap = gw.budgetLedger.getTenantSnapshot('tenant-billing', 5);
    assert.equal(snap.spentUsd, 0.3892);
    assert.equal(snap.totalCachedTokens, 400_000);

    // 3. Restart fresh BudgetLedger from tmpDir -> exact spentUsd restored from ledger.jsonl
    const ledgerPath = path.join(tmpDir, 'ledger.jsonl');
    assert.equal(fs.existsSync(ledgerPath), true);
    const restored = new BudgetLedger({ logDir: tmpDir });
    const restoredSnap = restored.getTenantSnapshot('tenant-billing', 5);
    assert.equal(restoredSnap.spentUsd, 0.3892);
    assert.equal(restoredSnap.totalRequests, 2);
    assert.equal(restoredSnap.totalCachedTokens, 400_000);
  });

  it('6. supports Admin Hot Key Management (/admin/keys, revoke, /admin/usage) and guards /admin/* & /gateway/*', async () => {
    cloudHandler = async (req, res) => {
      await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        makeCompletionJson('cloud-model', 'hot key ok', {
          prompt_tokens: 1_000,
          completion_tokens: 500,
          total_tokens: 1_500,
        }),
      );
    };

    const gw = createGovernedProxyServer(createBaseConfig(localBase, cloudBase), {
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);

    // Rejects missing / wrong admin key on /admin/* and /gateway/*
    for (const protectedPath of [
      '/admin/keys',
      '/admin/usage',
      '/gateway/metrics',
      '/gateway/upstreams',
      '/gateway/routes',
      '/gateway/logs',
    ]) {
      const noAuth = await fetch(`${gwUrl}${protectedPath}`);
      assert.equal(noAuth.status, 401, `expected 401 for missing admin key on ${protectedPath}`);
      const badAuth = await fetch(`${gwUrl}${protectedPath}`, {
        headers: { authorization: 'Bearer wrong-admin-key' },
      });
      assert.equal(badAuth.status, 401, `expected 401 for wrong admin key on ${protectedPath}`);
    }

    // Create a hot virtual key via POST /admin/keys (using x-admin-key header)
    const createRes = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-key': ADMIN_KEY,
      },
      body: JSON.stringify({
        tenantId: 'tenant-hot',
        name: 'Hot Created Key',
        allowedModels: ['agent-cloud'],
        rpmLimit: 30,
        tpmLimit: 50_000,
        budgetUsd: 2.5,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      key: VirtualKeyPublicView;
      apiKey: string;
    };
    assert.ok(created.apiKey.startsWith('gw-'));
    assert.equal(created.key.tenantId, 'tenant-hot');
    assert.equal((created.key as Record<string, unknown>).keyHash, undefined);

    // Newly created key works immediately for chat
    const chatOk = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.apiKey}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        messages: [{ role: 'user', content: 'hello hot key' }],
      }),
    });
    assert.equal(chatOk.status, 200);

    // GET /admin/keys lists keys and hides plaintext/keyHash
    const listRes = await fetch(`${gwUrl}/admin/keys`, {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.equal(listText.includes(created.apiKey), false);
    assert.equal(listText.includes('keyHash'), false);
    const listData = JSON.parse(listText) as { keys: VirtualKeyPublicView[] };
    assert.ok(listData.keys.some((k) => k.id === created.key.id));

    // POST /admin/keys/:id/revoke revokes it immediately
    const revokeRes = await fetch(
      `${gwUrl}/admin/keys/${encodeURIComponent(created.key.id)}/revoke`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
      },
    );
    assert.equal(revokeRes.status, 200);
    const revokeData = (await revokeRes.json()) as { key: VirtualKeyPublicView };
    assert.equal(revokeData.key.enabled, false);
    assert.ok(revokeData.key.revokedAt);

    // Next chat call with revoked key immediately fails with 401
    const chatAfterRevoke = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${created.apiKey}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        messages: [{ role: 'user', content: 'should fail now' }],
      }),
    });
    assert.equal(chatAfterRevoke.status, 401);

    // GET /admin/usage reports accurate spend and tokens for tenant-hot
    const usageRes = await fetch(`${gwUrl}/admin/usage`, {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(usageRes.status, 200);
    const usageData = (await usageRes.json()) as { tenants: BudgetSnapshot[] };
    const hotTenant = usageData.tenants.find((t) => t.tenantId === 'tenant-hot');
    assert.ok(hotTenant);
    assert.equal(hotTenant.budgetUsd, 2.5);
    assert.equal(hotTenant.totalPromptTokens, 1_000);
    assert.equal(hotTenant.totalCompletionTokens, 500);
    // (1000 * 0.28 + 500 * 0.42) / 1_000_000 = 0.00049
    assert.equal(hotTenant.spentUsd, 0.00049);
  });

  it('7. works end-to-end with real openai SDK streaming SSE, headers, ledger.jsonl, and /gateway/metrics', async () => {
    const tmpDir = makeTempDir();

    localHandler = async (req, res) => {
      const body = await readJsonBody(req);
      assert.equal(body.stream, true);
      assert.deepEqual(body.stream_options, { include_usage: true });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-sse-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'qwen-local',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-sse-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'qwen-local',
          choices: [{ index: 0, delta: { content: 'world!' }, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-sse-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'qwen-local',
          choices: [],
          usage: { prompt_tokens: 25, completion_tokens: 15, total_tokens: 40 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const config = createBaseConfig(localBase, cloudBase, { logDir: tmpDir });
    const gw = createGovernedProxyServer(config, { sleepFn: async () => {} });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const fullKey = gw.initialIssuedKeys.find((k) => k.key.id === 'key_full')!.rawKey;

    const client = new OpenAI({
      apiKey: fullKey,
      baseURL: `${gwUrl}/v1`,
      maxRetries: 0,
    });

    const { data: stream, response } = await client.chat.completions
      .create({
        model: 'agent-auto',
        stream: true,
        messages: [{ role: 'user', content: 'Say hello' }],
      })
      .withResponse();

    assert.equal(response.headers.get('x-gateway-tenant'), 'tenant-full');
    assert.equal(response.headers.get('x-gateway-upstream'), 'local-qwen');
    assert.equal(response.headers.get('x-gateway-cost-usd'), null);
    assert.ok(response.headers.get('x-ratelimit-limit-requests'));
    assert.ok(response.headers.get('x-ratelimit-remaining-requests'));
    assert.ok(response.headers.get('x-ratelimit-limit-tokens'));
    assert.ok(response.headers.get('x-ratelimit-remaining-tokens'));

    let text = '';
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta?.content ?? '';
    }
    assert.equal(text, 'Hello world!');

    // Verify ledger.jsonl recorded exact tokens
    const ledgerLines = fs
      .readFileSync(path.join(tmpDir, 'ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(ledgerLines.length, 1);
    assert.equal(ledgerLines[0].tenantId, 'tenant-full');
    assert.equal(ledgerLines[0].promptTokens, 25);
    assert.equal(ledgerLines[0].completionTokens, 15);
    assert.equal(ledgerLines[0].costUsd, 0);

    // Verify /gateway/metrics
    const metricsRes = await fetch(`${gwUrl}/gateway/metrics`, {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(metricsRes.status, 200);
    const metrics = (await metricsRes.json()) as GatewayMetricsSummary;
    assert.equal(metrics.totalRequests, 1);
    assert.equal(metrics.okRequests, 1);
    assert.equal(metrics.streamRequests, 1);
    assert.equal(metrics.totalPromptTokens, 25);
    assert.equal(metrics.totalCompletionTokens, 15);
    assert.equal(metrics.byTenant['tenant-full']?.successes, 1);
  });

  it('8. releases budget reservation and refunds estimated tokens on upstream failure and client disconnect', async () => {
    let stallArrivedResolve!: () => void;
    const stallArrived = new Promise<void>((resolve) => {
      stallArrivedResolve = resolve;
    });
    let mode: 'fail' | 'stall' = 'fail';

    cloudHandler = async (req, res) => {
      await readJsonBody(req);
      if (mode === 'fail') {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream crashed' } }));
        return;
      }
      stallArrivedResolve();
      // Hold open until client aborts
      req.on('close', () => {
        if (!res.writableEnded) res.end();
      });
    };

    const config = createBaseConfig(localBase, cloudBase, {
      initialKeys: [
        {
          id: 'key_cleanup',
          tenantId: 'tenant-cleanup',
          name: 'Cleanup Test',
          allowedModels: ['*'],
          rpmLimit: 10,
          tpmLimit: 5_000,
          budgetUsd: 1.0,
        },
      ],
    });

    const gw = createGovernedProxyServer(config, {
      nowFn: () => 1_700_000_000_000,
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const key = gw.initialIssuedKeys[0].rawKey;

    // 8a. Upstream 502 failure -> releases BudgetReservation and refunds estimatedTokens (reconcile(res, 0))
    const failRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        max_tokens: 1_000,
        messages: [{ role: 'user', content: 'trigger upstream error' }],
      }),
    });
    assert.equal(failRes.status, 502);

    const budgetAfterFail = gw.budgetLedger.getTenantSnapshot('tenant-cleanup', 1.0);
    assert.equal(budgetAfterFail.reservedUsd, 0);
    assert.equal(budgetAfterFail.spentUsd, 0);
    const rlAfterFail = gw.rateLimiter.peek('key_cleanup', {
      rpmLimit: 10,
      tpmLimit: 5_000,
    });
    assert.equal(rlAfterFail.tpmRemaining, 5_000);

    // 8b. Client disconnect mid-flight -> releases BudgetReservation and refunds estimatedTokens
    mode = 'stall';
    const abortCtrl = new AbortController();
    const stalledReq = fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        max_tokens: 1_000,
        messages: [{ role: 'user', content: 'client will abort' }],
      }),
      signal: abortCtrl.signal,
    }).catch(() => null);

    await stallArrived;
    abortCtrl.abort();
    await stalledReq;

    // Wait for server-side abort handler to complete
    for (let i = 0; i < 40; i += 1) {
      const summary = gw.logStore.getSummary();
      if (summary.abortedRequests >= 1) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const budgetAfterAbort = gw.budgetLedger.getTenantSnapshot('tenant-cleanup', 1.0);
    assert.equal(budgetAfterAbort.reservedUsd, 0);
    assert.equal(budgetAfterAbort.spentUsd, 0);
    const rlAfterAbort = gw.rateLimiter.peek('key_cleanup', {
      rpmLimit: 10,
      tpmLimit: 5_000,
    });
    assert.equal(rlAfterAbort.tpmRemaining, 5_000);
    assert.equal(gw.logStore.getSummary().abortedRequests, 1);

    const recentLogs: GatewayRequestLog[] = gw.logStore.getRecent(5);
    assert.equal(recentLogs[0].outcome, 'client_aborted');
    assert.equal(recentLogs[0].costUsd, 0);
  });

  it('9. enforces include_usage: true on streams and prevents TPM/billing bypass when upstream omits usage', async () => {
    const tmpDir = makeTempDir();
    let capturedCloudBody: Record<string, unknown> | null = null;

    cloudHandler = async (req, res) => {
      capturedCloudBody = await readJsonBody(req);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-no-usage',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'cloud-model',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'no usage chunk here' },
              finish_reason: 'stop',
            },
          ],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const config = createBaseConfig(localBase, cloudBase, {
      logDir: tmpDir,
      initialKeys: [
        {
          id: 'key_anti_bypass',
          tenantId: 'tenant-anti-bypass',
          name: 'Anti Bypass Key',
          allowedModels: ['*'],
          rpmLimit: 20,
          tpmLimit: 2_000,
          budgetUsd: 1.0,
        },
      ],
    });

    const gw = createGovernedProxyServer(config, {
      nowFn: () => 1_700_000_000_000,
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);
    const key = gw.initialIssuedKeys[0].rawKey;

    const sseRes = await fetch(`${gwUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: 'agent-cloud',
        stream: true,
        max_tokens: 400,
        stream_options: { include_usage: false, extra_field: 'keep-me' },
        messages: [{ role: 'user', content: 'attempt to disable usage reporting' }],
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get('x-gateway-cost-usd'), null);
    await sseRes.text();

    // Gateway MUST overwrite include_usage: false -> true while preserving other fields
    assert.ok(capturedCloudBody);
    assert.deepEqual((capturedCloudBody as Record<string, unknown>).stream_options, {
      include_usage: true,
      extra_field: 'keep-me',
    });

    // TPM must NOT be refunded to 0 (must stay deducted by estimatedTokens >= 400)
    const rlAfter = gw.rateLimiter.peek('key_anti_bypass', {
      rpmLimit: 20,
      tpmLimit: 2_000,
    });
    assert.ok(
      rlAfter.tpmRemaining <= 1_600,
      `expected tpmRemaining <= 1600, got ${rlAfter.tpmRemaining}`,
    );

    // Paid upstream omitting usage must still charge conservative estimatedCostUsd (non-zero)
    const budgetAfter = gw.budgetLedger.getTenantSnapshot('tenant-anti-bypass', 1.0);
    assert.equal(budgetAfter.reservedUsd, 0);
    assert.ok(
      budgetAfter.spentUsd > 0,
      `expected positive conservative costUsd, got ${budgetAfter.spentUsd}`,
    );

    const ledgerLines = fs
      .readFileSync(path.join(tmpDir, 'ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(ledgerLines.length, 1);
    assert.equal(ledgerLines[0].costUsd, budgetAfter.spentUsd);
  });

  it('10. returns 400 / 409 / 404 accurately on Admin API error matrix', async () => {
    const gw = createGovernedProxyServer(createBaseConfig(localBase, cloudBase), {
      sleepFn: async () => {},
    });
    serversToClose.push(gw.server);
    const gwUrl = await startServer(gw.server);

    const adminHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${ADMIN_KEY}`,
    };

    // 400: missing tenantId
    const missingTenant = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Bad Key',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: 1,
      }),
    });
    assert.equal(missingTenant.status, 400);

    // 400: negative rpmLimit
    const negRpm = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        tenantId: 't-bad',
        name: 'Neg RPM',
        rpmLimit: -5,
        tpmLimit: 1000,
        budgetUsd: 1,
      }),
    });
    assert.equal(negRpm.status, 400);

    // 400: negative budgetUsd
    const negBudget = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        tenantId: 't-bad',
        name: 'Neg Budget',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: -0.5,
      }),
    });
    assert.equal(negBudget.status, 400);

    // 400: invalid expiresAt
    const badExpiry = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        tenantId: 't-bad',
        name: 'Bad Expiry',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: 1,
        expiresAt: 'not-a-valid-date',
      }),
    });
    assert.equal(badExpiry.status, 400);

    // Create valid deterministic key first
    const validKey = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'key_dup_test',
        rawKey: 'gw-11112222-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        tenantId: 't-dup',
        name: 'Dup Test',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: 1,
      }),
    });
    assert.equal(validKey.status, 201);

    // 409: duplicate id
    const dupId = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'key_dup_test',
        tenantId: 't-dup',
        name: 'Dup ID',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: 1,
      }),
    });
    assert.equal(dupId.status, 409);

    // 409: duplicate rawKey
    const dupRaw = await fetch(`${gwUrl}/admin/keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'key_dup_test_2',
        rawKey: 'gw-11112222-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        tenantId: 't-dup',
        name: 'Dup RawKey',
        rpmLimit: 10,
        tpmLimit: 1000,
        budgetUsd: 1,
      }),
    });
    assert.equal(dupRaw.status, 409);

    // 404: revoke nonexistent key
    const revokeMissing = await fetch(`${gwUrl}/admin/keys/nonexistent/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(revokeMissing.status, 404);
    const revokeMissingBody = (await revokeMissing.json()) as {
      error: { code: string };
    };
    assert.equal(revokeMissingBody.error.code, 'key_not_found');
  });
});
