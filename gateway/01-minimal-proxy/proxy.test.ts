import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { createMinimalProxyServer } from './proxy.js';
import { AccessLogStore } from './logger.js';
import type { GatewayMetricsSummary, GatewayRequestLog } from './types.js';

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

describe('createMinimalProxyServer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-01-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('forwards SSE chunks with zero buffering, injects include_usage, and writes access.jsonl', async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    let seenIncludeUsage = false;

    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions') {
        const reqChunks: Buffer[] = [];
        for await (const c of req) reqChunks.push(c as Buffer);
        const reqBody = JSON.parse(Buffer.concat(reqChunks).toString('utf-8')) as {
          stream_options?: { include_usage?: boolean };
        };
        seenIncludeUsage = reqBody.stream_options?.include_usage === true;

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"role":"assistant","content":"第一段"}}]}\n\n',
        );
        // Block here until the client actually receives chunk 1 (proves zero buffering)
        await secondChunkGate;
        res.write(
          'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"content":"第二段"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const logStore = new AccessLogStore({ logDir: tmpDir });
    const proxy = createMinimalProxyServer(
      {
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `${upstreamBase}/v1`,
        requestTimeoutMs: 10_000,
        maxBodyBytes: 1024 * 1024,
        logDir: tmpDir,
      },
      { logStore },
    );
    const proxyBase = await startServer(proxy);

    try {
      const client = new OpenAI({ apiKey: 'local-test', baseURL: `${proxyBase}/v1` });
      const stream = await client.chat.completions.create({
        model: 'qwen-local',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });

      const chunks: string[] = [];
      for await (const part of stream) {
        const text = part.choices[0]?.delta?.content ?? '';
        if (text) {
          chunks.push(text);
          if (chunks.length === 1) {
            releaseSecondChunk();
          }
        }
      }

      assert.equal(chunks.join(''), '第一段第二段');
      assert.equal(seenIncludeUsage, true);

      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, 'ok');
      assert.equal(logs[0].stream, true);
      assert.equal(logs[0].statusCode, 200);
      assert.equal(logs[0].promptTokens, 10);
      assert.equal(logs[0].completionTokens, 8);
      assert.equal(logs[0].totalTokens, 18);
      assert.equal(logs[0].cachedTokens, 4);
      assert.equal(logs[0].finishReason, 'stop');
      assert.notEqual(logs[0].ttftMs, null);

      const jsonlLines = fs
        .readFileSync(path.join(tmpDir, 'access.jsonl'), 'utf-8')
        .trim()
        .split('\n');
      assert.equal(jsonlLines.length, 1);
      const parsedLine = JSON.parse(jsonlLines[0]) as GatewayRequestLog;
      assert.equal(parsedLine.outcome, 'ok');
      assert.equal(parsedLine.completionTokens, 8);
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('handles /health, /v1/models, non-streaming completions, /gateway/metrics, and /gateway/logs', async () => {
    let seenStreamOptions: unknown = 'UNSET';

    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'qwen-local', object: 'model' }],
          }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        seenStreamOptions = body.stream_options;

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl-2',
            object: 'chat.completion',
            created: 1,
            model: 'qwen-local',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '非流式回复' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const proxy = createMinimalProxyServer({
      host: '127.0.0.1',
      port: 0,
      upstreamUrl: `${upstreamBase}/v1`,
      requestTimeoutMs: 10_000,
      maxBodyBytes: 1024 * 1024,
    });
    const proxyBase = await startServer(proxy);

    try {
      // GET /health
      const healthRes = await fetch(`${proxyBase}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string; upstream: string };
      assert.equal(health.status, 'ok');
      assert.equal(health.upstream, `${upstreamBase}/v1`);

      // GET /v1/models
      const modelsRes = await fetch(`${proxyBase}/v1/models`);
      assert.equal(modelsRes.status, 200);
      const models = (await modelsRes.json()) as { data: Array<{ id: string }> };
      assert.equal(models.data[0].id, 'qwen-local');

      // Non-streaming via real openai SDK (withResponse to check gateway headers)
      const client = new OpenAI({ apiKey: 'local-test', baseURL: `${proxyBase}/v1` });
      const { data: resp, response: rawRes } = await client.chat.completions
        .create({
          model: 'qwen-local',
          messages: [{ role: 'user', content: 'ping' }],
        })
        .withResponse();

      assert.equal(resp.choices[0].message.content, '非流式回复');
      assert.equal(seenStreamOptions, undefined);
      assert.ok(rawRes.headers.get('x-request-id'));
      assert.ok(rawRes.headers.get('x-gateway-total-ms') !== null);

      // GET /gateway/metrics
      const metrics = (await fetch(`${proxyBase}/gateway/metrics`).then((r) =>
        r.json(),
      )) as GatewayMetricsSummary;
      assert.equal(metrics.totalRequests, 1);
      assert.equal(metrics.okRequests, 1);
      assert.equal(metrics.streamRequests, 0);
      assert.equal(metrics.totalPromptTokens, 12);
      assert.equal(metrics.totalCompletionTokens, 5);

      // GET /gateway/logs?limit=5
      const logsPayload = (await fetch(`${proxyBase}/gateway/logs?limit=5`).then((r) =>
        r.json(),
      )) as { logs: GatewayRequestLog[] };
      assert.equal(logsPayload.logs.length, 1);
      assert.equal(logsPayload.logs[0].clientModel, 'qwen-local');
      assert.equal(logsPayload.logs[0].stream, false);
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('cascades client disconnect to abort upstream SSE generation promptly', async () => {
    let upstreamAbortedResolve!: () => void;
    const upstreamAborted = new Promise<void>((resolve) => {
      upstreamAbortedResolve = resolve;
    });

    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: {"choices":[{"delta":{"content":"start"}}]}\n\n');
        const onDisconnect = () => {
          if (!res.writableEnded) {
            upstreamAbortedResolve();
          }
        };
        req.on('close', onDisconnect);
        res.on('close', onDisconnect);
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const logStore = new AccessLogStore();
    const proxy = createMinimalProxyServer(
      {
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `${upstreamBase}/v1`,
        requestTimeoutMs: 10_000,
        maxBodyBytes: 1024 * 1024,
      },
      { logStore },
    );
    const proxyBase = await startServer(proxy);

    try {
      const ac = new AbortController();
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-local',
          stream: true,
          messages: [{ role: 'user', content: 'write a very long story' }],
        }),
        signal: ac.signal,
      });

      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);

      ac.abort();
      await Promise.race([
        upstreamAborted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('upstream was not aborted in time')), 2000),
        ),
      ]);

      // Wait briefly for proxy catch/finally to flush logStore
      await new Promise((r) => setTimeout(r, 80));
      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, 'client_aborted');
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('handles 400 bad requests, 413 oversized body, 404 unknown route, 500 upstream error, 502 unreachable upstream, and 504 timeout', async () => {
    let mode: '500' | 'hang' = '500';
    const pendingRes: http.ServerResponse[] = [];

    const mockUpstream = http.createServer((_req, res) => {
      if (mode === 'hang') {
        pendingRes.push(res);
        // Intentionally never respond so proxy hits requestTimeoutMs
        return;
      }
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream boom', type: 'server_error' } }));
    });
    const upstreamBase = await startServer(mockUpstream);
    const logStore = new AccessLogStore();
    const proxy = createMinimalProxyServer(
      {
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `${upstreamBase}/v1`,
        requestTimeoutMs: 150,
        maxBodyBytes: 128,
      },
      { logStore },
    );
    const proxyBase = await startServer(proxy);

    try {
      // 404 unknown route
      const notFoundRes = await fetch(`${proxyBase}/v1/unknown`);
      assert.equal(notFoundRes.status, 404);
      const notFoundJson = (await notFoundRes.json()) as { error: { type: string } };
      assert.equal(notFoundJson.error.type, 'invalid_request_error');

      // 400 malformed JSON
      const badJsonRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      });
      assert.equal(badJsonRes.status, 400);

      // 400 missing/empty messages
      const emptyMsgRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [] }),
      });
      assert.equal(emptyMsgRes.status, 400);

      // 413 oversized request body
      const hugeRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen',
          messages: [{ role: 'user', content: 'x'.repeat(256) }],
        }),
      });
      assert.equal(hugeRes.status, 413);

      // 500 upstream error passthrough
      const err500Res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(err500Res.status, 500);
      const err500Json = (await err500Res.json()) as { error: { message: string } };
      assert.equal(err500Json.error.message, 'upstream boom');
      assert.equal(logStore.getRecent(1)[0].outcome, 'upstream_error');

      // 504 upstream timeout
      mode = 'hang';
      const timeoutRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: 'slow' }] }),
      });
      assert.equal(timeoutRes.status, 504);
      assert.equal(logStore.getRecent(1)[0].outcome, 'timeout');

      // Release hanging upstream response before shutting down
      for (const r of pendingRes) {
        if (!r.writableEnded) r.destroy();
      }

      // 502 unreachable upstream (ECONNREFUSED)
      await stopServer(mockUpstream);
      const downRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'qwen', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(downRes.status, 502);
      assert.equal(logStore.getRecent(1)[0].outcome, 'upstream_error');
    } finally {
      await stopServer(proxy);
      if (mockUpstream.listening) {
        await stopServer(mockUpstream);
      }
    }
  });
});
