import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapWithConcurrency, runAgentLoop, type LlmCallFn, type Message } from './runner.js';
import type { AgentTool } from './tools.js';

describe('mapWithConcurrency', () => {
  it('enforces maxConcurrency bound and preserves input order', async () => {
    let active = 0;
    let peak = 0;
    const delays = [60, 10, 40, 20, 5];

    const results = await mapWithConcurrency(delays, 2, async (ms, idx) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return `item-${idx}`;
    });

    assert.equal(peak, 2);
    assert.deepEqual(results, ['item-0', 'item-1', 'item-2', 'item-3', 'item-4']);
    assert.deepEqual(await mapWithConcurrency([], 3, async (x) => x), []);
  });
});

describe('runAgentLoop', () => {
  it('executes multiple tool_calls concurrently and isolates single-tool failure', async () => {
    let activeTools = 0;
    let peakTools = 0;

    const tools = new Map<string, AgentTool>([
      [
        'slow_ok',
        {
          name: 'slow_ok',
          description: 'ok',
          parameters: { type: 'object', properties: {} },
          execute: async (args) => {
            activeTools++;
            peakTools = Math.max(peakTools, activeTools);
            await new Promise((r) => setTimeout(r, 40));
            activeTools--;
            return `ok:${String(args.id)}`;
          },
        },
      ],
      [
        'boom',
        {
          name: 'boom',
          description: 'fails',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            throw new Error('simulated failure');
          },
        },
      ],
    ]);

    let turn = 0;
    const llmCall: LlmCallFn = async (messages) => {
      turn++;
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', type: 'function', function: { name: 'slow_ok', arguments: '{"id":1}' } },
            { id: 'c2', type: 'function', function: { name: 'boom', arguments: '{}' } },
            { id: 'c3', type: 'function', function: { name: 'slow_ok', arguments: '{"id":3}' } },
          ],
        };
      }
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 3);
      assert.equal(toolMsgs[0].content, 'ok:1');
      assert.match(String(toolMsgs[1].content), /simulated failure/);
      assert.equal(toolMsgs[2].content, 'ok:3');
      return { content: 'all aggregated', toolCalls: [] };
    };

    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'run parallel' },
    ];
    const res = await runAgentLoop({
      messages,
      tools,
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 5,
      maxConcurrency: 3,
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.content, 'all aggregated');
    assert.equal(res.steps, 2);
    assert.equal(res.toolCallCount, 3);
    assert.equal(peakTools, 2);
    assert.ok(res.internalToolOutputChars > 0);
  });

  it('stops cleanly with status aborted when AbortSignal triggers mid-run', async () => {
    const controller = new AbortController();
    const llmCall: LlmCallFn = async (_msgs, _tools, signal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    setTimeout(() => controller.abort('cancel'), 30);
    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'wait' }],
      tools: new Map(),
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 5,
      signal: controller.signal,
    });

    assert.equal(res.status, 'aborted');
  });

  it('triggers max_steps circuit breaker when tool loop never terminates', async () => {
    const tools = new Map<string, AgentTool>([
      [
        'noop',
        {
          name: 'noop',
          description: 'noop',
          parameters: { type: 'object', properties: {} },
          execute: async () => 'done',
        },
      ],
    ]);

    const llmCall: LlmCallFn = async () => ({
      content: '',
      toolCalls: [{ id: 'loop', type: 'function', function: { name: 'noop', arguments: '{}' } }],
    });

    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'loop forever' }],
      tools,
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 2,
    });

    assert.equal(res.status, 'max_steps');
    assert.equal(res.steps, 2);
  });

  it('hides tools on the final step when forceFinalSynthesis is enabled', async () => {
    const tools = new Map<string, AgentTool>([
      [
        'noop',
        {
          name: 'noop',
          description: 'noop',
          parameters: { type: 'object', properties: {} },
          execute: async () => 'fact-1',
        },
      ],
    ]);

    const seenToolCounts: number[] = [];
    const llmCall: LlmCallFn = async (_msgs, offeredTools) => {
      seenToolCounts.push(offeredTools.length);
      if (offeredTools.length > 0) {
        return {
          content: '',
          toolCalls: [{ id: 't1', type: 'function', function: { name: 'noop', arguments: '{}' } }],
        };
      }
      return { content: 'final synthesized summary', toolCalls: [] };
    };

    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'summarize' }],
      tools,
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 2,
      forceFinalSynthesis: true,
    });

    assert.deepEqual(seenToolCounts, [1, 0]);
    assert.equal(res.status, 'completed');
    assert.equal(res.content, 'final synthesized summary');
  });
});
