import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import type { ApprovalHandler, ApprovalRequest, ToolRegistry } from './registry.js';
import { PolicyEngine } from './security.js';
import { createDefaultRegistry } from './tools.js';

type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';
const MAX_STEPS = 10;

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });

const SYSTEM_PROMPT = [
  '你是一个运行在受限工作区内的迷你工程 Agent（Stage 04）。',
  '当用户要求查看目录、读写文件或执行命令时，请调用已注册的工具完成任务，不要凭空编造结果。',
  '当工具调用被安全策略拒绝（Denied by policy）或被用户拒绝（Denied by user）时，请尊重该决策；若用户给出了替代建议或原因，请据此调整方案。',
  '回答保持简洁准确。',
].join('\n');

function parseWorkspaceArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace') {
      const next = argv[i + 1];
      if (!next || !next.trim()) {
        throw new Error('参数 --workspace 缺少目录路径，用法：--workspace <dir> 或 --workspace=<dir>');
      }
      return path.resolve(next);
    }
    if (arg.startsWith('--workspace=')) {
      const val = arg.slice('--workspace='.length);
      if (!val.trim()) {
        throw new Error('参数 --workspace= 缺少目录路径，用法：--workspace <dir> 或 --workspace=<dir>');
      }
      return path.resolve(val);
    }
  }
  return process.cwd();
}

async function resolveWorkspaceDir(rawWorkspace: string): Promise<string> {
  let workspaceRoot: string;
  try {
    workspaceRoot = await fs.realpath(rawWorkspace);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`无法访问工作区路径 "${rawWorkspace}"：${msg}`);
  }
  const stat = await fs.stat(workspaceRoot);
  if (!stat.isDirectory()) {
    throw new Error(`工作区路径 "${workspaceRoot}" 不是目录，请指定一个有效目录。`);
  }
  return workspaceRoot;
}

function formatArgsForApproval(req: ApprovalRequest): string {
  if (req.toolName === 'write_file' && typeof req.args.content === 'string') {
    const content = req.args.content;
    const preview =
      content.length > 300
        ? `${content.slice(0, 300)}\n... (共 ${content.length} 字符)`
        : content;
    return `filePath=${String(req.args.filePath)}\n  内容预览:\n${preview
      .split('\n')
      .map((line) => `    | ${line}`)
      .join('\n')}`;
  }
  return JSON.stringify(req.args);
}

// #region hitl-approval
/**
 * CLI 侧的 Human-in-the-loop 审批适配器：
 * 注入给 ToolRegistry，在命中 ask 策略时挂起当前协程，等待终端用户决策后再恢复执行。
 */
function createCliApprovalHandler(rl: readline.Interface): ApprovalHandler {
  return async (req) => {
    console.log(`\n  [Approval] 工具 "${req.toolName}" 请求人工确认`);
    console.log(`  [Approval] 原因: ${req.reason}`);
    console.log(`  [Approval] 参数: ${formatArgsForApproval(req)}`);

    let answer = '';
    try {
      answer = (
        await rl.question('  [Approval] 允许执行？(y=本次 / a=本会话始终允许 / n [理由]=拒绝) > ')
      ).trim();
    } catch {
      return { decision: 'deny', reason: '终端输入流已关闭' };
    }

    const lower = answer.toLowerCase();
    if (lower === 'y' || lower === 'yes') {
      console.log('  [Approval] 已放行（仅本次）');
      return { decision: 'allow_once' };
    }
    if (lower === 'a' || lower === 'always') {
      console.log(`  [Approval] 已放行（本会话始终允许 ${req.toolName}，高危策略仍生效）`);
      return { decision: 'allow_session' };
    }

    // Fail-Closed：空输入或其他未知输入一律视为拒绝；支持 "n 不要改原文件" / "no reason" 透传理由给模型
    const reason = /^(?:n|no)\s+/i.test(answer)
      ? answer.replace(/^(?:n|no)\s+/i, '').trim()
      : lower === 'n' || lower === 'no' || lower === ''
        ? undefined
        : answer;
    console.log(`  [Approval] 已拒绝${reason ? `（理由：${reason}）` : ''}`);
    return { decision: 'deny', reason };
  };
}
// #endregion hitl-approval

