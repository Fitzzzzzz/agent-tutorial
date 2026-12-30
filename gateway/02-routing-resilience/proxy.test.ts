import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import {
  computeBackoffDelay,
  createResilientProxyServer,
  isRetryableStatus,
} from './proxy.js';
import type {
  GatewayMetricsSummary,
  GatewayRequestLog,
  ResilientGatewayConfig,
  RouteRule,
  UpstreamHealthSnapshot,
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

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
}

function makeNonStreamCompletion(model: string, content: string): string {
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
    usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
  });
}

function createTestConfig(
  localBase: string,
  cloudBase: string,
  overrides: Partial<ResilientGatewayConfig> = {},
): ResilientGatewayConfig {
  return {
    host: '127.0.0.1',
    port: 0,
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
        apiKey: 'sk-cloud-secret',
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
      maxRetriesPerTarget: 1,
      baseDelayMs: 250,
      maxDelayMs: 2_000,
      jitterRatio: 0.2,
    },
    circuitBreaker: {
      failureThreshold: 3,
      cooldownMs: 15_000,
    },
    requestTimeoutMs: 10_000,
    maxBodyBytes: 1024 * 1024,
    ...overrides,
  };
}

describe('proxy helpers', () => {
  it('classifies retryable vs non-retryable HTTP statuses accurately', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      assert.equal(isRetryableStatus(status), true, `expected ${status} to be retryable`);
    }
    for (const status of [200, 201, 400, 401, 403, 404, 413, 422]) {
      assert.equal(isRetryableStatus(status), false, `expected ${status} not to be retryable`);
    }
  });

  it('computes bounded exponential backoff with deterministic jitter', () => {
    const policy = {
      maxRetriesPerTarget: 3,
      baseDelayMs: 200,
      maxDelayMs: 1_000,
      jitterRatio: 0.2,
    };
    // randomFn = 0.5 -> neutral jitter (1.0x)
    assert.equal(computeBackoffDelay(0, policy, () => 0.5), 200);
    assert.equal(computeBackoffDelay(1, policy, () => 0.5), 400);
    assert.equal(computeBackoffDelay(2, policy, () => 0.5), 800);
    assert.equal(computeBackoffDelay(3, policy, () => 0.5), 1_000);
    // randomFn = 0 -> -20% jitter
    assert.equal(computeBackoffDelay(0, policy, () => 0), 160);
    // randomFn = 1 -> +20% jitter, still capped by maxDelayMs
    assert.equal(computeBackoffDelay(0, policy, () => 1), 240);
    assert.equal(computeBackoffDelay(3, policy, () => 1), 1_000);
  });
});

