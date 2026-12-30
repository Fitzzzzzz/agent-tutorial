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
import {
  ContiguousKvAllocator,
  DEFAULT_KV_BLOCK_SIZE,
  DEFAULT_KV_TOTAL_BLOCKS,
  DEFAULT_KV_WORKLOAD,
  PagedKvAllocator,
  runKvCacheComparison,
} from './kv-cache-sim.js';
import {
  DEFAULT_BATCH_WORKLOAD,
  DEFAULT_PD_WORKLOAD,
  DEFAULT_PHYSICS_CONFIG,
  runAllSimulations,
  runBatchingComparison,
  runPdComparison,
  simulateContinuousBatching,
  simulateDisaggregatedPd,
  simulateStaticBatching,
} from './scheduler-sim.js';
import {
  buildTokenPaddedText,
  runBenchmarkSuites,
} from './bench-suites.js';
import {
  renderBenchmarkConsole,
  renderMarkdownReport,
  renderSimulationConsole,
} from './renderer.js';
import { formatHelpText, parseCliArgs } from './index.js';
import type { ChatMessage, KvRequestSpec, ToolDefinition } from './types.js';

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

test('runKvCacheComparison shows contiguous OOM and high waste vs paged CoW prefix sharing', () => {
  const report = runKvCacheComparison();

  assert.equal(report.blockSize, DEFAULT_KV_BLOCK_SIZE);
  assert.equal(report.totalBlocks, DEFAULT_KV_TOTAL_BLOCKS);
  assert.equal(report.workload.length, DEFAULT_KV_WORKLOAD.length);

  assert.equal(report.contiguous.strategy, 'contiguous');
  assert.ok(
    report.contiguous.oomRejected > 0,
    `expected contiguous oomRejected > 0, got ${report.contiguous.oomRejected}`,
  );
  assert.ok(report.contiguous.admittedRequests < report.workload.length);
  assert.ok(
    report.contiguous.wasteRatioPct > 30,
    `expected contiguous wasteRatioPct > 30, got ${report.contiguous.wasteRatioPct}`,
  );
  assert.equal(report.contiguous.blockMap.length, DEFAULT_KV_TOTAL_BLOCKS);

  assert.equal(report.pagedCow.strategy, 'paged_cow');
  assert.equal(report.pagedCow.oomRejected, 0);
  assert.equal(report.pagedCow.admittedRequests, report.workload.length);
  assert.ok(
    report.pagedCow.sharedBlocksSaved > 0,
    `expected sharedBlocksSaved > 0, got ${report.pagedCow.sharedBlocksSaved}`,
  );
  assert.ok(
    report.pagedCow.physicalBlocksUsed < report.pagedCow.logicalBlocksUsed,
    `expected physical (${report.pagedCow.physicalBlocksUsed}) < logical (${report.pagedCow.logicalBlocksUsed})`,
  );
  assert.ok(
    report.pagedCow.wasteRatioPct < report.contiguous.wasteRatioPct,
    `expected paged waste (${report.pagedCow.wasteRatioPct}) < contiguous waste (${report.contiguous.wasteRatioPct})`,
  );
  assert.ok(
    report.physicalBlockReductionPct > 0,
    `expected physicalBlockReductionPct > 0, got ${report.physicalBlockReductionPct}`,
  );
  assert.equal(report.pagedCow.blockMap.length, DEFAULT_KV_TOTAL_BLOCKS);
  assert.ok(report.pagedCow.blockMap.some((cell) => cell.kind === 'shared'));
  assert.ok(report.pagedCow.blockMap.some((cell) => cell.kind === 'private'));
  assert.ok(report.pagedCow.blockMap.some((cell) => cell.kind === 'free'));
});

