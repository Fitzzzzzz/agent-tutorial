import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  analyzePrefixAlignment,
  computePercentile,
  probeChatCompletion,
  renderChatMlApprox,
  resolveEngineModel,
} from './metrics.js';
import type { ChatMessage, ToolDefinition } from './types.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createMockServer(
  handler: (
    req: http.IncomingMessage,
    bodyText: string,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      void Promise.resolve(handler(req, bodyText, res)).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'text/plain' });
        }
        res.end(String(err));
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('computePercentile handles empty, clamping, nearest-rank, and does not mutate input', () => {
  assert.equal(computePercentile([], 50), null);
  assert.equal(computePercentile([42], 50), 42);
  assert.equal(computePercentile([42], 0), 42);
  assert.equal(computePercentile([42], 100), 42);

  const original = [50, 10, 40, 20, 30];
  const snapshot = [...original];

  assert.equal(computePercentile(original, 50), 30);
  assert.equal(computePercentile(original, 95), 50);
  assert.equal(computePercentile(original, 20), 10);
  assert.equal(computePercentile(original, -10), 10);
  assert.equal(computePercentile(original, 150), 50);
  assert.deepEqual(original, snapshot);
});

test('renderChatMlApprox places tools deterministically inside system block', () => {
  const tools: ToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from disk',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  ];

  const withSystem = renderChatMlApprox(
    [
      { role: 'system', content: 'You are a helpful coding assistant.' },
      { role: 'user', content: 'Hi' },
    ],
    tools,
  );
  assert.ok(withSystem.startsWith('<|im_start|>system\nYou are a helpful coding assistant.'));
  assert.ok(withSystem.includes('<tools>'));
  assert.ok(withSystem.includes('</tools><|im_end|>\n<|im_start|>user\nHi<|im_end|>\n'));

  const withoutSystem = renderChatMlApprox([{ role: 'user', content: 'Hi' }], tools);
  assert.ok(withoutSystem.startsWith('<|im_start|>system\n<tools>'));
  assert.ok(withoutSystem.includes('</tools><|im_end|>\n<|im_start|>user\nHi<|im_end|>\n'));
});