describe('createResilientProxyServer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-02-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. normal routing (agent-auto) hits priority-1 local-qwen with expected gateway headers', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    let seenLocalModel = '';
    let seenLocalAuth: string | undefined;

    const localServer = http.createServer(async (req, res) => {
      localCalls += 1;
      seenLocalAuth = req.headers.authorization;
      const body = await readJsonBody(req);
      seenLocalModel = String(body.model ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('qwen-local', '来自本地模型'));
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', '来自云端模型'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, logStore } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, { logDir: tmpDir }),
    );
    const proxyBase = await startServer(server);

    try {
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer client-pass-token',
        },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(res.headers.get('x-gateway-fallback'), 'false');
      assert.equal(res.headers.get('x-gateway-attempts'), '1');
      assert.equal(res.headers.get('x-gateway-route'), 'agent-auto');
      assert.ok(res.headers.get('x-request-id'));

      const payload = (await res.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(payload.choices[0].message.content, '来自本地模型');
      assert.equal(localCalls, 1);
      assert.equal(cloudCalls, 0);
      assert.equal(seenLocalModel, 'qwen-local');
      // local-qwen has no configured apiKey -> passes through client Authorization
      assert.equal(seenLocalAuth, 'Bearer client-pass-token');

      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, 'ok');
      assert.equal(logs[0].upstreamId, 'local-qwen');
      assert.equal(logs[0].fallbackUsed, false);
      assert.equal(logs[0].attempts, 1);
      assert.equal(logs[0].routeAlias, 'agent-auto');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('2. retries same upstream with positive backoff delay on transient 503', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    const sleepCalls: number[] = [];

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      if (localCalls === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'busy loading', type: 'server_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('qwen-local', '重试后成功'));
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', 'cloud'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase),
      {
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
        },
        randomFn: () => 0.5,
      },
    );
    const proxyBase = await startServer(server);

    try {
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'retry me' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(res.headers.get('x-gateway-fallback'), 'false');
      assert.equal(res.headers.get('x-gateway-attempts'), '2');
      assert.equal(localCalls, 2);
      assert.equal(cloudCalls, 0);
      assert.equal(sleepCalls.length, 1);
      assert.ok(sleepCalls[0] > 0, `expected positive backoff delay, got ${sleepCalls[0]}`);

      const localSnap = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(localSnap.state, 'closed');
      assert.equal(localSnap.totalSuccesses, 1);
      assert.equal(localSnap.totalFailures, 0);
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('3. automatically falls back to cloud-primary after exhausting local-qwen retries', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    let seenCloudAuth: string | undefined;
    let seenCloudModel = '';
    const sleepCalls: number[] = [];
    const fallbackEvents: Array<{
      requestId: string;
      fromUpstream: string;
      toUpstream?: string;
      reason: string;
    }> = [];

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'overloaded', type: 'server_error' } }));
    });

    const cloudServer = http.createServer(async (req, res) => {
      cloudCalls += 1;
      seenCloudAuth = req.headers.authorization;
      const body = await readJsonBody(req);
      seenCloudModel = String(body.model ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', '云端兜底成功'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers, logStore } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase),
      {
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
        },
        onFallback: (info) => {
          fallbackEvents.push(info);
        },
      },
    );
    const proxyBase = await startServer(server);

    try {
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer client-token',
        },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'fallback please' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gateway-upstream'), 'cloud-primary');
      assert.equal(res.headers.get('x-gateway-fallback'), 'true');
      assert.equal(res.headers.get('x-gateway-attempts'), '3');
      assert.equal(res.headers.get('x-gateway-route'), 'agent-auto');

      const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
      assert.equal(body.choices[0].message.content, '云端兜底成功');
      assert.equal(localCalls, 2);
      assert.equal(cloudCalls, 1);
      assert.equal(seenCloudModel, 'cloud-model');
      // cloud-primary has configured apiKey -> overrides client Authorization
      assert.equal(seenCloudAuth, 'Bearer sk-cloud-secret');
      assert.equal(sleepCalls.length, 1);
      assert.equal(fallbackEvents.length, 1);
      assert.equal(fallbackEvents[0].fromUpstream, 'local-qwen');
      assert.equal(fallbackEvents[0].toUpstream, 'cloud-primary');

      const localSnap = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(localSnap.totalFailures, 1);

      const summary = logStore.getSummary();
      assert.equal(summary.fallbackRequests, 1);
      assert.equal(summary.byUpstream['cloud-primary']?.fallbacksToHere, 1);
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('4. passes through non-retryable 400 client error without retrying, falling back, or counting breaker failure', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    const sleepCalls: number[] = [];

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'bad temperature', type: 'invalid_request_error', code: null },
        }),
      );
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', 'should not be called'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase),
      {
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );
    const proxyBase = await startServer(server);

    try {
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'bad param' }],
        }),
      });

      assert.equal(res.status, 400);
      assert.equal(res.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(res.headers.get('x-gateway-fallback'), 'false');
      assert.equal(res.headers.get('x-gateway-attempts'), '1');

      const errJson = (await res.json()) as { error: { type: string; message: string } };
      assert.equal(errJson.error.type, 'invalid_request_error');
      assert.equal(errJson.error.message, 'bad temperature');

      assert.equal(localCalls, 1);
      assert.equal(cloudCalls, 0);
      assert.equal(sleepCalls.length, 0);

      const localSnap = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(localSnap.totalFailures, 0);
      assert.equal(localSnap.state, 'closed');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('5. enforces pre-first-byte safety boundary: mid-stream drop does NOT splice or fallback, and records breaker failure', async () => {
    let cloudCalls = 0;
    let releaseDrop!: () => void;
    const dropGate = new Promise<void>((resolve) => {
      releaseDrop = resolve;
    });

    const localServer = http.createServer(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'data: {"id":"cmpl-sse","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"role":"assistant","content":"第一段"}}]}\n\n',
      );
      await dropGate;
      res.destroy();
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'data: {"id":"cmpl-cloud","object":"chat.completion.chunk","created":1,"model":"cloud-model","choices":[{"index":0,"delta":{"content":"云端拼接"}}]}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers, logStore } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase),
      {
        sleepFn: async () => {},
      },
    );
    const proxyBase = await startServer(server);

    try {
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          stream: true,
          messages: [{ role: 'user', content: 'stream drop' }],
        }),
      });

      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(res.headers.get('x-gateway-fallback'), 'false');

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let received = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
        if (received.includes('第一段')) {
          releaseDrop();
        }
      }
      received += decoder.decode();

      assert.ok(received.includes('第一段'), `expected chunk 1 in output, got: ${received}`);
      assert.ok(!received.includes('云端拼接'), 'must never splice chunks from fallback upstream');
      assert.equal(cloudCalls, 0);

      // Give server a brief tick to finish recording log & breaker state
      await new Promise((r) => setTimeout(r, 30));

      const localSnap = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(localSnap.totalFailures, 1);

      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].upstreamId, 'local-qwen');
      assert.equal(logs[0].fallbackUsed, false);
      assert.equal(logs[0].outcome, 'upstream_error');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('6. executes full circuit breaker lifecycle: closed -> open -> half_open -> closed', async () => {
    let localMode: '503' | 'ok' = '503';
    let localCalls = 0;
    let cloudCalls = 0;
    let now = 1_700_000_000_000;

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      if (localMode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'down', type: 'server_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('qwen-local', '本地恢复成功'));
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', '云端承接'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, {
        circuitBreaker: { failureThreshold: 2, cooldownMs: 15_000 },
        retry: { maxRetriesPerTarget: 1, baseDelayMs: 100, maxDelayMs: 500, jitterRatio: 0 },
      }),
      {
        nowFn: () => now,
        sleepFn: async () => {},
      },
    );
    const proxyBase = await startServer(server);

    try {
      // Trip local-qwen with 2 failing requests (failureThreshold = 2)
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${proxyBase}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'agent-auto',
            messages: [{ role: 'user', content: `trip-${i}` }],
          }),
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-gateway-upstream'), 'cloud-primary');
        assert.equal(res.headers.get('x-gateway-fallback'), 'true');
      }

      // Confirm local-qwen is now OPEN
      const openUpstreams = (await fetch(`${proxyBase}/gateway/upstreams`).then((r) =>
        r.json(),
      )) as { upstreams: UpstreamHealthSnapshot[] };
      const openLocal = openUpstreams.upstreams.find((u) => u.id === 'local-qwen')!;
      assert.equal(openLocal.state, 'open');

      // Next request during cooldown skips local-qwen completely (0 calls) and hits cloud-primary immediately
      localCalls = 0;
      cloudCalls = 0;
      const skippedRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'fast-skip' }],
        }),
      });
      assert.equal(skippedRes.status, 200);
      assert.equal(localCalls, 0);
      assert.equal(cloudCalls, 1);
      assert.equal(skippedRes.headers.get('x-gateway-upstream'), 'cloud-primary');
      assert.equal(skippedRes.headers.get('x-gateway-fallback'), 'true');
      assert.equal(skippedRes.headers.get('x-gateway-attempts'), '1');

      // Advance clock past cooldownMs and recover local-qwen
      now += 15_001;
      localMode = 'ok';

      const halfOpenUpstreams = (await fetch(`${proxyBase}/gateway/upstreams`).then((r) =>
        r.json(),
      )) as { upstreams: UpstreamHealthSnapshot[] };
      assert.equal(
        halfOpenUpstreams.upstreams.find((u) => u.id === 'local-qwen')!.state,
        'half_open',
      );

      // Probe request hits local-qwen and closes circuit
      localCalls = 0;
      cloudCalls = 0;
      const probeRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'probe' }],
        }),
      });
      assert.equal(probeRes.status, 200);
      assert.equal(localCalls, 1);
      assert.equal(cloudCalls, 0);
      assert.equal(probeRes.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(probeRes.headers.get('x-gateway-fallback'), 'false');
      assert.equal(probeRes.headers.get('x-gateway-attempts'), '1');

      const closedUpstreams = (await fetch(`${proxyBase}/gateway/upstreams`).then((r) =>
        r.json(),
      )) as { upstreams: UpstreamHealthSnapshot[] };
      assert.equal(
        closedUpstreams.upstreams.find((u) => u.id === 'local-qwen')!.state,
        'closed',
      );
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('7. fast-fails with 503 + Retry-After and records circuit_open when all circuits are open', async () => {
    let localCalls = 0;
    let cloudCalls = 0;
    const now = 1_700_000_000_000;

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'local down', type: 'server_error' } }));
    });

    const cloudServer = http.createServer((_req, res) => {
      cloudCalls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'cloud down', type: 'server_error' } }));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, {
        circuitBreaker: { failureThreshold: 1, cooldownMs: 12_000 },
        retry: { maxRetriesPerTarget: 0, baseDelayMs: 50, maxDelayMs: 200, jitterRatio: 0 },
      }),
      {
        nowFn: () => now,
        sleepFn: async () => {},
      },
    );
    const proxyBase = await startServer(server);

    try {
      // Request 1 trips both local-qwen and cloud-primary
      const firstRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'trip all' }],
        }),
      });
      assert.equal(firstRes.status, 503);

      // Request 2 hits all-open fast-fail without contacting either upstream
      localCalls = 0;
      cloudCalls = 0;
      const fastFailRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'fast fail' }],
        }),
      });

      assert.equal(fastFailRes.status, 503);
      assert.equal(localCalls, 0);
      assert.equal(cloudCalls, 0);
      const retryAfter = Number(fastFailRes.headers.get('retry-after'));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `expected Retry-After >= 1, got ${retryAfter}`);

      const errBody = (await fastFailRes.json()) as {
        error: { message: string; type: string; code: string | null };
      };
      assert.ok(errBody.error.message.length > 0);
      assert.equal(errBody.error.code, 'circuit_open');

      const metrics = (await fetch(`${proxyBase}/gateway/metrics`).then((r) =>
        r.json(),
      )) as GatewayMetricsSummary;
      assert.equal(metrics.circuitOpenRequests, 1);

      const logsPayload = (await fetch(`${proxyBase}/gateway/logs?limit=5`).then((r) =>
        r.json(),
      )) as { logs: GatewayRequestLog[] };
      assert.equal(logsPayload.logs[0].outcome, 'circuit_open');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('8. works with real openai SDK SSE streaming and serves all observability endpoints', async () => {
    let seenIncludeUsage = false;
    let seenModel = '';

    const localServer = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        seenModel = String(body.model ?? '');
        const streamOpts = body.stream_options as { include_usage?: boolean } | undefined;
        seenIncludeUsage = streamOpts?.include_usage === true;

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          'data: {"id":"cmpl-sdk","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"role":"assistant","content":"你好，"}}]}\n\n',
        );
        res.write(
          'data: {"id":"cmpl-sdk","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"content":"容错网关！"},"finish_reason":"stop"}],"usage":{"prompt_tokens":14,"completion_tokens":7,"total_tokens":21,"prompt_tokens_details":{"cached_tokens":5}}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    const cloudServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', 'unused'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, { logDir: tmpDir }),
    );
    const proxyBase = await startServer(server);

    try {
      // Real OpenAI SDK streaming request with logical alias 'agent-auto'
      const client = new OpenAI({ apiKey: 'test', baseURL: `${proxyBase}/v1` });
      const { data: stream, response: rawRes } = await client.chat.completions
        .create({
          model: 'agent-auto',
          messages: [{ role: 'user', content: 'hi sdk' }],
          stream: true,
        })
        .withResponse();

      assert.equal(rawRes.headers.get('x-gateway-upstream'), 'local-qwen');
      assert.equal(rawRes.headers.get('x-gateway-route'), 'agent-auto');
      assert.equal(rawRes.headers.get('x-gateway-fallback'), 'false');
      assert.equal(rawRes.headers.get('x-gateway-attempts'), '1');

      const parts: string[] = [];
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta?.content ?? '';
        if (text) parts.push(text);
      }
      assert.equal(parts.join(''), '你好，容错网关！');
      assert.equal(seenModel, 'qwen-local');
      assert.equal(seenIncludeUsage, true);

      // GET /health
      const healthRes = await fetch(`${proxyBase}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string };
      assert.equal(health.status, 'ok');

      // GET /v1/models (returns logical aliases)
      const modelsRes = await fetch(`${proxyBase}/v1/models`);
      assert.equal(modelsRes.status, 200);
      const models = (await modelsRes.json()) as {
        object: string;
        data: Array<{ id: string; object: string }>;
      };
      assert.equal(models.object, 'list');
      assert.deepEqual(
        models.data.map((m) => m.id),
        ['agent-auto', 'agent-local', 'agent-cloud'],
      );

      // GET /gateway/upstreams
      const upstreamsRes = await fetch(`${proxyBase}/gateway/upstreams`);
      assert.equal(upstreamsRes.status, 200);
      const upstreamsBody = (await upstreamsRes.json()) as {
        upstreams: UpstreamHealthSnapshot[];
      };
      assert.equal(upstreamsBody.upstreams.length, 2);
      assert.equal(upstreamsBody.upstreams[0].id, 'local-qwen');
      assert.equal(upstreamsBody.upstreams[0].state, 'closed');

      // GET /gateway/routes
      const routesRes = await fetch(`${proxyBase}/gateway/routes`);
      assert.equal(routesRes.status, 200);
      const routesBody = (await routesRes.json()) as {
        defaultRoute: string;
        routes: RouteRule[];
      };
      assert.equal(routesBody.defaultRoute, 'agent-auto');
      assert.equal(routesBody.routes.length, 3);

      // GET /gateway/metrics
      const metricsRes = await fetch(`${proxyBase}/gateway/metrics`);
      assert.equal(metricsRes.status, 200);
      const metrics = (await metricsRes.json()) as GatewayMetricsSummary;
      assert.equal(metrics.totalRequests, 1);
      assert.equal(metrics.okRequests, 1);
      assert.equal(metrics.streamRequests, 1);
      assert.equal(metrics.totalPromptTokens, 14);
      assert.equal(metrics.totalCompletionTokens, 7);
      assert.equal(metrics.totalCachedTokens, 5);

      // GET /gateway/logs
      const logsRes = await fetch(`${proxyBase}/gateway/logs?limit=5`);
      assert.equal(logsRes.status, 200);
      const logsBody = (await logsRes.json()) as { logs: GatewayRequestLog[] };
      assert.equal(logsBody.logs.length, 1);
      assert.equal(logsBody.logs[0].clientModel, 'agent-auto');
      assert.equal(logsBody.logs[0].upstreamModel, 'qwen-local');
      assert.equal(logsBody.logs[0].stream, true);
      assert.equal(logsBody.logs[0].cachedTokens, 5);
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('releases half_open probe lock cleanly on 400 error and does not retry probe on 503', async () => {
    let localMode: '503' | '400' | 'ok' = '503';
    let localCalls = 0;
    let now = 1_700_000_000_000;

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      if (localMode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'down', type: 'server_error' } }));
        return;
      }
      if (localMode === '400') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad input', type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('qwen-local', 'recovered'));
    });

    const cloudServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', 'cloud ok'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, {
        circuitBreaker: { failureThreshold: 1, cooldownMs: 10_000 },
        retry: { maxRetriesPerTarget: 2, baseDelayMs: 100, maxDelayMs: 500, jitterRatio: 0 },
      }),
      {
        nowFn: () => now,
        sleepFn: async () => {},
      },
    );
    const proxyBase = await startServer(server);

    try {
      // Trip local-qwen
      const r1 = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agent-auto', messages: [{ role: 'user', content: '1' }] }),
      });
      assert.equal(r1.status, 200);
      assert.equal(breakers.peekState('local-qwen'), 'open');

      // Advance into half_open: probe hits 503 -> must NOT retry same target (only 1 call), immediately re-opens & falls back
      now += 10_001;
      localCalls = 0;
      const r2 = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agent-auto', messages: [{ role: 'user', content: '2' }] }),
      });
      assert.equal(r2.status, 200);
      assert.equal(localCalls, 1, 'half_open probe must not retry same target on 503');
      assert.equal(r2.headers.get('x-gateway-upstream'), 'cloud-primary');
      assert.equal(breakers.peekState('local-qwen'), 'open');

      // Advance into half_open again: probe hits 400 -> releases probe lock without tripping open
      now += 10_001;
      localMode = '400';
      const r3 = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agent-auto', messages: [{ role: 'user', content: '3' }] }),
      });
      assert.equal(r3.status, 400);
      const snapAfter400 = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(snapAfter400.state, 'half_open');
      assert.equal(snapAfter400.halfOpenInFlight, false);

      // Subsequent healthy probe succeeds and closes circuit
      localMode = 'ok';
      const r4 = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agent-auto', messages: [{ role: 'user', content: '4' }] }),
      });
      assert.equal(r4.status, 200);
      assert.equal(breakers.peekState('local-qwen'), 'closed');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('aborts backoff sleep promptly when client disconnects and does not retry or record breaker failure', async () => {
    let localCalls = 0;
    let firstAttemptHit!: () => void;
    const hitGate = new Promise<void>((resolve) => {
      firstAttemptHit = resolve;
    });

    const localServer = http.createServer((_req, res) => {
      localCalls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'busy', type: 'server_error' } }));
      if (localCalls === 1) firstAttemptHit();
    });

    const cloudServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', 'unused'));
    });

    const localBase = await startServer(localServer);
    const cloudBase = await startServer(cloudServer);
    const { server, breakers, logStore } = createResilientProxyServer(
      createTestConfig(localBase, cloudBase, {
        // Deliberately long backoff delay so test proves abort cancels sleep immediately
        retry: { maxRetriesPerTarget: 2, baseDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 },
      }),
    );
    const proxyBase = await startServer(server);

    try {
      const ac = new AbortController();
      const start = Date.now();
      const reqPromise = fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'agent-auto', messages: [{ role: 'user', content: 'abort sleep' }] }),
        signal: ac.signal,
      }).catch(() => {});

      await hitGate;
      // Wait briefly so proxy enters defaultSleep(5000, signal)
      await new Promise((r) => setTimeout(r, 25));
      ac.abort();
      await reqPromise;

      // Wait briefly for proxy log flush; total elapsed must be far below 5000ms
      await new Promise((r) => setTimeout(r, 60));
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 1_000, `expected prompt abort of backoff sleep, took ${elapsed}ms`);
      assert.equal(localCalls, 1);

      const localSnap = breakers.getSnapshots().find((s) => s.id === 'local-qwen')!;
      assert.equal(localSnap.totalFailures, 0);

      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, 'client_aborted');
    } finally {
      await stopServer(server);
      await stopServer(localServer);
      await stopServer(cloudServer);
    }
  });

  it('propagates intra-group fallbackUsed=true when peer 0 fails and same-priority peer 1 succeeds OR fails', async () => {
    let peer1Mode: 'ok' | '503' = 'ok';
    let peer0Calls = 0;
    let peer1Calls = 0;

    const peer0Server = http.createServer((_req, res) => {
      peer0Calls += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'peer0 down', type: 'server_error' } }));
    });

    const peer1Server = http.createServer((_req, res) => {
      peer1Calls += 1;
      if (peer1Mode === '503') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'peer1 down', type: 'server_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(makeNonStreamCompletion('cloud-model', '同优先级 peer1 兜底成功'));
    });

    const peer0Base = await startServer(peer0Server);
    const peer1Base = await startServer(peer1Server);
    const { server, logStore } = createResilientProxyServer(
      createTestConfig(peer0Base, peer1Base, {
        routes: [
          {
            alias: 'same-priority-pool',
            targets: [
              // Both priority 1 so candidate.isFallback === false; weight 3 vs 1 ensures peer0 is picked first on req 1 & req 2
              { upstreamId: 'local-qwen', priority: 1, weight: 3 },
              { upstreamId: 'cloud-primary', priority: 1, weight: 1 },
            ],
          },
        ],
        defaultRoute: 'same-priority-pool',
        retry: { maxRetriesPerTarget: 0, baseDelayMs: 50, maxDelayMs: 200, jitterRatio: 0 },
        circuitBreaker: { failureThreshold: 5, cooldownMs: 15_000 },
      }),
      { sleepFn: async () => {} },
    );
    const proxyBase = await startServer(server);

    try {
      // Case A: peer 0 fails (503) -> intra-group fallback to peer 1 succeeds (200)
      const okRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'same-priority-pool',
          messages: [{ role: 'user', content: 'intra-group ok' }],
        }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('x-gateway-upstream'), 'cloud-primary');
      assert.equal(okRes.headers.get('x-gateway-fallback'), 'true');
      assert.equal(okRes.headers.get('x-gateway-attempts'), '2');
      assert.equal(peer0Calls, 1);
      assert.equal(peer1Calls, 1);
      assert.equal(logStore.getRecent(1)[0].fallbackUsed, true);

      // Case B: peer 0 fails (503) -> intra-group fallback to peer 1 ALSO fails (503)
      peer1Mode = '503';
      const failRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'same-priority-pool',
          messages: [{ role: 'user', content: 'intra-group both fail' }],
        }),
      });
      assert.equal(failRes.status, 503);
      assert.equal(failRes.headers.get('x-gateway-upstream'), 'cloud-primary');
      assert.equal(failRes.headers.get('x-gateway-fallback'), 'true');
      assert.equal(failRes.headers.get('x-gateway-attempts'), '2');
      assert.equal(peer0Calls, 2);
      assert.equal(peer1Calls, 2);
      const latestLog = logStore.getRecent(1)[0];
      assert.equal(latestLog.outcome, 'upstream_error');
      assert.equal(latestLog.fallbackUsed, true);
    } finally {
      await stopServer(server);
      await stopServer(peer0Server);
      await stopServer(peer1Server);
    }
  });
});