test('PagedKvAllocator performs CoW split on shared partial tail block and releases with zero leak', () => {
  const totalBlocks = 16;
  const blockSize = 16;
  const allocator = new PagedKvAllocator(totalBlocks, blockSize);

  const reqA: KvRequestSpec = {
    id: 'req-a',
    label: 'Branch A',
    prefixGroup: 'shared-sys',
    prefixTokens: 20, // 1 full block (16) + 1 partial tail block (4)
    uniquePromptTokens: 0,
    decodeTokens: 0,
    maxModelLen: 64,
  };
  const reqB: KvRequestSpec = {
    id: 'req-b',
    label: 'Branch B',
    prefixGroup: 'shared-sys',
    prefixTokens: 20,
    uniquePromptTokens: 0,
    decodeTokens: 0,
    maxModelLen: 64,
  };

  assert.equal(allocator.admitPrefixAndPrompt(reqA), true);
  assert.equal(allocator.admitPrefixAndPrompt(reqB), true);

  const tableABefore = allocator.getBlockTable(reqA.id);
  const tableBBefore = allocator.getBlockTable(reqB.id);
  assert.deepEqual(tableABefore, tableBBefore);
  assert.equal(tableABefore.length, 2);
  assert.equal(allocator.getFreeBlockCount(), totalBlocks - 2);

  assert.equal(allocator.appendTokens(reqA.id, 5), true);

  const summaryMid = allocator.getSummary(2);
  assert.equal(summaryMid.cowCopies, 1);

  const tableAAfter = allocator.getBlockTable(reqA.id);
  const tableBAfter = allocator.getBlockTable(reqB.id);
  assert.equal(tableAAfter[0], tableBAfter[0]);
  assert.notEqual(tableAAfter[1], tableBAfter[1]);

  const block0Cell = summaryMid.blockMap.find((c) => c.blockId === tableAAfter[0]);
  assert.ok(block0Cell);
  assert.equal(block0Cell.refCount, 2);
  assert.equal(block0Cell.kind, 'shared');

  allocator.release(reqA.id);
  assert.equal(allocator.getFreeBlockCount(), totalBlocks - 2);

  allocator.release(reqB.id);
  assert.equal(allocator.getFreeBlockCount(), totalBlocks);
});

test('PagedKvAllocator rolls back atomically on OOM without leaking blocks', () => {
  const allocator = new PagedKvAllocator(2, 16);
  const bigReq: KvRequestSpec = {
    id: 'too-big',
    label: 'OOM Request',
    prefixGroup: 'oom-sys',
    prefixTokens: 32, // 2 blocks
    uniquePromptTokens: 32, // +2 blocks -> needs 4 total
    decodeTokens: 0,
    maxModelLen: 128,
  };

  assert.equal(allocator.admitPrefixAndPrompt(bigReq), false);
  assert.equal(allocator.getFreeBlockCount(), 2);
  assert.deepEqual(allocator.getBlockTable(bigReq.id), []);
  const summary = allocator.getSummary(1);
  assert.equal(summary.oomRejected, 1);
  assert.equal(summary.physicalBlocksUsed, 0);
});

test('ContiguousKvAllocator releases spans back to free pool for reuse', () => {
  const allocator = new ContiguousKvAllocator(4, 16);
  const req1: KvRequestSpec = {
    id: 'c-1',
    label: 'First',
    prefixTokens: 16,
    uniquePromptTokens: 8,
    decodeTokens: 4,
    maxModelLen: 32, // 2 blocks
  };
  const req2: KvRequestSpec = {
    id: 'c-2',
    label: 'Second',
    prefixTokens: 16,
    uniquePromptTokens: 8,
    decodeTokens: 4,
    maxModelLen: 48, // 3 blocks
  };

  assert.equal(allocator.allocate(req1), true);
  assert.equal(allocator.allocate(req2), false);
  allocator.release(req1.id);
  assert.equal(allocator.allocate(req2), true);
});

test('runBatchingComparison demonstrates continuous batching eliminates static tail bubbles', () => {
  const report = runBatchingComparison();

  assert.equal(report.workload.length, DEFAULT_BATCH_WORKLOAD.length);
  assert.equal(report.config.maxBatchSize, DEFAULT_PHYSICS_CONFIG.maxBatchSize);

  const { staticBatch, continuousBatch } = report;
  assert.equal(staticBatch.strategy, 'static');
  assert.equal(continuousBatch.strategy, 'continuous');

  assert.ok(
    continuousBatch.makespanMs < staticBatch.makespanMs,
    `expected continuous makespan (${continuousBatch.makespanMs}) < static (${staticBatch.makespanMs})`,
  );
  assert.ok(
    continuousBatch.activeSlotRatio > staticBatch.activeSlotRatio,
    `expected continuous activeSlotRatio (${continuousBatch.activeSlotRatio}) > static (${staticBatch.activeSlotRatio})`,
  );
  assert.ok(
    continuousBatch.totalThroughputTokPerSec > staticBatch.totalThroughputTokPerSec,
    `expected continuous throughput (${continuousBatch.totalThroughputTokPerSec}) > static (${staticBatch.totalThroughputTokPerSec})`,
  );
  assert.ok(
    staticBatch.bubbleSlotSteps > continuousBatch.bubbleSlotSteps,
    `expected static bubbles (${staticBatch.bubbleSlotSteps}) > continuous (${continuousBatch.bubbleSlotSteps})`,
  );
  assert.ok(report.throughputGainPct > 0);
  assert.ok(report.makespanReductionPct > 0);

  for (const mode of [staticBatch, continuousBatch]) {
    assert.equal(mode.traces.length, DEFAULT_BATCH_WORKLOAD.length);
    assert.equal(mode.timeline.length, DEFAULT_PHYSICS_CONFIG.maxBatchSize);
    for (const req of DEFAULT_BATCH_WORKLOAD) {
      const trace = mode.traces.find((t) => t.id === req.id);
      assert.ok(trace, `missing trace for ${req.id} in ${mode.strategy}`);
      assert.equal(trace.outputTokens, req.outputTokens);
      assert.equal(trace.itlMsList.length, Math.max(0, req.outputTokens - 1));
      assert.ok(trace.startMs >= trace.arrivalMs);
      assert.ok(trace.firstTokenMs >= trace.startMs);
      assert.ok(trace.finishMs >= trace.firstTokenMs);
    }
  }
});

