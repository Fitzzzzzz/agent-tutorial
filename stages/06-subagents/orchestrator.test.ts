import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SubagentOrchestrator } from './orchestrator.js';
import { runAgentLoop, type LlmCallFn, type Message } from './runner.js';

describe('SubagentOrchestrator', () => {
  it('isolates subagent context, strips spawn_subagent for researcher, and tracks compression stats', async () => {
    const bigRawPayload = 'RAW_NOISE_'.repeat(300); // 3000 chars
    const seenToolSets: string[][] = [];

    const llmCall: LlmCallFn = async (messages, tools) => {
      seenToolSets.push(tools.map((t) => t.function.name).sort());
      const system = String(messages[0]?.content ?? '');

      if (system.includes('只读研究')) {
        const hasToolMsg = messages.some((m) => m.role === 'tool');
        if (!hasToolMsg) {
          return {
            content: '',
            toolCalls: [{ id: 'r1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
          };
        }
        return { content: '精炼结论：仅包含 1 个核心模块。', toolCalls: [] };
      }
      return { content: 'fallback', toolCalls: [] };
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 3,
      createBaseTools: () =>
        new Map([
          [
            'list_dir',
            {
              name: 'list_dir',
              description: 'mock list',
              parameters: { type: 'object', properties: {} },
              execute: async () => bigRawPayload,
            },
          ],
        ]),
    });

    const out = await orchestrator.spawn({
      role: 'researcher',
      task: '调研目录结构',
      depth: 1,
    });

    assert.deepEqual(seenToolSets[0], ['list_dir']);
    assert.match(out, /精炼结论/);
    assert.doesNotMatch(out, /RAW_NOISE_/);

    const stats = orchestrator.getStats();
    assert.equal(stats.totalRuns, 1);
    assert.equal(stats.completedRuns, 1);
    assert.equal(stats.totalInternalChars, bigRawPayload.length);
    assert.ok(stats.totalReturnedChars < stats.totalInternalChars);
  });

  it('enforces maxDepth double guard: strips spawn_subagent at maxDepth and blocks direct overflow', async () => {
    const depth2ToolsSeen: string[] = [];

    let calls = 0;
    const llmCall: LlmCallFn = async (messages, tools) => {
      calls++;
      if (calls === 1) {
        // depth=1 coordinator 应可见 spawn_subagent 并尝试派发 depth=2 孙子
        assert.equal(tools.some((t) => t.function.name === 'spawn_subagent'), true);
        return {
          content: '',
          toolCalls: [
            {
              id: 'sub2',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'coordinator', task: 'leaf task' }),
              },
            },
          ],
        };
      }
      if (calls === 2) {
        // depth=2 === maxDepth 的 coordinator 不应看到 spawn_subagent
        depth2ToolsSeen.push(...tools.map((t) => t.function.name));
        return { content: 'leaf coordinator finished', toolCalls: [] };
      }
      assert.ok(messages.some((m) => m.role === 'tool'));
      return { content: 'coordinator done', toolCalls: [] };
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    const res = await orchestrator.spawn({
      role: 'coordinator',
      task: 'top task',
      depth: 1,
    });
    assert.match(res, /coordinator done/);
    assert.equal(depth2ToolsSeen.includes('spawn_subagent'), false);

    // 入口硬校验：直接请求 depth = 3 (> maxDepth=2) 必须被拒绝
    const overflow = await orchestrator.spawn({
      role: 'researcher',
      task: 'too deep',
      depth: 3,
    });
    assert.match(overflow, /最大递归深度/);
  });

  it('isolates single subagent timeout without breaking sibling subagents', async () => {
    const llmCall: LlmCallFn = async (messages, _tools, signal) => {
      const user = String(messages[1]?.content ?? '');
      if (user.includes('slow-branch')) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('timed out');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return { content: 'fast-branch-ok', toolCalls: [] };
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    const rootTools = orchestrator.buildToolsForRoot();
    let rootStep = 0;
    const rootLlm: LlmCallFn = async (messages) => {
      rootStep++;
      if (rootStep === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 's1',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'slow-branch', timeoutMs: 80 }),
              },
            },
            {
              id: 's2',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'fast-branch', timeoutMs: 2000 }),
              },
            },
          ],
        };
      }
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      assert.match(String(toolMsgs[0].content), /超时/);
      assert.match(String(toolMsgs[1].content), /fast-branch-ok/);
      return { content: 'partial success handled', toolCalls: [] };
    };

    const messages: Message[] = [{ role: 'user', content: 'run two' }];
    const loopRes = await runAgentLoop({
      messages,
      tools: rootTools,
      workspaceRoot: process.cwd(),
      llmCall: rootLlm,
      maxSteps: 4,
      maxConcurrency: 2,
    });

    assert.equal(loopRes.status, 'completed');
    const stats = orchestrator.getStats();
    assert.equal(stats.timedOutRuns, 1);
    assert.equal(stats.completedRuns, 1);
  });

  it('propagates parent AbortSignal across nested subagent tree', async () => {
    const parentController = new AbortController();
    let leafAborted = false;

    const llmCall: LlmCallFn = async (messages, _tools, signal) => {
      const user = String(messages[1]?.content ?? '');
      if (user.includes('parent-coord')) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'nested',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'leaf-wait' }),
              },
            },
          ],
        };
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          leafAborted = true;
          const err = new Error('parent cancelled');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    setTimeout(() => parentController.abort('user ctrl+c'), 50);
    const out = await orchestrator.spawn({
      role: 'coordinator',
      task: 'parent-coord',
      depth: 1,
      parentSignal: parentController.signal,
    });

    assert.equal(leafAborted, true);
    assert.match(out, /父任务|取消/);
    assert.ok(orchestrator.getStats().abortedRuns >= 1);
  });
});
