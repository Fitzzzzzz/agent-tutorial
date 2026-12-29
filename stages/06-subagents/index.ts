import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import {
  SUBAGENT_ROLES,
  SubagentOrchestrator,
  type SubagentLifecycleEvent,
} from './orchestrator.js';
import { runAgentLoop, type LlmCallFn, type Message, type ToolCall } from './runner.js';

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';
const ROOT_MAX_STEPS = 10;

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });

const ROOT_SYSTEM_PROMPT = [
  '你是负责任务规划与汇总的主 Agent（Stage 06）。',
  '当用户提出跨多个目录/模块调研、对比分析或代码审查任务时，请主动在同一轮并发调用多个 spawn_subagent，把独立探索工作委派给只读子 Agent（researcher / reviewer），避免在主上下文中直接读取大量原始源码。',
  '等待所有子 Agent 返回精炼结论后，由你综合、对比并输出清晰准确的最终答案。',
  '回答保持简洁有条理。',
].join('\n');

interface CliOptions {
  workspace: string;
  maxDepth: number;
  maxConcurrency: number;
}

function parseIntInRange(flag: string, raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${flag} 必须为 ${min}..${max} 之间的整数，收到 "${raw}"`);
  }
  return n;
}

function parseCliArgs(argv: string[]): CliOptions {
  let workspace = process.cwd();
  let maxDepth = 2;
  let maxConcurrency = 3;

  const readValue = (flag: string, idx: number): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).trim();
      if (!value) throw new Error(`参数 ${flag}= 缺少值`);
      return { value, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (!next || next.startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const res = readValue('--workspace', i);
      workspace = path.resolve(res.value);
      i = res.nextIdx;
    } else if (arg === '--max-depth' || arg.startsWith('--max-depth=')) {
      const res = readValue('--max-depth', i);
      maxDepth = parseIntInRange('--max-depth', res.value, 1, 3);
      i = res.nextIdx;
    } else if (arg === '--max-concurrency' || arg.startsWith('--max-concurrency=')) {
      const res = readValue('--max-concurrency', i);
      maxConcurrency = parseIntInRange('--max-concurrency', res.value, 1, 6);
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return { workspace, maxDepth, maxConcurrency };
}

async function resolveWorkspaceDir(rawDir: string): Promise<string> {
  const realDir = await fs.realpath(rawDir);
  const stat = await fs.stat(realDir);
  if (!stat.isDirectory()) {
    throw new Error(`工作区路径 "${rawDir}" 不是目录`);
  }
  return realDir;
}

/**
 * 主 Agent 流式模型适配器（支持 AbortSignal 实时中断流）。
 */
const rootStreamLlmCall: LlmCallFn = async (messages, tools, signal) => {
  const stream = await client.chat.completions.create(
    {
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      stream: true,
    },
    { signal },
  );

  let content = '';
  let printedPrefix = false;
  const toolCallMap = new Map<
    number,
    { id: string; type: 'function'; function: { name: string; arguments: string } }
  >();

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      if (!printedPrefix) {
        process.stdout.write('Agent > ');
        printedPrefix = true;
      }
      process.stdout.write(delta.content);
      content += delta.content;
    }

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        let entry = toolCallMap.get(tc.index);
        if (!entry) {
          entry = {
            id: tc.id ?? '',
            type: 'function',
            function: { name: '', arguments: '' },
          };
          toolCallMap.set(tc.index, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
      }
    }
  }

  if (printedPrefix) process.stdout.write('\n');

  const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);

  return { content, toolCalls };
};

/**
 * 子 Agent 非流式模型适配器：
 * 避免多个并发子 Agent 的输出在终端交错刷屏，同时同样透传 AbortSignal。
 */
const subagentLlmCall: LlmCallFn = async (messages, tools, signal) => {
  const response = await client.chat.completions.create(
    {
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
    },
    { signal },
  );

  const msg = response.choices[0]?.message;
  return {
    content: msg?.content ?? '',
    toolCalls: msg?.tool_calls ?? [],
  };
};

// #region subagent-cli
function printSubagentEvent(ev: SubagentLifecycleEvent): void {
  const indent = '  '.repeat(ev.depth);
  if (ev.type === 'start') {
    const compact = ev.task.replace(/\s+/g, ' ');
    const preview = compact.slice(0, 80);
    console.log(
      `${indent}[Subagent #${ev.id}] 启动 role=${ev.role} depth=${ev.depth} task="${preview}${compact.length > 80 ? '...' : ''}"`,
    );
  } else if (ev.type === 'tool') {
    const compactArgs = ev.rawArgs.replace(/\s+/g, ' ');
    const argsPreview = compactArgs.slice(0, 90);
    console.log(
      `${indent}[Subagent #${ev.id}] 调用 ${ev.name}(${argsPreview}${compactArgs.length > 90 ? '...' : ''})`,
    );
  } else {
    const sec = (ev.durationMs / 1000).toFixed(1);
    const label =
      ev.status === 'completed'
        ? '完成'
        : ev.status === 'timed_out'
          ? '超时中止'
          : ev.status === 'max_steps'
            ? '步数熔断'
            : '已取消';
    console.log(
      `${indent}[Subagent #${ev.id}] ${label} (${ev.steps} steps, ${sec}s, 内部消化 ${ev.internalChars} 字符 -> 回传 ${ev.returnedChars} 字符)`,
    );
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const workspaceRoot = await resolveWorkspaceDir(opts.workspace);

  const orchestrator = new SubagentOrchestrator({
    workspaceRoot,
    llmCall: subagentLlmCall,
    maxDepth: opts.maxDepth,
    maxConcurrency: opts.maxConcurrency,
    onLifecycle: printSubagentEvent,
  });

  const rootTools = orchestrator.buildToolsForRoot();
  const messages: Message[] = [{ role: 'system', content: ROOT_SYSTEM_PROMPT }];

  const rl = readline.createInterface({ input, output });
  let closed = false;
  let activeTurnController: AbortController | null = null;

  rl.on('close', () => {
    closed = true;
  });

  // 运行中按 Ctrl+C：广播取消信号级联终止所有在途子 Agent，而不是直接杀进程
  const onSigint = () => {
    if (activeTurnController && !activeTurnController.signal.aborted) {
      console.log('\n[Subagent] 收到中断信号，正在向所有在途子 Agent 广播取消...');
      activeTurnController.abort('用户手动取消');
      return;
    }
    rl.close();
  };
  process.on('SIGINT', onSigint);
  rl.on('SIGINT', onSigint);

  console.log(
    `Stage 06 Agent 已启动（model: ${model}，maxDepth: ${opts.maxDepth}，maxConcurrency: ${opts.maxConcurrency}）`,
  );
  console.log(`受限工作区：${workspaceRoot}`);
  console.log(
    '内置命令：/roles 查看子 Agent 角色 | /stats 查看隔离统计 | exit 退出（运行中 Ctrl+C 级联取消）\n',
  );

  try {
    while (!closed) {
      let userInput: string;
      try {
        userInput = (await rl.question('You > ')).trim();
      } catch {
        break;
      }
      if (!userInput) continue;
      if (userInput === 'exit' || userInput === 'quit') break;

      if (userInput === '/roles') {
        for (const r of Object.values(SUBAGENT_ROLES)) {
          const badge = r.allowDelegate ? '[可委派]' : '[只读]  ';
          console.log(`  - ${r.name.padEnd(12)} ${badge} ${r.description}`);
        }
        console.log();
        continue;
      }

      if (userInput === '/stats') {
        const s = orchestrator.getStats();
        const ratio =
          s.totalInternalChars > 0
            ? `${((1 - s.totalReturnedChars / s.totalInternalChars) * 100).toFixed(1)}% 噪声已隔离`
            : '(暂无数据)';
        console.log(
          [
            `  累计派发: ${s.totalRuns} 次（成功 ${s.completedRuns} / 超时 ${s.timedOutRuns} / 取消 ${s.abortedRuns} / 熔断 ${s.maxStepsRuns}）`,
            `  角色分布: researcher=${s.byRole.researcher}, reviewer=${s.byRole.reviewer}, coordinator=${s.byRole.coordinator}`,
            `  内部消化: ${s.totalInternalChars} 字符`,
            `  主上下文回传: ${s.totalReturnedChars} 字符`,
            `  上下文隔离收益: ${ratio}`,
          ].join('\n'),
        );
        console.log();
        continue;
      }

      const prevLen = messages.length;
      messages.push({ role: 'user', content: userInput });
      activeTurnController = new AbortController();

      try {
        const result = await runAgentLoop({
          messages,
          tools: rootTools,
          workspaceRoot,
          llmCall: rootStreamLlmCall,
          maxSteps: ROOT_MAX_STEPS,
          maxConcurrency: opts.maxConcurrency,
          signal: activeTurnController.signal,
          onEvent: (ev) => {
            if (ev.type === 'tool_start') {
              const compactArgs = ev.rawArgs.replace(/\s+/g, ' ');
              const argsPreview = compactArgs.slice(0, 140);
              console.log(
                `  [Step ${ev.step} Tool] ${ev.name}(${argsPreview}${compactArgs.length > 140 ? '...' : ''})`,
              );
            } else {
              const firstLine = ev.result.split('\n')[0].slice(0, 140);
              console.log(
                `  [Step ${ev.step} Result] ${firstLine}${ev.result.length > firstLine.length ? '...' : ''}`,
              );
            }
          },
        });

        if (result.status === 'aborted') {
          messages.length = prevLen;
          console.log('[Subagent] 本轮任务已取消并回滚上下文，可继续输入新问题。');
        } else if (result.status === 'max_steps') {
          console.log(`\n[熔断] 已达到主 Agent 单轮最大步数上限 (${ROOT_MAX_STEPS})。`);
        }
      } catch (err) {
        messages.length = prevLen;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n[Error] 本轮执行失败：${msg}（已回滚本轮消息，可重试）`);
      } finally {
        activeTurnController = null;
      }
      console.log();
    }
  } finally {
    process.off('SIGINT', onSigint);
    rl.close();
  }
}

main().catch((err) => {
  console.error('运行失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
// #endregion subagent-cli