test('batching simulators handle single-token output requests cleanly', () => {
  const workload = [
    { id: 'one-1', label: 'Single token', arrivalMs: 0, promptTokens: 128, outputTokens: 1 },
    { id: 'one-2', label: 'Two tokens', arrivalMs: 10, promptTokens: 128, outputTokens: 2 },
  ];

  const staticRes = simulateStaticBatching(workload);
  const contRes = simulateContinuousBatching(workload);

  for (const res of [staticRes, contRes]) {
    assert.equal(res.totalOutputTokens, 3);
    const t1 = res.traces.find((t) => t.id === 'one-1');
    const t2 = res.traces.find((t) => t.id === 'one-2');
    assert.ok(t1 && t2);
    assert.equal(t1.itlMsList.length, 0);
    assert.equal(t1.maxItlMs, null);
    assert.equal(t1.finishMs, t1.firstTokenMs);
    assert.equal(t2.itlMsList.length, 1);
  }
});

test('runPdComparison shows disaggregated PD eliminates heavy prefill decode ITL stalls', () => {
  const report = runPdComparison();

  assert.equal(report.workload.length, DEFAULT_PD_WORKLOAD.length);
  const { colocated, disaggregated } = report;

  assert.equal(colocated.strategy, 'colocated');
  assert.equal(disaggregated.strategy, 'disaggregated');

  assert.ok(colocated.decodeMaxItlMs !== null && disaggregated.decodeMaxItlMs !== null);
  assert.ok(colocated.decodeItlP99Ms !== null && disaggregated.decodeItlP99Ms !== null);
  assert.ok(
    colocated.decodeMaxItlMs > disaggregated.decodeMaxItlMs * 3,
    `expected colocated maxITL (${colocated.decodeMaxItlMs}) > 3x disaggregated (${disaggregated.decodeMaxItlMs})`,
  );
  assert.ok(
    colocated.decodeItlP99Ms > disaggregated.decodeItlP99Ms,
    `expected colocated p99 ITL (${colocated.decodeItlP99Ms}) > disaggregated (${disaggregated.decodeItlP99Ms})`,
  );
  assert.ok(
    disaggregated.kvTransferOverheadMs > 0,
    `expected kvTransferOverheadMs > 0, got ${disaggregated.kvTransferOverheadMs}`,
  );
  assert.equal(colocated.kvTransferOverheadMs, 0);
  assert.ok(report.maxItlReductionPct > 65);

  for (const mode of [colocated, disaggregated]) {
    assert.equal(mode.traces.length, DEFAULT_PD_WORKLOAD.length);
    for (const req of DEFAULT_PD_WORKLOAD) {
      const trace = mode.traces.find((t) => t.id === req.id);
      assert.ok(trace, `missing trace for ${req.id} in ${mode.strategy}`);
      assert.equal(trace.outputTokens, req.outputTokens);
      assert.equal(trace.itlMsList.length, Math.max(0, req.outputTokens - 1));
      assert.ok(trace.startMs >= trace.arrivalMs);
      assert.ok(trace.firstTokenMs >= trace.startMs);
      assert.ok(trace.finishMs >= trace.firstTokenMs);
    }
  }
});

test('runAllSimulations aggregates kv, batching, and pd reports with timestamp', () => {
  const all = runAllSimulations();
  assert.ok(all.timestamp.length > 0);
  assert.equal(all.kv.pagedCow.oomRejected, 0);
  assert.ok(all.batching.throughputGainPct > 0);
  assert.ok(all.pd.maxItlReductionPct > 0);
});

