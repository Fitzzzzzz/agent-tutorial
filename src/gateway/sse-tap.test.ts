import test from 'node:test';
import assert from 'node:assert/strict';
import { SseTapParser } from './sse-tap.js';

const encoder = new TextEncoder();

test('SseTapParser decodes split multi-byte UTF-8 chunks and emits content, reasoning_content, reasoning, and tool_calls.arguments to onTextDelta', () => {
  const deltas: string[] = [];
  const parser = new SseTapParser({
    startedAtMs: 1000,
    onTextDelta: (text) => {
      deltas.push(text);
    },
  });

  const sseStream = [
    ': keepalive comment',
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思考中：中文' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning: '继续推理' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: '你好，世界！' } }] })}`,
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } },
            ],
          },
        },
      ],
    })}`,
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: '"README.md"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 35,
        total_tokens: 155,
        prompt_tokens_details: { cached_tokens: 64 },
      },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  // Slice raw UTF-8 bytes into tiny 7-byte chunks to split multi-byte Chinese characters and JSON lines mid-sequence
  const rawBytes = encoder.encode(sseStream);
  let now = 1050;
  for (let offset = 0; offset < rawBytes.length; offset += 7) {
    const slice = rawBytes.subarray(offset, Math.min(offset + 7, rawBytes.length));
    parser.feed(slice, now);
    now += 5;
  }
  parser.flush(now);

  assert.deepEqual(deltas, [
    '思考中：中文',
    '继续推理',
    '你好，世界！',
    '{"path":',
    '"README.md"}',
  ]);

  const snap = parser.getSnapshot();
  assert.equal(snap.done, true);
  assert.equal(snap.finishReason, 'tool_calls');
  assert.equal(snap.toolCallCount, 1);
  assert.equal(snap.contentChars, '思考中：中文'.length + '继续推理'.length + '你好，世界！'.length);
  assert.equal(snap.usage.promptTokens, 120);
  assert.equal(snap.usage.completionTokens, 35);
  assert.equal(snap.usage.totalTokens, 155);
  assert.equal(snap.usage.cachedTokens, 64);
  assert.ok(snap.ttftMs !== null && snap.ttftMs >= 50);
});

test('SseTapParser isolates exceptions thrown by onTextDelta without interrupting parsing', () => {
  let invocations = 0;
  const parser = new SseTapParser({
    startedAtMs: 500,
    onTextDelta: () => {
      invocations += 1;
      throw new Error('auditor boom');
    },
  });

  const payload = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'chunk-1' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'chunk-2' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}`,
    'data: [DONE]',
    '',
  ].join('\n');

  assert.doesNotThrow(() => {
    parser.feed(encoder.encode(payload), 525);
    parser.flush(530);
  });

  assert.equal(invocations, 2);
  const snap = parser.getSnapshot();
  assert.equal(snap.done, true);
  assert.equal(snap.ttftMs, 25);
  assert.equal(snap.contentChars, 'chunk-1'.length + 'chunk-2'.length);
  assert.equal(snap.finishReason, 'stop');
  assert.equal(snap.usage.promptTokens, 10);
  assert.equal(snap.usage.completionTokens, 2);
  assert.equal(snap.usage.totalTokens, 12);
});
