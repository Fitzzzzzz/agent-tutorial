import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  createOpenAIStreamProvider,
  listTraces,
  MiniAgent,
  type ApprovalDecision,
} from '../../src/mini-agent/index.js';

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

function parseArgs(argv: string[]): { workspace: string; traceDir: string } {
  let workspace = process.cwd();
  let traceDir = path.resolve(process.cwd(), '.traces');

  const readVal = (flag: string, idx: number) => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      if (!val) throw new Error(`参数 ${flag}= 缺少值`);
      return { val, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (!next || next.startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return { val: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const res = readVal('--workspace', i);
      workspace = path.resolve(res.val);
      i = res.nextIdx;
    } else if (arg === '--trace-dir' || arg.startsWith('--trace-dir=')) {
      const res = readVal('--trace-dir', i);
      traceDir = path.resolve(res.val);
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { workspace, traceDir };
}

async function promptApproval(
  rl: readline.Interface,
  name: string,
  args: Record<string, unknown>,
  reason: string,
): Promise<ApprovalDecision> {
  console.log(`\n  [Approval] 工具 "${name}" 请求人工确认`);
  console.log(`  [Approval] 原因: ${reason}`);
  console.log(`  [Approval] 参数: ${JSON.stringify(args).slice(0, 240)}`);

  let answer = '';
  try {
    answer = (
      await rl.question('  [Approval] 允许执行？(y=本次 / a=本会话始终允许 / n [理由]=拒绝) > ')
    ).trim();
  } catch {
    return { decision: 'deny', reason: '终端输入流已关闭' };
  }

  const lower = answer.toLowerCase();
  if (lower === 'y' || lower === 'yes') return { decision: 'allow_once' };
  if (lower === 'a' || lower === 'always') return { decision: 'allow_session' };
  const stripped = answer.replace(/^(?:n|no)\s+/i, '').trim();
  const denyReason =
    lower === 'n' || lower === 'no' || lower === '' ? undefined : stripped || undefined;
  return { decision: 'deny', reason: denyReason };
}

// #region cli-consumer
/**
 * CLI 客户端：纯粹消费 MiniAgent.runTurn() 吐出的 AgentEvent 异步流，
 * 零业务逻辑，仅负责终端渲染与审批输入回传。
 */
async function consumeTurnInCli(
  agent: MiniAgent,
  userInput: string,
  rl: readline.Interface,
  signal: AbortSignal,
): Promise<void> {
  let printedPrefix = false;

  for await (const ev of agent.runTurn(userInput, { signal })) {
    switch (ev.type) {
      case 'text_delta':
        if (!printedPrefix) {
          process.stdout.write('Agent > ');
          printedPrefix = true;
        }
        process.stdout.write(ev.delta);
        break;

      case 'tool_call':
        if (printedPrefix) {
          process.stdout.write('\n');
          printedPrefix = false;
        }
        console.log(`  [Step ${ev.step} Tool] ${ev.name}(${ev.rawArgs.slice(0, 140)})`);
        break;

      case 'policy_denied':
        console.log(`  [Policy] 已阻断：${ev.reason}`);
        break;

      case 'need_approval': {
        const decision = await promptApproval(rl, ev.name, ev.args, ev.reason);
        agent.resolveApproval(ev.approvalId, decision);
        break;
      }

      case 'tool_result': {
        const preview = ev.output.replace(/\s+/g, ' ').slice(0, 120);
        console.log(
          `  [Step ${ev.step} Result] (${ev.durationMs}ms) ${preview}${ev.output.length > 120 ? '...' : ''}`,
        );
        break;
      }

      case 'turn_end':
        if (printedPrefix) process.stdout.write('\n');
        console.log(
          `[Trace] status=${ev.status} | steps=${ev.steps} | ${ev.durationMs}ms | tokens=${ev.totalUsage.promptTokens}in/${ev.totalUsage.completionTokens}out${ev.tracePath ? ` | ${path.basename(ev.tracePath)}` : ''}`,
        );
        if (ev.error) {
          console.error(`[Error] ${ev.error}`);
        }
        break;
    }
  }
}
// #endregion cli-consumer

async function main() {
  const { workspace, traceDir } = parseArgs(process.argv.slice(2));
  const workspaceRoot = await fs.realpath(workspace);
  const stat = await fs.stat(workspaceRoot);
  if (!stat.isDirectory()) throw new Error(`工作区路径 "${workspace}" 不是目录`);

  const provider = createOpenAIStreamProvider({ apiKey: apiKey!, baseURL, model });
  const agent = new MiniAgent({ workspaceRoot, provider, traceDir });

  const rl = readline.createInterface({ input, output });
  let closed = false;
  let activeTurn: AbortController | null = null;

  rl.on('close', () => {
    closed = true;
  });

  const onSigint = () => {
    if (activeTurn && !activeTurn.signal.aborted) {
      console.log('\n[Trace] 收到中断信号，正在取消本轮执行...');
      activeTurn.abort('用户手动取消');
      return;
    }
    rl.close();
  };
  process.on('SIGINT', onSigint);
  rl.on('SIGINT', onSigint);

  console.log(`Stage 07 CLI Agent 已启动（model: ${model}，基于 src/mini-agent SDK）`);
  console.log(`受限工作区：${workspaceRoot}`);
  console.log('内置命令：/trace 查看历史轨迹 | /permissions 查看权限 | /reset-permissions 重置 | exit 退出\n');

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

      if (userInput === '/trace') {
        const traces = await listTraces(traceDir, 8);
        console.log(`  Trace 目录: ${traceDir}`);
        if (traces.length === 0) {
          console.log('  (暂无 Trace 记录)\n');
        } else {
          for (const t of traces) {
            console.log(
              `  - ${t.traceId} [${t.status}] ${t.steps} steps, ${t.durationMs}ms, ${t.totalUsage.promptTokens}in/${t.totalUsage.completionTokens}out — "${t.userInput.slice(0, 40)}"`,
            );
          }
          console.log();
        }
        continue;
      }

      if (userInput === '/permissions') {
        const grants = agent.policy.listSessionGrants();
        console.log(`  Workspace: ${workspaceRoot}`);
        console.log(`  本会话已放行工具: ${grants.length > 0 ? grants.join(', ') : '(无)'}\n`);
        continue;
      }

      if (userInput === '/reset-permissions') {
        agent.policy.resetSessionGrants();
        console.log('  [Policy] 已重置本会话放行授权。\n');
        continue;
      }

      activeTurn = new AbortController();
      try {
        await consumeTurnInCli(agent, userInput, rl, activeTurn.signal);
      } finally {
        activeTurn = null;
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