test('KV and scheduler simulators handle empty workloads cleanly', () => {
  const kv = runKvCacheComparison([]);
  assert.equal(kv.contiguous.admittedRequests, 0);
  assert.equal(kv.contiguous.physicalBlocksUsed, 0);
  assert.equal(kv.pagedCow.admittedRequests, 0);
  assert.equal(kv.pagedCow.physicalBlocksUsed, 0);
  assert.equal(kv.physicalBlockReductionPct, 0);

  const batching = runBatchingComparison([]);
  assert.equal(batching.staticBatch.makespanMs, 0);
  assert.equal(batching.staticBatch.traces.length, 0);
  assert.equal(batching.continuousBatch.makespanMs, 0);
  assert.equal(batching.continuousBatch.traces.length, 0);
  assert.equal(batching.throughputGainPct, 0);
  assert.equal(batching.makespanReductionPct, 0);

  const pd = runPdComparison([]);
  assert.equal(pd.colocated.makespanMs, 0);
  assert.equal(pd.colocated.decodeMaxItlMs, null);
  assert.equal(pd.disaggregated.makespanMs, 0);
  assert.equal(pd.disaggregated.decodeMaxItlMs, null);
  assert.equal(pd.maxItlReductionPct, 0);
});

test('PagedKvAllocator scopes partial prefix tail hash by block position', () => {
  const allocator = new PagedKvAllocator(16, 16);
  const reqShort: KvRequestSpec = {
    id: 'short-tail',
    label: '20-token prefix (b0 + b1:tail:4)',
    prefixGroup: 'pos-sys',
    prefixTokens: 20,
    uniquePromptTokens: 0,
    decodeTokens: 0,
    maxModelLen: 64,
  };
  const reqLong: KvRequestSpec = {
    id: 'long-tail',
    label: '36-token prefix (b0 + b1 + b2:tail:4)',
    prefixGroup: 'pos-sys',
    prefixTokens: 36,
    uniquePromptTokens: 0,
    decodeTokens: 0,
    maxModelLen: 64,
  };

  assert.equal(allocator.admitPrefixAndPrompt(reqShort), true);
  assert.equal(allocator.admitPrefixAndPrompt(reqLong), true);

  const tableShort = allocator.getBlockTable(reqShort.id);
  const tableLong = allocator.getBlockTable(reqLong.id);
  assert.equal(tableShort.length, 2);
  assert.equal(tableLong.length, 3);

  // Block 0 is genuinely shared, but tail at block 1 must NOT collide with tail at block 2
  assert.equal(tableShort[0], tableLong[0]);
  assert.notEqual(tableShort[1], tableLong[1]);
  assert.notEqual(tableShort[1], tableLong[2]);
  assert.equal(allocator.getSummary(2).sharedBlocksSaved, 1);
});

test('PagedKvAllocator detaches refCount===1 partial prefix block before in-place mutation', () => {
  const allocator = new PagedKvAllocator(16, 16);
  const reqA: KvRequestSpec = {
    id: 'mutate-a',
    label: 'Mutates partial tail in place',
    prefixGroup: 'detach-sys',
    prefixTokens: 20,
    uniquePromptTokens: 4,
    decodeTokens: 0,
    maxModelLen: 64,
  };
  const reqB: KvRequestSpec = {
    id: 'fresh-b',
    label: 'Arrives after A mutated tail',
    prefixGroup: 'detach-sys',
    prefixTokens: 20,
    uniquePromptTokens: 0,
    decodeTokens: 0,
    maxModelLen: 64,
  };

  assert.equal(allocator.admitPrefixAndPrompt(reqA), true);
  assert.equal(allocator.admitPrefixAndPrompt(reqB), true);

  const tableA = allocator.getBlockTable(reqA.id);
  const tableB = allocator.getBlockTable(reqB.id);
  assert.equal(tableA[0], tableB[0]);
  assert.notEqual(tableA[1], tableB[1]);

  allocator.release(reqA.id);
  allocator.release(reqB.id);
  assert.equal(allocator.getFreeBlockCount(), 16);
});

test('PagedKvAllocator rolls back decode-phase OOM cleanly and guards unknown requestId', () => {
  const allocator = new PagedKvAllocator(4, 16);
  // Unknown requestId must return false without incrementing oomRejected
  assert.equal(allocator.appendTokens('non-existent', 10), false);
  assert.equal(allocator.getSummary(0).oomRejected, 0);

  const req1: KvRequestSpec = {
    id: 'fit-1',
    label: 'Fits in 3 blocks',
    prefixGroup: 'tight-sys',
    prefixTokens: 32, // 2 shared prefix blocks
    uniquePromptTokens: 0,
    decodeTokens: 16, // +1 private block -> 3 total, 1 free left
    maxModelLen: 64,
  };
  const req2: KvRequestSpec = {
    id: 'oom-decode-2',
    label: 'Admits prefix but OOMs in decode',
    prefixGroup: 'tight-sys',
    prefixTokens: 32, // shares 2 prefix blocks
    uniquePromptTokens: 0,
    decodeTokens: 32, // needs 2 private blocks, only 1 free -> OOM!
    maxModelLen: 64,
  };

  assert.equal(allocator.admitAndDecode(req1), true);
  assert.equal(allocator.admitAndDecode(req2), false);

  const summary = allocator.getSummary(2);
  assert.equal(summary.admittedRequests, 1);
  assert.equal(summary.oomRejected, 1);
  assert.equal(summary.sharedBlocksSaved, 0);
  assert.equal(summary.physicalBlocksUsed, 3);
  assert.equal(allocator.getFreeBlockCount(), 1);

  // Also verify via runKvCacheComparison
  const report = runKvCacheComparison([req1, req2], { totalBlocks: 4, blockSize: 16 });
  assert.equal(report.pagedCow.admittedRequests, 1);
  assert.equal(report.pagedCow.oomRejected, 1);
  assert.equal(report.pagedCow.sharedBlocksSaved, 0);
  assert.equal(report.pagedCow.physicalBlocksUsed, 3);
});

