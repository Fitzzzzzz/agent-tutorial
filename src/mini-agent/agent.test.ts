import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MiniAgent,
  listTraces,
  readTrace,
  type AgentEvent,
  type LlmCallMetadata,
  type LlmStreamFn,
} from './index.js';

describe('MiniAgent headless SDK', () => {
  let workspace: string;
  let traceDir: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-agent-ws-'));
    traceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-agent-tr-'));
    await fs.writeFile(path.join(workspace, 'hello.txt'), 'hello-sdk', 'utf-8');
    await fs.writeFile(path.join(workspace, '.env'), 'SECRET=topsecret', 'utf-8');
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(traceDir, { recursive: true, force: true });
  });

  it('streams text_delta, executes auto tools, records usage, and writes JSONL trace', async () => {
    let step = 0;
    const provider: LlmStreamFn = async function* () {
      step++;
      if (step === 1) {
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ filePath: 'hello.txt' }) },
            },
          ],
        };
        yield { type: 'usage', usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 60 } };
        return;
      }
      yield { type: 'text_delta', delta: '内容是 ' };
      yield { type: 'text_delta', delta: 'hello-sdk' };
      yield { type: 'usage', usage: { promptTokens: 150, completionTokens: 15, cachedTokens: 90 } };
    };

    const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
    const events: AgentEvent[] = [];
    for await (const ev of agent.runTurn('读取 hello.txt')) {
      events.push(ev);
    }

    assert.equal(events[0].type, 'turn_start');
    assert.ok(events.some((e) => e.type === 'tool_result' && e.output === 'hello-sdk'));
    const end = events[events.length - 1];
    assert.equal(end.type, 'turn_end');
    if (end.type === 'turn_end') {
      assert.equal(end.status, 'completed');
      assert.equal(end.content, '内容是 hello-sdk');
      assert.equal(end.totalUsage.promptTokens, 250);
      assert.equal(end.totalUsage.completionTokens, 35);
      assert.ok(end.tracePath);
    }

    const traces = await listTraces(traceDir);
    assert.equal(traces.length, 1);
    assert.equal(traces[0].status, 'completed');
    const records = await readTrace(traceDir, traces[0].traceId);
    assert.ok(records && records.some((r) => r.type === 'assistant_text' && r.text === '内容是 hello-sdk'));
  });

  it('pauses on need_approval and resumes cleanly via resolveApproval (deny redirect -> allow_once)', async () => {
    let step = 0;
    const provider: LlmStreamFn = async function* (messages) {
      step++;
      if (step === 1) {
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'w1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ filePath: 'notes.txt', content: 'v1' }),
              },
            },
          ],
        };
        return;
      }
      if (step === 2) {
        const deniedMsg = messages.find((m) => m.role === 'tool');
        assert.match(String(deniedMsg?.content), /改写到 out\.txt/);
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'w2',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ filePath: 'out.txt', content: 'v2' }),
              },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: '已写入 out.txt' };
    };

    const agent = new MiniAgent({ workspaceRoot: workspace, provider });
    const events: AgentEvent[] = [];
    for await (const ev of agent.runTurn('写一个文件')) {
      events.push(ev);
      if (ev.type === 'need_approval') {
        if (ev.args.filePath === 'notes.txt') {
          assert.equal(agent.resolveApproval(ev.approvalId, { decision: 'deny', reason: '请改写到 out.txt' }), true);
        } else {
          assert.equal(agent.resolveApproval(ev.approvalId, { decision: 'allow_once' }), true);
        }
      }
    }

    const saved = await fs.readFile(path.join(workspace, 'out.txt'), 'utf-8');
    assert.equal(saved, 'v2');
    await assert.rejects(() => fs.stat(path.join(workspace, 'notes.txt')));
    assert.equal(events.filter((e) => e.type === 'approval_resolved').length, 2);
  });

  it('hard-denies .env before approval and aborts pending approval on AbortSignal', async () => {
    let step = 0;
    const provider: LlmStreamFn = async function* () {
      step++;
      if (step === 1) {
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'e1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ filePath: '.env' }) },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: '被拦截' };
    };

    const agent = new MiniAgent({ workspaceRoot: workspace, provider });
    const events: AgentEvent[] = [];
    for await (const ev of agent.runTurn('读 .env')) {
      events.push(ev);
    }
    assert.ok(events.some((e) => e.type === 'policy_denied'));
    assert.equal(events.some((e) => e.type === 'need_approval'), false);

    // 验证挂起审批期间 AbortSignal 取消不会死锁并回滚历史
    const abortProvider: LlmStreamFn = async function* () {
      yield {
        type: 'tool_calls',
        toolCalls: [
          {
            id: 'w-abort',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ filePath: 'x.txt', content: 'x' }) },
          },
        ],
      };
    };
    const agent2 = new MiniAgent({ workspaceRoot: workspace, provider: abortProvider });
    const controller = new AbortController();
    const events2: AgentEvent[] = [];
    for await (const ev of agent2.runTurn('写 x.txt', { signal: controller.signal })) {
      events2.push(ev);
      if (ev.type === 'need_approval') {
        setTimeout(() => controller.abort('client disconnected'), 20);
      }
    }
    const last = events2[events2.length - 1];
    assert.equal(last.type, 'turn_end');
    if (last.type === 'turn_end') {
      assert.equal(last.status, 'aborted');
    }
    assert.equal(agent2.getMessages().length, 1); // 仅剩 system prompt，已回滚
  });

  it('propagates consistent traceId, sessionId, and incrementing step metadata across a multi-step turn', async () => {
    const receivedMeta: Array<LlmCallMetadata | undefined> = [];
    const provider: LlmStreamFn = async function* (_messages, _tools, _signal, meta) {
      receivedMeta.push(meta ? { ...meta } : undefined);
      if (receivedMeta.length === 1) {
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'm1',
              type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ filePath: 'hello.txt' }) },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: '完成读取' };
    };

    const agent = new MiniAgent({ workspaceRoot: workspace, provider });
    assert.ok(agent.sessionId.startsWith('sess-'));

    const events: AgentEvent[] = [];
    for await (const ev of agent.runTurn('读取 hello.txt 并汇报')) {
      events.push(ev);
    }

    const turnStart = events.find((e) => e.type === 'turn_start');
    assert.ok(turnStart && turnStart.type === 'turn_start');
    assert.equal(receivedMeta.length, 2);

    assert.deepEqual(receivedMeta[0], {
      traceId: turnStart.traceId,
      sessionId: agent.sessionId,
      step: 1,
    });
    assert.deepEqual(receivedMeta[1], {
      traceId: turnStart.traceId,
      sessionId: agent.sessionId,
      step: 2,
    });

    // 验证自定义 sessionId 透传
    const customAgent = new MiniAgent({
      workspaceRoot: workspace,
      provider: async function* (_messages, _tools, _signal, meta) {
        assert.equal(meta?.sessionId, 'custom-sess-01');
        assert.equal(meta?.step, 1);
        yield { type: 'text_delta', delta: 'ok' };
      },
      sessionId: '  custom-sess-01  ',
    });
    assert.equal(customAgent.sessionId, 'custom-sess-01');
    for await (const _ev of customAgent.runTurn('hi')) {
      // consume stream
    }
  });
});
