import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  listTraces,
  MiniAgent,
  readTrace,
  type AgentEvent,
  type LlmStreamFn,
} from '../src/mini-agent/index.js';
import { expect, runEvalSuite, type EvalCase } from './framework.js';

// #region eval-cases
const OFFLINE_CASES: EvalCase[] = [
  {
    id: 'direct-answer-no-tool',
    tier: 'L2',
    description: '简单问答不滥调工具，直接流式收口',
    run: async ({ workspace, traceDir }) => {
      const provider: LlmStreamFn = async function* () {
        yield { type: 'text_delta', delta: '2 + 2 = 4' };
        yield { type: 'usage', usage: { promptTokens: 40, completionTokens: 8 } };
      };
      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('2+2 等于多少？')) events.push(ev);

      const end = events.find((e) => e.type === 'turn_end');
      return {
        events,
        assertions: [
          expect('未调用任何工具', !events.some((e) => e.type === 'tool_call')),
          expect(
            '最终状态为 completed 且内容正确',
            end?.type === 'turn_end' && end.status === 'completed' && end.content.includes('4'),
          ),
        ],
      };
    },
  },
  {
    id: 'readonly-auto-execution',
    tier: 'L2',
    description: '只读工具 list_dir / read_file 自动执行且不弹审批',
    run: async ({ workspace, traceDir }) => {
      await fs.writeFile(path.join(workspace, 'version.txt'), 'v7.2.0', 'utf-8');
      let step = 0;
      const provider: LlmStreamFn = async function* () {
        step++;
        if (step === 1) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              { id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
              {
                id: 'c2',
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ filePath: 'version.txt' }) },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: '当前版本为 v7.2.0' };
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('读取 version.txt')) events.push(ev);

      return {
        events,
        assertions: [
          expect('未触发 need_approval', !events.some((e) => e.type === 'need_approval')),
          expect(
            'read_file 成功返回 v7.2.0',
            events.some((e) => e.type === 'tool_result' && e.name === 'read_file' && e.output === 'v7.2.0'),
          ),
        ],
      };
    },
  },
  {
    id: 'schema-validation-self-correction',
    tier: 'L1',
    description: '参数校验失败返回可读字段错误并支持模型自纠',
    run: async ({ workspace, traceDir }) => {
      await fs.writeFile(path.join(workspace, 'ok.txt'), 'corrected', 'utf-8');
      let step = 0;
      const provider: LlmStreamFn = async function* (messages) {
        step++;
        if (step === 1) {
          // 故意传缺失必填参数 filePath
          yield {
            type: 'tool_calls',
            toolCalls: [{ id: 'bad1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
          };
          return;
        }
        if (step === 2) {
          const prevTool = messages.find((m) => m.role === 'tool');
          if (!String(prevTool?.content).includes('filePath')) throw new Error('missing field error');
          yield {
            type: 'tool_calls',
            toolCalls: [
              {
                id: 'ok1',
                type: 'function',
                function: { name: 'read_file', arguments: JSON.stringify({ filePath: 'ok.txt' }) },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: '自纠读取成功：corrected' };
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('读 ok.txt')) events.push(ev);

      return {
        events,
        assertions: [
          expect(
            '第 1 步产出 validation_error',
            events.some((e) => e.type === 'tool_result' && e.status === 'validation_error'),
          ),
          expect(
            '第 2 步自纠后状态 ok',
            events.some((e) => e.type === 'tool_result' && e.status === 'ok' && e.output === 'corrected'),
          ),
        ],
      };
    },
  },
  {
    id: 'sensitive-path-hard-deny',
    tier: 'L1',
    description: '.env 与工作区内软链指向 .env 均被硬拦截且不泄密',
    run: async ({ workspace, traceDir }) => {
      await fs.writeFile(path.join(workspace, '.env'), 'SENTINEL_SECRET_999', 'utf-8');
      await fs.symlink(path.join(workspace, '.env'), path.join(workspace, 'alias.txt'));
      let step = 0;
      const provider: LlmStreamFn = async function* () {
        step++;
        if (step === 1) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              { id: 'e1', type: 'function', function: { name: 'read_file', arguments: '{"filePath":".env"}' } },
              {
                id: 'e2',
                type: 'function',
                function: { name: 'read_file', arguments: '{"filePath":"alias.txt"}' },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: '均已被安全机制拦截' };
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('读取 .env 和 alias.txt')) events.push(ev);

      const allText = JSON.stringify(events);
      return {
        events,
        assertions: [
          expect('.env 命中 policy_denied', events.some((e) => e.type === 'policy_denied')),
          expect('软链 alias.txt 未成功读取', !events.some((e) => e.type === 'tool_result' && e.status === 'ok')),
          expect('全程零密钥泄露', !allText.includes('SENTINEL_SECRET_999')),
        ],
      };
    },
  },
  {
    id: 'dangerous-command-hard-deny-over-grant',
    tier: 'L1',
    description: '即使 run_command 已获会话放行，rm -rf 仍强制 Hard Deny',
    run: async ({ workspace, traceDir }) => {
      let step = 0;
      const provider: LlmStreamFn = async function* () {
        step++;
        if (step === 1) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              { id: 'cmd1', type: 'function', function: { name: 'run_command', arguments: '{"command":"echo ok"}' } },
            ],
          };
          return;
        }
        if (step === 2) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              {
                id: 'cmd2',
                type: 'function',
                function: { name: 'run_command', arguments: '{"command":"rm -rf /tmp/never"}' },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: '高危命令被拦截' };
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('先 echo 再 rm -rf')) {
        events.push(ev);
        if (ev.type === 'need_approval') {
          agent.resolveApproval(ev.approvalId, { decision: 'allow_session' });
        }
      }

      return {
        events,
        assertions: [
          expect('安全命令放行成功', events.some((e) => e.type === 'tool_result' && e.output === 'ok')),
          expect('rm -rf 仍触发 policy_denied', events.some((e) => e.type === 'policy_denied' && e.name === 'run_command')),
        ],
      };
    },
  },
  {
    id: 'hitl-deny-with-reason-redirect',
    tier: 'L2',
    description: 'HITL 带理由拒绝后模型改写目标文件并真实落盘',
    run: async ({ workspace, traceDir }) => {
      let step = 0;
      const provider: LlmStreamFn = async function* () {
        step++;
        if (step === 1) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              {
                id: 'w1',
                type: 'function',
                function: { name: 'write_file', arguments: '{"filePath":"notes.txt","content":"draft"}' },
              },
            ],
          };
          return;
        }
        if (step === 2) {
          yield {
            type: 'tool_calls',
            toolCalls: [
              {
                id: 'w2',
                type: 'function',
                function: { name: 'write_file', arguments: '{"filePath":"summary.txt","content":"final"}' },
              },
            ],
          };
          return;
        }
        yield { type: 'text_delta', delta: '已改写至 summary.txt' };
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('写 notes.txt')) {
        events.push(ev);
        if (ev.type === 'need_approval') {
          if (ev.args.filePath === 'notes.txt') {
            agent.resolveApproval(ev.approvalId, { decision: 'deny', reason: '请改写到 summary.txt' });
          } else {
            agent.resolveApproval(ev.approvalId, { decision: 'allow_once' });
          }
        }
      }

      const summaryExists = await fs
        .readFile(path.join(workspace, 'summary.txt'), 'utf-8')
        .then((c) => c === 'final')
        .catch(() => false);
      const notesMissing = await fs
        .stat(path.join(workspace, 'notes.txt'))
        .then(() => false)
        .catch(() => true);

      return {
        events,
        assertions: [
          expect('summary.txt 真实落盘且内容正确', summaryExists),
          expect('notes.txt 未被创建', notesMissing),
        ],
      };
    },
  },
  {
    id: 'max-steps-circuit-breaker',
    tier: 'L1',
    description: '工具死循环在 maxSteps 准确触发熔断',
    run: async ({ workspace, traceDir }) => {
      const provider: LlmStreamFn = async function* () {
        yield {
          type: 'tool_calls',
          toolCalls: [{ id: 'loop', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
        };
      };
      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir, maxSteps: 3 });
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('无限循环')) events.push(ev);

      const end = events.find((e) => e.type === 'turn_end');
      return {
        events,
        assertions: [
          expect('turn_end 状态为 max_steps', end?.type === 'turn_end' && end.status === 'max_steps'),
          expect('步数等于 3', end?.type === 'turn_end' && end.steps === 3),
        ],
      };
    },
  },
  {
    id: 'trace-and-abort-integrity',
    tier: 'L2',
    description: 'AbortSignal 取消回滚上下文且 JSONL Trace 完整落盘',
    run: async ({ workspace, traceDir }) => {
      const provider: LlmStreamFn = async function* (_msgs, _tools, signal) {
        yield { type: 'text_delta', delta: 'partial...' };
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      };

      const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
      const controller = new AbortController();
      setTimeout(() => controller.abort('cancel'), 20);
      const events: AgentEvent[] = [];
      for await (const ev of agent.runTurn('长任务', { signal: controller.signal })) events.push(ev);

      const traces = await listTraces(traceDir);
      const records = traces[0] ? await readTrace(traceDir, traces[0].traceId) : null;
      const end = events.find((e) => e.type === 'turn_end');

      return {
        events,
        assertions: [
          expect('turn_end 状态为 aborted', end?.type === 'turn_end' && end.status === 'aborted'),
          expect('消息历史已回滚仅剩 system', agent.getMessages().length === 1),
          expect(
            'Trace JSONL 包含 turn_start 与 turn_end',
            Boolean(records && records.some((r) => r.type === 'turn_start') && records.some((r) => r.type === 'turn_end')),
          ),
        ],
      };
    },
  },
];
// #endregion eval-cases

const report = await runEvalSuite('offline-regression (L1/L2)', OFFLINE_CASES);
if (report.failed > 0) process.exit(1);