test('simulateDisaggregatedPd handles outputTokens === 1 and reuses slots on same tick', () => {
  const workload = [
    { id: 'pd-one-1', label: 'Single 1', arrivalMs: 0, promptTokens: 128, outputTokens: 1 },
    { id: 'pd-one-2', label: 'Single 2', arrivalMs: 0, promptTokens: 128, outputTokens: 1 },
    { id: 'pd-multi-3', label: 'Multi 3', arrivalMs: 0, promptTokens: 128, outputTokens: 3 },
  ];

  const res = simulateDisaggregatedPd(workload, {
    ...DEFAULT_PHYSICS_CONFIG,
    maxBatchSize: 1,
  });

  assert.equal(res.traces.length, 3);
  const t1 = res.traces.find((t) => t.id === 'pd-one-1');
  const t2 = res.traces.find((t) => t.id === 'pd-one-2');
  const t3 = res.traces.find((t) => t.id === 'pd-multi-3');
  assert.ok(t1 && t2 && t3);
  assert.equal(t1.itlMsList.length, 0);
  assert.equal(t1.finishMs, t1.firstTokenMs);
  assert.equal(t2.itlMsList.length, 0);
  assert.equal(t2.finishMs, t2.firstTokenMs);
  assert.equal(t3.itlMsList.length, 2);
  assert.ok(t3.finishMs > t3.firstTokenMs);

  // Defensive guard: maxBatchSize <= 0 clamps to 1 and terminates cleanly
  const clamped = simulateDisaggregatedPd(workload, {
    ...DEFAULT_PHYSICS_CONFIG,
    maxBatchSize: 0,
  });
  assert.equal(clamped.traces.length, 3);
});