test('analyzePrefixAlignment distinguishes warm prefix hit vs dynamic timestamp bust', () => {
  const longSystemPrompt = 'You are a strict engineering assistant. '.repeat(40);
  const tools: ToolDefinition[] = [
    {
      type: 'function',
      function: {
        name: 'search_docs',
        description: 'Search local documentation',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    },
  ];

  const coldMessages: ChatMessage[] = [
    { role: 'system', content: longSystemPrompt },
    { role: 'user', content: 'Summarize KV cache paging in one sentence.' },
  ];
  const warmMessages: ChatMessage[] = [
    { role: 'system', content: longSystemPrompt },
    { role: 'user', content: 'Explain continuous batching in one sentence.' },
  ];
  const bustMessages: ChatMessage[] = [
    { role: 'system', content: `[2026-01-02T03:04:05Z] ${longSystemPrompt}` },
    { role: 'user', content: 'Explain continuous batching in one sentence.' },
  ];

  const identical = analyzePrefixAlignment(coldMessages, coldMessages, tools, tools);
  assert.equal(identical.firstDiffOffset, -1);
  assert.equal(identical.lcpRatio, 1);
  assert.equal(identical.diffContextA, '');
  assert.equal(identical.diffContextB, '');

  const hitReport = analyzePrefixAlignment(coldMessages, warmMessages, tools, tools);
  assert.ok(hitReport.lcpRatio > 0.7, `expected lcpRatio > 0.7, got ${hitReport.lcpRatio}`);
  assert.ok(hitReport.firstDiffOffset > 1000);
  assert.ok(hitReport.diffContextA.length > 0);
  assert.ok(hitReport.diffContextB.length > 0);
  assert.ok(!hitReport.diffContextA.includes('\n'));

  const bustReport = analyzePrefixAlignment(coldMessages, bustMessages, tools, tools);
  assert.ok(bustReport.lcpRatio < 0.1, `expected lcpRatio < 0.1, got ${bustReport.lcpRatio}`);
  assert.ok(
    bustReport.firstDiffOffset >= 0 && bustReport.firstDiffOffset < 30,
    `expected diff near start, got ${bustReport.firstDiffOffset}`,
  );
  assert.ok(bustReport.diffContextB.includes('[2026-01-02T03:04:05Z]'));

  const emptyReport = analyzePrefixAlignment([], []);
  assert.equal(emptyReport.lcpRatio, 0);
  assert.equal(emptyReport.firstDiffOffset, -1);
});

test('probeChatCompletion measures TTFT, ITL jitter, reasoning/content chars, and cached usage', async () => {
  const server = await createMockServer(async (req, bodyText, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer test-key');
    assert.equal(req.headers['x-trace-id'], 'probe-001');

    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    assert.equal(payload.stream, true);
    assert.deepEqual(payload.stream_options, { include_usage: true });

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    await sleep(20);
    // Chunk 1: reasoning_content, split across two writes to verify line buffering
    const c1 = `data: ${JSON.stringify({
      choices: [{ delta: { reasoning_content: 'Think ' } }],
    })}\n\n`;
    res.write(c1.slice(0, 18));
    res.write(c1.slice(18));

    await sleep(10);
    // Chunk 2: reasoning_content with CRLF
    res.write(
      `: keep-alive comment\r\ndata: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: 'step.' } }],
      })}\r\n\r\n`,
    );

    // 110ms pause between chunk 2 and chunk 3
    await sleep(110);
    // Chunk 3: content
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'Hello ' } }],
      })}\n\n`,
    );

    await sleep(10);
    // Chunk 4: content
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'world' } }],
      })}\n\n`,
    );

    await sleep(10);
    // Chunk 5: content
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: '!\nDone' } }],
      })}\n\n`,
    );

    // Final usage chunk
    res.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 25,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: `${server.baseUrl}/`,
      apiKey: 'test-key',
      model: 'mock-qwen',
      messages: [{ role: 'user', content: 'Say hi' }],
      extraHeaders: { 'x-trace-id': 'probe-001' },
    });

    assert.equal(metrics.ok, true);
    assert.equal(metrics.status, 200);
    assert.equal(metrics.model, 'mock-qwen');
    assert.ok(metrics.ttftMs !== null && metrics.ttftMs >= 15);
    assert.ok(metrics.decodeMs !== null && metrics.decodeMs >= 110);
    assert.equal(metrics.chunkCount, 5);
    assert.equal(metrics.itlMsList.length, 4);
    assert.ok(
      metrics.maxItlMs !== null && metrics.maxItlMs >= 85,
      `expected maxItlMs >= 85, got ${metrics.maxItlMs}`,
    );
    assert.ok(
      metrics.itlP50Ms !== null && metrics.itlP50Ms < metrics.maxItlMs,
      `expected itlP50Ms (${metrics.itlP50Ms}) < maxItlMs (${metrics.maxItlMs})`,
    );
    assert.equal(metrics.promptTokens, 1000);
    assert.equal(metrics.completionTokens, 25);
    assert.equal(metrics.cachedTokens, 800);
    assert.equal(metrics.cacheHitRatio, 0.8);
    assert.equal(metrics.reasoningChars, 'Think step.'.length);
    assert.equal(metrics.contentChars, 'Hello world!\nDone'.length);
    assert.equal(metrics.outputPreview, 'Hello world! Done');
    assert.equal(metrics.tpotEstimated, false);
    assert.ok(metrics.tpotMs !== null && metrics.tpotMs > 0);
    assert.ok(metrics.decodeTokensPerSec !== null && metrics.decodeTokensPerSec > 0);
    assert.ok(metrics.prefillTokensPerSec !== null && metrics.prefillTokensPerSec > 0);
  } finally {
    await server.close();
  }
});

test('probeChatCompletion automatically retries once without stream_options on HTTP 400', async () => {
  let attempts = 0;
  const server = await createMockServer(async (_req, bodyText, res) => {
    attempts += 1;
    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    if (payload.stream_options) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'stream_options is not supported' }));
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Alpha ' } }] })}\n\n`,
    );
    await sleep(15);
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Beta' } }] })}\n\n`,
    );
    await sleep(15);
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: ' Gamma' } }] })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-no-usage',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    assert.equal(attempts, 2);
    assert.equal(metrics.ok, true);
    assert.equal(metrics.status, 200);
    assert.equal(metrics.completionTokens, null);
    assert.equal(metrics.tpotEstimated, true);
    assert.ok(metrics.tpotMs !== null && metrics.tpotMs > 0);
    assert.equal(metrics.chunkCount, 3);
    assert.equal(metrics.outputPreview, 'Alpha Beta Gamma');
  } finally {
    await server.close();
  }
});

test('probeChatCompletion returns ok=false on HTTP 500 without throwing', async () => {
  const server = await createMockServer((_req, _bodyText, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'upstream overloaded' }));
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-fail',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    assert.equal(metrics.ok, false);
    assert.equal(metrics.status, 500);
    assert.ok(metrics.error?.includes('upstream overloaded'));
    assert.equal(metrics.ttftMs, null);
    assert.equal(metrics.chunkCount, 0);
  } finally {
    await server.close();
  }
});