async function callLLMWithStream(
  messages: Message[],
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
): Promise<{ content: string; toolCalls: ToolCall[] }> {
  const stream = await client.chat.completions.create({
    model,
    messages,
    tools,
    stream: true,
  });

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
}

// #region agent-turn
async function runAgentTurn(
  messages: Message[],
  registry: ToolRegistry,
  onApproval: ApprovalHandler,
): Promise<void> {
  const openAITools = registry.toOpenAITools();

  for (let step = 1; step <= MAX_STEPS; step++) {
    const { content, toolCalls } = await callLLMWithStream(messages, openAITools);

    if (toolCalls.length === 0) {
      messages.push({ role: 'assistant', content });
      return;
    }

    messages.push({
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const { name, arguments: rawArgs } = tc.function;
      const compactArgs = rawArgs.replace(/\s+/g, ' ');
      const argsPreview =
        compactArgs.length > 200 ? `${compactArgs.slice(0, 200)}...` : compactArgs;
      console.log(`  [Step ${step} Tool] ${name}(${argsPreview})`);

      const result = await registry.execute(name, rawArgs, onApproval);

      if (result.status === 'policy_denied') {
        console.log(`  [Policy] 已阻断：${result.policyReason}`);
      }

      const normalized = result.output.replace(/\s+/g, ' ');
      const preview = normalized.slice(0, 140);
      console.log(
        `  [Step ${step} Result] ${preview}${normalized.length > 140 ? '...' : ''}`,
      );

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: result.output,
      });
    }
  }

  console.log(`\n[熔断] 已达到单轮最大步数上限 (${MAX_STEPS})，停止继续循环。\n`);
}
// #endregion agent-turn

async function main() {
  const rawWorkspace = parseWorkspaceArg(process.argv.slice(2));
  const workspaceRoot = await resolveWorkspaceDir(rawWorkspace);

  const policy = new PolicyEngine(workspaceRoot);
  const registry = createDefaultRegistry(policy, workspaceRoot);
  const messages: Message[] = [{ role: 'system', content: SYSTEM_PROMPT }];

  const rl = readline.createInterface({ input, output });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });

  const onApproval = createCliApprovalHandler(rl);

  console.log(`Stage 04 Agent 已启动（model: ${model}）`);
  console.log(`受限工作区：${workspaceRoot}`);
  console.log('内置命令：/tools 查看工具 | /permissions 查看权限 | /reset-permissions 重置放行 | exit 退出\n');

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

      if (userInput === '/tools') {
        for (const t of registry.list()) {
          console.log(`  - ${t.name.padEnd(12)} [${t.defaultPermission.padEnd(4)}] ${t.description}`);
        }
        console.log();
        continue;
      }

      if (userInput === '/permissions') {
        const grants = policy.listSessionGrants();
        console.log(
          [
            `  Workspace: ${workspaceRoot}`,
            `  本会话已放行工具: ${grants.length > 0 ? grants.join(', ') : '(无)'}`,
            '  硬拒绝规则: 高危 Shell 命令 (rm -rf / sudo / pipe-sh / git force) & 敏感路径 (.env / .git)',
          ].join('\n'),
        );
        console.log();
        continue;
      }

      if (userInput === '/reset-permissions') {
        policy.resetSessionGrants();
        console.log('  [Policy] 已重置本会话授权，所有 ask 工具将重新触发审批。\n');
        continue;
      }

      const prevLen = messages.length;
      messages.push({ role: 'user', content: userInput });
      try {
        await runAgentTurn(messages, registry, onApproval);
      } catch (err) {
        messages.length = prevLen;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n[Error] 本轮执行失败：${msg}（已回滚本轮消息，可重试）`);
      }
      console.log();
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`运行失败: ${msg}`);
  process.exit(1);
});