async function createStatefulMockEngine(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  let lastRenderedPrompt = '';
  let prefillStallUntil = 0;

  return createMockServer(async (req, bodyText, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'mock-qwen4-local' }],
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const payload = JSON.parse(bodyText) as {
        messages?: ChatMessage[];
        tools?: ToolDefinition[];
        max_tokens?: number;
      };
      const messages = payload.messages ?? [];
      const tools = payload.tools;
      const maxTokens = Math.max(1, payload.max_tokens ?? 16);

      const rendered = renderChatMlApprox(messages, tools);
      const promptTokens = Math.max(1, Math.round(rendered.length / 4));

      // Compute shared prefix against the previous request's rendered prompt
      let lcpChars = 0;
      const minLen = Math.min(rendered.length, lastRenderedPrompt.length);
      while (
        lcpChars < minLen &&
        rendered.charCodeAt(lcpChars) === lastRenderedPrompt.charCodeAt(lcpChars)
      ) {
        lcpChars += 1;
      }

      // Only count meaningful prefix hits beyond ChatML header (<|im_start|>system\n)
      const headerLen = '<|im_start|>system\n'.length;
      const cachedTokens =
        lcpChars > headerLen + 32
          ? Math.min(promptTokens, Math.floor(lcpChars / 4))
          : 0;
      lastRenderedPrompt = rendered;

      const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
      const prefillDelayMs = Math.max(4, Math.round((uncachedTokens / 100) * 2.5));

      // Simulate colocated prefill stall when a long prompt arrives while decode streams run
      if (rendered.length > 1500) {
        const stallEnd = Date.now() + Math.max(35, prefillDelayMs);
        if (stallEnd > prefillStallUntil) {
          prefillStallUntil = stallEnd;
        }
      }

      await sleep(prefillDelayMs);

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      for (let i = 0; i < maxTokens; i += 1) {
        const now = Date.now();
        if (rendered.length <= 1500 && prefillStallUntil > now) {
          await sleep(prefillStallUntil - now);
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: `tok${i} ` } }],
          })}\n\n`,
        );
        if (i < maxTokens - 1) {
          await sleep(4);
        }
      }

      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: maxTokens,
            prompt_tokens_details: { cached_tokens: cachedTokens },
          },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

test('buildTokenPaddedText produces deterministic nonce-prefixed text near target token length', () => {
  const a = buildTokenPaddedText(256, 'nonce-a');
  const b = buildTokenPaddedText(256, 'nonce-b');
  assert.ok(a.startsWith('[run-nonce:nonce-a] '));
  assert.ok(b.startsWith('[run-nonce:nonce-b] '));
  assert.notEqual(a, b);
  assert.ok(Math.abs(a.length - 256 * 4) <= 64);
});

test('runBenchmarkSuites executes all 4 suites against a mock OpenAI SSE engine', async () => {
  const engine = await createStatefulMockEngine();
  const progressLines: string[] = [];

  try {
    const report = await runBenchmarkSuites({
      baseUrl: engine.baseUrl,
      apiKey: 'local-test-key',
      warmup: false,
      prefillTargets: [128, 256, 512, 1024],
      prefillMaxTokens: 6,
      prefixTargetTokens: 400,
      prefixMaxTokens: 6,
      concurrencyLevels: [1, 2, 4],
      concurrencyPromptTokens: 128,
      concurrencyMaxTokens: 6,
      interferenceShortMaxTokens: 12,
      interferenceLongPromptTokens: 600,
      interferenceDelayMs: 15,
      thinkingConciseMaxTokens: 6,
      thinkingDeepMaxTokens: 16,
      onProgress: (line) => progressLines.push(line),
    });

    assert.equal(report.model, 'mock-qwen4-local');
    assert.deepEqual(report.suites, ['prefill', 'prefix', 'concurrency', 'thinking']);
    assert.ok(progressLines.length > 0);

    // Suite 1: Prefill scaling with strict nonce isolation
    assert.ok(report.prefill);
    assert.equal(report.prefill.points.length, 4);
    for (const pt of report.prefill.points) {
      assert.equal(pt.probe.ok, true);
      assert.equal(pt.probe.cachedTokens, 0);
    }
    assert.ok(report.prefill.ttftGrowthRatio !== null && report.prefill.ttftGrowthRatio > 0);

    // Suite 2: Prefix Cache alignment & hit/bust contrast
    assert.ok(report.prefix);
    assert.equal(report.prefix.coldMiss.probe.ok, true);
    assert.equal(report.prefix.warmHit.probe.ok, true);
    assert.equal(report.prefix.prefixBust.probe.ok, true);
    assert.ok(
      report.prefix.warmHit.probe.cachedTokens !== null &&
        report.prefix.warmHit.probe.cachedTokens > 0,
      `expected warmHit cachedTokens > 0, got ${report.prefix.warmHit.probe.cachedTokens}`,
    );
    assert.equal(report.prefix.prefixBust.probe.cachedTokens, 0);
    assert.ok(report.prefix.hitVsColdAlignment.lcpRatio > 0.7);
    assert.ok(report.prefix.bustVsColdAlignment.lcpRatio < 0.1);
    assert.ok(report.prefix.ttftSpeedupHitVsMiss !== null);
    assert.ok(report.prefix.ttftPenaltyBustVsHit !== null);

    // Suite 3: Concurrency scaling + interference
    assert.ok(report.concurrency);
    assert.deepEqual(
      report.concurrency.levels.map((l) => l.concurrency),
      [1, 2, 4],
    );
    for (const lvl of report.concurrency.levels) {
      assert.equal(lvl.probes.length, lvl.concurrency);
      assert.ok(lvl.probes.every((p) => p.ok));
      assert.ok(lvl.aggregateDecodeTokPerSec !== null && lvl.aggregateDecodeTokPerSec > 0);
    }
    assert.equal(report.concurrency.interference.baselineShort.ok, true);
    assert.equal(report.concurrency.interference.interferedShort.ok, true);
    assert.equal(report.concurrency.interference.longPrefill.ok, true);
    assert.ok(report.concurrency.interference.maxItlAmplification !== null);

    // Suite 4: Thinking / Output budget dominance
    assert.ok(report.thinking);
    assert.equal(report.thinking.concise.probe.ok, true);
    assert.equal(report.thinking.deep.probe.ok, true);
    assert.ok(
      report.thinking.deep.probe.completionTokens !== null &&
        report.thinking.concise.probe.completionTokens !== null &&
        report.thinking.deep.probe.completionTokens >
          report.thinking.concise.probe.completionTokens,
    );
    assert.ok(report.thinking.totalTimeRatio !== null && report.thinking.totalTimeRatio > 0);

    // Renderer verification for both console and markdown outputs
    const simReport = runAllSimulations();
    const simConsole = renderSimulationConsole(simReport);
    assert.ok(simConsole.includes('[Sim]'));
    assert.ok(simConsole.includes('[KV]'));
    assert.ok(simConsole.includes('[Scheduler]'));
    assert.ok(simConsole.includes('[S]'));
    assert.ok(simConsole.includes('Slot 0'));

    const benchConsole = renderBenchmarkConsole(report);
    assert.ok(benchConsole.includes('[Bench]'));
    assert.ok(benchConsole.includes('[Engine]'));
    assert.ok(benchConsole.includes('mock-qwen4-local'));
    assert.ok(benchConsole.includes('prefix_bust'));
    assert.ok(benchConsole.includes('Interference'));

    const md = renderMarkdownReport({ sim: simReport, bench: report });
    assert.ok(md.includes('# '));
    assert.ok(md.includes('|'));
    assert.ok(md.includes('```text'));
    assert.ok(md.includes('mock-qwen4-local'));
  } finally {
    await engine.close();
  }
});

