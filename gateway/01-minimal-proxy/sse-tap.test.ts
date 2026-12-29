import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SseTapParser,
  parseNonStreamResponse,
  computeLatencyMetrics,
} from './sse-tap.js';

describe('SseTapParser', () => {
  it('handles split UTF-8 multibyte Chinese characters and split SSE lines across chunks with usage, cached_tokens, and [DONE]', () => {
    let clock = 1000;
    const parser = new SseTapParser({ startedAtMs: clock, now: () => clock });

    const sseText = [
      // Role-only initial chunk (not a meaningful token yet)
      `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}`,
      '',
      // Multibyte Chinese content chunk
      `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: '你好，推理网关！' }, finish_reason: null }] })}`,
      '',
      // Second content chunk + finish_reason
      `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: '流式透传成功。' }, finish_reason: 'stop' }] })}`,
      '',
      // Final usage chunk (stream_options.include_usage)
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 21,
          total_tokens: 141,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n');

    const fullBytes = new TextEncoder().encode(sseText);
    const originalCopy = new Uint8Array(fullBytes);

    // Find the byte index inside '你' (0xE4 0xBD 0xA0) to deliberately slice right in the middle of a UTF-8 sequence
    const niBytes = new TextEncoder().encode('你');
    let splitInsideUtf8 = -1;
    for (let i = 0; i < fullBytes.length - 2; i++) {
      if (
        fullBytes[i] === niBytes[0] &&
        fullBytes[i + 1] === niBytes[1] &&
        fullBytes[i + 2] === niBytes[2]
      ) {
        splitInsideUtf8 = i + 1;
        break;
      }
    }
    assert.ok(splitInsideUtf8 > 0, 'expected to locate UTF-8 Chinese character bytes');

    // Slice into arbitrary fragments splitting both SSE lines and a UTF-8 codepoint
    const cut1 = Math.floor(splitInsideUtf8 / 2);
    const cut2 = splitInsideUtf8;
    const cut3 = splitInsideUtf8 + 1; // still inside '你'
    const cut4 = Math.floor((fullBytes.length + cut3) / 2);

    const chunks = [
      fullBytes.slice(0, cut1),
      fullBytes.slice(cut1, cut2),
      fullBytes.slice(cut2, cut3),
      fullBytes.slice(cut3, cut4),
      fullBytes.slice(cut4),
    ];

    const chunkTimes = [1050, 1100, 1180, 1250, 1500];
    for (let i = 0; i < chunks.length; i++) {
      clock = chunkTimes[i];
      parser.feed(chunks[i]);
    }
    clock = 1520;
    parser.flush();

    // Ensure input buffer was not mutated
    assert.deepEqual(fullBytes, originalCopy);

    const snap = parser.getSnapshot();
    // The line containing '你好，推理网关！' finishes in chunk index 3 (at clock=1250)
    assert.equal(snap.firstTokenAtMs, 1250);
    assert.equal(snap.ttftMs, 250);
    assert.equal(snap.contentChars, '你好，推理网关！流式透传成功。'.length);
    assert.equal(snap.finishReason, 'stop');
    assert.equal(snap.done, true);
    assert.equal(snap.toolCallCount, 0);
    assert.deepEqual(snap.usage, {
      promptTokens: 120,
      completionTokens: 21,
      totalTokens: 141,
      cachedTokens: 64,
    });
  });

  it('records TTFT on delta.reasoning_content and delta.reasoning, and tracks multiple incremental delta.tool_calls', () => {
    // Case A: delta.reasoning_content triggers TTFT before tool_calls
    let clock = 2000;
    const parserA = new SseTapParser({ startedAtMs: clock, now: () => clock });
    const enc = new TextEncoder();

    clock = 2120;
    parserA.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { reasoning_content: '先查一下天气和文件' }, finish_reason: null }],
        })}\n\n`,
      ),
    );

    clock = 2300;
    parserA.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      ),
    );

    // Incremental arguments for index 0 + second tool call index 1
    clock = 2400;
    parserA.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: '"Beijing"}' } },
                  { index: 1, id: 'call_2', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      ),
    );

    clock = 2480;
    parserA.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        })}\n\ndata: [DONE]\n\n`,
      ),
    );
    parserA.flush();

    const snapA = parserA.getSnapshot();
    assert.equal(snapA.ttftMs, 120);
    assert.equal(snapA.firstTokenAtMs, 2120);
    assert.equal(snapA.toolCallCount, 2);
    assert.equal(snapA.finishReason, 'tool_calls');
    assert.equal(snapA.done, true);

    // Case B: delta.reasoning also triggers TTFT
    let clockB = 5000;
    const parserB = new SseTapParser({ startedAtMs: clockB, now: () => clockB });
    clockB = 5090;
    parserB.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { reasoning: 'thinking...' }, finish_reason: null }],
        })}\n\n`,
      ),
    );
    parserB.flush();
    assert.equal(parserB.getSnapshot().ttftMs, 90);

    // Case C: tool_calls alone (with no text/reasoning) triggers TTFT on first meaningful tool_call delta
    let clockC = 6000;
    const parserC = new SseTapParser({ startedAtMs: clockC, now: () => clockC });
    clockC = 6050;
    parserC.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        })}\n\n`,
      ),
    );
    clockC = 6175;
    parserC.feed(
      enc.encode(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: 'call_only', function: { name: 'ping', arguments: '' } }],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      ),
    );
    parserC.flush();
    assert.equal(parserC.getSnapshot().ttftMs, 175);
    assert.equal(parserC.getSnapshot().toolCallCount, 1);
  });

  it('is resilient to SSE comments, empty lines, CRLF, malformed JSON, and trailing line without newline', () => {
    let clock = 100;
    const parser = new SseTapParser({ startedAtMs: clock, now: () => clock });
    const enc = new TextEncoder();

    const messyPayload = [
      ': keep-alive',
      '',
      'event: message',
      'data: {not valid json at all',
      'data: null',
      'data: 12345',
      'data: [1, 2, 3]',
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: null })}`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}`,
      'data: [DONE]',
    ].join('\r\n'); // no trailing newline on purpose

    clock = 145;
    assert.doesNotThrow(() => {
      parser.feed(enc.encode(messyPayload));
      parser.flush();
    });

    const snap = parser.getSnapshot();
    assert.equal(snap.ttftMs, 45);
    assert.equal(snap.contentChars, 2);
    assert.equal(snap.finishReason, 'stop');
    assert.equal(snap.done, true);
    assert.deepEqual(snap.usage, {
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cachedTokens: null,
    });
  });
});