test('resolveEngineModel returns explicit model or queries GET /models', async () => {
  assert.equal(
    await resolveEngineModel('http://127.0.0.1:1/v1', undefined, '  custom-model  '),
    'custom-model',
  );

  const server = await createMockServer((req, _bodyText, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer secret-token');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'Qwen/Qwen3-4B' }, { id: 'other-model' }],
      }),
    );
  });

  try {
    const discovered = await resolveEngineModel(`${server.baseUrl}/`, 'secret-token');
    assert.equal(discovered, 'Qwen/Qwen3-4B');
  } finally {
    await server.close();
  }
});

test('analyzePrefixAlignment uses maxLen denominator for strict-prefix unequal lengths', () => {
  const shortMessages: ChatMessage[] = [
    { role: 'system', content: 'Base system instructions.' },
  ];
  const longerMessages: ChatMessage[] = [
    { role: 'system', content: 'Base system instructions.' },
    { role: 'user', content: 'Extra trailing user message that extends the prompt.' },
  ];

  const report = analyzePrefixAlignment(shortMessages, longerMessages);
  assert.equal(report.lcpChars, report.renderedLenA);
  assert.equal(report.firstDiffOffset, report.renderedLenA);
  assert.ok(
    report.lcpRatio > 0 && report.lcpRatio < 1,
    `expected 0 < lcpRatio < 1 for strict prefix, got ${report.lcpRatio}`,
  );
  assert.equal(report.lcpRatio, report.lcpChars / report.renderedLenB);
});

test('probeChatCompletion leaves tpotMs and decodeTokensPerSec null when completionTokens === 1', async () => {
  const server = await createMockServer(async (_req, _bodyText, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    await sleep(10);
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Yes' } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 50, completion_tokens: 1 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-single-token',
      messages: [{ role: 'user', content: 'Answer yes' }],
    });

    assert.equal(metrics.ok, true);
    assert.equal(metrics.completionTokens, 1);
    assert.equal(metrics.tpotMs, null);
    assert.equal(metrics.decodeTokensPerSec, null);
    assert.equal(metrics.tpotEstimated, false);
  } finally {
    await server.close();
  }
});

test('probeChatCompletion flushes trailing SSE data line without newline and reads prompt_cache_hit_tokens fallback', async () => {
  const server = await createMockServer(async (_req, _bodyText, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: '', reasoning: 'Alt reasoning' } }],
      })}\n\n`,
    );
    await sleep(10);
    // Final data line terminated by EOF without trailing '\n'
    res.end(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'Final piece' } }],
        usage: {
          prompt_tokens: 200,
          completion_tokens: 10,
          prompt_cache_hit_tokens: 150,
        },
      })}`,
    );
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-eof-line',
      messages: [{ role: 'user', content: 'Test EOF flush' }],
    });

    assert.equal(metrics.ok, true);
    assert.equal(metrics.chunkCount, 2);
    assert.equal(metrics.reasoningChars, 'Alt reasoning'.length);
    assert.equal(metrics.contentChars, 'Final piece'.length);
    assert.equal(metrics.outputPreview, 'Final piece');
    assert.equal(metrics.promptTokens, 200);
    assert.equal(metrics.completionTokens, 10);
    assert.equal(metrics.cachedTokens, 150);
    assert.equal(metrics.cacheHitRatio, 0.75);
  } finally {
    await server.close();
  }
});

test('probeChatCompletion handles timeout cleanly with ok=false and status=0', async () => {
  const server = await createMockServer((_req, _bodyText, res) => {
    const timer = setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
      }
    }, 5000);
    res.once('close', () => {
      clearTimeout(timer);
    });
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-slow',
      messages: [{ role: 'user', content: 'Timeout test' }],
      timeoutMs: 40,
    });

    assert.equal(metrics.ok, false);
    assert.equal(metrics.status, 0);
    assert.ok(metrics.error && metrics.error.length > 0);
    assert.equal(metrics.ttftMs, null);
  } finally {
    await server.close();
  }
});

test('probeChatCompletion omits stream_options and does not retry on HTTP 400 when includeUsage is false', async () => {
  let attempts = 0;
  let receivedStreamOptions = false;
  const server = await createMockServer((_req, bodyText, res) => {
    attempts += 1;
    const payload = JSON.parse(bodyText) as Record<string, unknown>;
    if ('stream_options' in payload) {
      receivedStreamOptions = true;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'bad request' }));
  });

  try {
    const metrics = await probeChatCompletion({
      baseUrl: server.baseUrl,
      model: 'mock-no-retry',
      messages: [{ role: 'user', content: 'No usage flag' }],
      includeUsage: false,
    });

    assert.equal(attempts, 1);
    assert.equal(receivedStreamOptions, false);
    assert.equal(metrics.ok, false);
    assert.equal(metrics.status, 400);
  } finally {
    await server.close();
  }
});