test('parseCliArgs handles defaults, all flags, comma suites, and rejects invalid inputs', () => {
  const defaults = parseCliArgs([], {});
  assert.equal(defaults.mode, 'sim');
  assert.deepEqual(defaults.suites, ['prefill', 'prefix', 'concurrency', 'thinking']);
  assert.equal(defaults.baseUrl, 'http://127.0.0.1:8080/v1');
  assert.equal(defaults.apiKey, 'local-dev-key');
  assert.equal(defaults.model, '');
  assert.equal(defaults.timeoutMs, 120000);
  assert.equal(defaults.saveDir, undefined);
  assert.equal(defaults.json, false);
  assert.equal(defaults.warmup, true);
  assert.equal(defaults.help, false);

  const custom = parseCliArgs(
    [
      '--mode',
      'all',
      '--suite',
      'prefix,prefill',
      '--base-url',
      'http://127.0.0.1:9000/v1',
      '--api-key=secret-123',
      '--model',
      'Qwen3-4B',
      '--timeout-ms',
      '45000',
      '--save',
      '.lab-out',
      '--json',
      '--no-warmup',
    ],
    {},
  );
  assert.equal(custom.mode, 'all');
  assert.deepEqual(custom.suites, ['prefill', 'prefix']);
  assert.equal(custom.baseUrl, 'http://127.0.0.1:9000/v1');
  assert.equal(custom.apiKey, 'secret-123');
  assert.equal(custom.model, 'Qwen3-4B');
  assert.equal(custom.timeoutMs, 45000);
  assert.equal(custom.saveDir, '.lab-out');
  assert.equal(custom.json, true);
  assert.equal(custom.warmup, false);
  assert.equal(custom.help, false);

  const helpFlag = parseCliArgs(['--help'], {});
  assert.equal(helpFlag.help, true);
  assert.ok(formatHelpText().includes('--mode'));

  assert.throws(() => parseCliArgs(['--mode', 'invalid'], {}), /mode/i);
  assert.throws(() => parseCliArgs(['--suite', 'prefill,unknown'], {}), /suite/i);
  assert.throws(() => parseCliArgs(['--suite', 'all,bogus'], {}), /suite/i);
  assert.throws(() => parseCliArgs(['--timeout-ms', '0'], {}), /timeout-ms/i);
  assert.throws(() => parseCliArgs(['--timeout-ms', 'abc'], {}), /timeout-ms/i);
  assert.throws(() => parseCliArgs(['--mode'], {}), /缺少值/);
  assert.throws(() => parseCliArgs(['--mode', '--json'], {}), /缺少值/);
  assert.throws(() => parseCliArgs(['--mode='], {}), /缺少值/);
  assert.throws(() => parseCliArgs(['--save'], {}), /缺少值/);
  assert.throws(() => parseCliArgs(['--unknown-flag'], {}), /未知参数|unknown/i);

  // Environment variable default resolution
  const fromEnv = parseCliArgs([], {
    LOCAL_ENGINE_HOST: '10.0.0.8',
    LOCAL_ENGINE_PORT: '18080',
    GATEWAY_UPSTREAM_API_KEY: 'env-api-key',
    GATEWAY_UPSTREAM_MODEL: 'env-qwen-model',
  });
  assert.equal(fromEnv.baseUrl, 'http://10.0.0.8:18080/v1');
  assert.equal(fromEnv.apiKey, 'env-api-key');
  assert.equal(fromEnv.model, 'env-qwen-model');
});