describe('computeLatencyMetrics', () => {
  it('computes streaming TTFT, TPOT, and tokensPerSec accurately', () => {
    const metrics = computeLatencyMetrics({
      stream: true,
      totalMs: 1200,
      ttftMs: 200,
      completionTokens: 51,
      hasOutput: true,
    });

    assert.equal(metrics.ttftMs, 200);
    // (1200 - 200) / (51 - 1) = 1000 / 50 = 20 ms/token
    assert.equal(metrics.tpotMs, 20);
    // 51 / ((1200 - 200) / 1000) = 51 / 1.0 = 51 tok/s
    assert.equal(metrics.tokensPerSec, 51);
  });

  it('sets non-streaming TTFT to totalMs when hasOutput is true (with tokensPerSec), and null when false', () => {
    const withOutput = computeLatencyMetrics({
      stream: false,
      totalMs: 850,
      ttftMs: null,
      completionTokens: 40,
      hasOutput: true,
    });
    assert.equal(withOutput.ttftMs, 850);
    assert.equal(withOutput.tpotMs, null);
    assert.equal(withOutput.tokensPerSec, 47.06);

    const withoutOutput = computeLatencyMetrics({
      stream: false,
      totalMs: 850,
      ttftMs: null,
      completionTokens: 0,
      hasOutput: false,
    });
    assert.equal(withoutOutput.ttftMs, null);
    assert.equal(withoutOutput.tpotMs, null);
    assert.equal(withoutOutput.tokensPerSec, null);
  });

  it('handles edge cases: single-token streaming, zero-decode streaming, missing TTFT, and zero totalMs', () => {
    const singleToken = computeLatencyMetrics({
      stream: true,
      totalMs: 500,
      ttftMs: 200,
      completionTokens: 1,
      hasOutput: true,
    });
    assert.equal(singleToken.ttftMs, 200);
    assert.equal(singleToken.tpotMs, null);
    assert.equal(singleToken.tokensPerSec, 3.33);

    const zeroDecode = computeLatencyMetrics({
      stream: true,
      totalMs: 200,
      ttftMs: 200,
      completionTokens: 10,
      hasOutput: true,
    });
    assert.equal(zeroDecode.ttftMs, 200);
    assert.equal(zeroDecode.tpotMs, null);
    assert.equal(zeroDecode.tokensPerSec, 50);

    const missingTtftWithTokens = computeLatencyMetrics({
      stream: true,
      totalMs: 400,
      ttftMs: null,
      completionTokens: 10,
      hasOutput: true,
    });
    assert.equal(missingTtftWithTokens.ttftMs, null);
    assert.equal(missingTtftWithTokens.tpotMs, null);
    assert.equal(missingTtftWithTokens.tokensPerSec, 25);

    const zeroTotalMs = computeLatencyMetrics({
      stream: true,
      totalMs: 0,
      ttftMs: 0,
      completionTokens: 10,
      hasOutput: true,
    });
    assert.equal(zeroTotalMs.ttftMs, 0);
    assert.equal(zeroTotalMs.tpotMs, null);
    assert.equal(zeroTotalMs.tokensPerSec, null);

    const noTokenStream = computeLatencyMetrics({
      stream: true,
      totalMs: 300,
      ttftMs: null,
      completionTokens: null,
      hasOutput: false,
    });
    assert.equal(noTokenStream.ttftMs, null);
    assert.equal(noTokenStream.tpotMs, null);
    assert.equal(noTokenStream.tokensPerSec, null);
  });
});

describe('parseNonStreamResponse', () => {
  it('parses valid JSON with content, usage, cached_tokens, and tool_calls', () => {
    const body = JSON.stringify({
      id: 'chatcmpl-nonstream',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Hello world',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'a', arguments: '{}' } },
              { id: 'call_2', type: 'function', function: { name: 'b', arguments: '{}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 200,
        completion_tokens: 35,
        total_tokens: 235,
        prompt_tokens_details: {
          cached_tokens: 128,
        },
      },
    });

    const parsed = parseNonStreamResponse(body);
    assert.equal(parsed.contentChars, 'Hello world'.length);
    assert.equal(parsed.toolCallCount, 2);
    assert.equal(parsed.finishReason, 'tool_calls');
    assert.equal(parsed.hasOutput, true);
    assert.deepEqual(parsed.usage, {
      promptTokens: 200,
      completionTokens: 35,
      totalTokens: 235,
      cachedTokens: 128,
    });
  });

  it('handles malformed JSON gracefully without throwing', () => {
    const parsed = parseNonStreamResponse('<html>502 Bad Gateway</html>');
    assert.equal(parsed.contentChars, 0);
    assert.equal(parsed.toolCallCount, 0);
    assert.equal(parsed.finishReason, null);
    assert.equal(parsed.hasOutput, false);
    assert.deepEqual(parsed.usage, {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedTokens: null,
    });
  });
});