test('runBenchmarkSuites and renderers handle HTTP 500 failed probes without NaN and guard interference validity', async () => {
  // Part 1: Every completion returns HTTP 500
  const failingServer = await createMockServer((req, _bodyText, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-failing-engine' }] }));
      return;
    }
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'simulated engine failure' }));
  });

  try {
    const report = await runBenchmarkSuites({
      baseUrl: failingServer.baseUrl,
      warmup: false,
      prefillTargets: [128, 256],
      prefillMaxTokens: 4,
      prefixTargetTokens: 200,
      prefixMaxTokens: 4,
      concurrencyLevels: [1, 2],
      concurrencyPromptTokens: 64,
      concurrencyMaxTokens: 4,
      interferenceShortMaxTokens: 6,
      interferenceLongPromptTokens: 300,
      interferenceDelayMs: 10,
      thinkingConciseMaxTokens: 4,
      thinkingDeepMaxTokens: 8,
    });

    assert.equal(report.model, 'mock-failing-engine');
    assert.ok(report.prefill);
    assert.ok(report.prefill.points.every((pt) => !pt.probe.ok && pt.probe.status === 500));
    assert.equal(report.prefill.ttftGrowthRatio, null);
    assert.equal(report.prefill.decodeSpeedRatio, null);

    assert.ok(report.prefix);
    assert.equal(report.prefix.coldMiss.probe.ok, false);
    assert.equal(report.prefix.warmHit.probe.ok, false);
    assert.equal(report.prefix.prefixBust.probe.ok, false);
    assert.equal(report.prefix.ttftSpeedupHitVsMiss, null);
    assert.equal(report.prefix.ttftPenaltyBustVsHit, null);

    assert.ok(report.concurrency);
    for (const lvl of report.concurrency.levels) {
      assert.ok(lvl.probes.every((p) => !p.ok));
      assert.equal(lvl.avgTtftMs, null);
      assert.equal(lvl.maxTtftMs, null);
      assert.equal(lvl.maxItlMs, null);
      assert.equal(lvl.aggregateDecodeTokPerSec, null);
    }
    assert.equal(report.concurrency.interference.maxItlAmplification, null);

    assert.ok(report.thinking);
    assert.equal(report.thinking.concise.probe.ok, false);
    assert.equal(report.thinking.deep.probe.ok, false);
    assert.equal(report.thinking.concise.prefillSharePct, null);
    assert.equal(report.thinking.concise.decodeSharePct, null);
    assert.equal(report.thinking.deep.prefillSharePct, null);
    assert.equal(report.thinking.deep.decodeSharePct, null);
    assert.equal(report.thinking.totalTimeRatio, null);

    const consoleOut = renderBenchmarkConsole(report);
    const mdOut = renderMarkdownReport({ bench: report });
    assert.ok(consoleOut.includes('ERR(500)'));
    assert.ok(consoleOut.includes('0/2'));
    assert.ok(consoleOut.includes('Reason/Content'));
    assert.ok(!consoleOut.includes('NaN'));
    assert.ok(mdOut.includes('ERR(500)'));
    assert.ok(mdOut.includes('0/2'));
    assert.ok(mdOut.includes('Reason/Content Chars'));
    assert.ok(!mdOut.includes('NaN'));
  } finally {
    await failingServer.close();
  }

  // Part 2: Short streams succeed while injected longPrefill fails -> maxItlAmplification must be null
  const partialFailServer = await createMockServer(async (req, bodyText, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-partial-fail' }] }));
      return;
    }
    const payload = JSON.parse(bodyText) as {
      messages?: ChatMessage[];
      max_tokens?: number;
    };
    const rendered = renderChatMlApprox(payload.messages ?? []);
    if (rendered.length > 1000) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'long prefill OOM' }));
      return;
    }
    const maxTokens = Math.max(1, payload.max_tokens ?? 6);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < maxTokens; i += 1) {
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `t${i} ` } }] })}\n\n`,
      );
      if (i < maxTokens - 1) {
        await sleep(4);
      }
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 64, completion_tokens: maxTokens },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const partialReport = await runBenchmarkSuites({
      baseUrl: partialFailServer.baseUrl,
      suites: ['concurrency'],
      warmup: false,
      concurrencyLevels: [1],
      concurrencyPromptTokens: 64,
      concurrencyMaxTokens: 4,
      interferenceShortMaxTokens: 6,
      interferenceLongPromptTokens: 600,
      interferenceDelayMs: 5,
    });

    assert.ok(partialReport.concurrency);
    assert.equal(partialReport.concurrency.interference.baselineShort.ok, true);
    assert.equal(partialReport.concurrency.interference.interferedShort.ok, true);
    assert.equal(partialReport.concurrency.interference.longPrefill.ok, false);
    assert.equal(partialReport.concurrency.interference.maxItlAmplification, null);
  } finally {
    await partialFailServer.close();
  }
});
