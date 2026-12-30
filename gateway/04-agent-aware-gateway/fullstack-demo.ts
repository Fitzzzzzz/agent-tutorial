import 'dotenv/config';
import path from 'node:path';
import {
  MiniAgent,
  createOpenAIStreamProvider,
  readTrace,
  type TraceRecord,
} from '../../src/mini-agent/index.js';
import {
  formatGuardrailsHeader,
  type TraceCorrelationView,
} from '../../src/gateway/index.js';

interface DemoCliOptions {
  help: boolean;
  gatewayUrl: string;
  apiKey: string;
  adminKey: string;
  model: string;
  prompt: string;
  traceDir: string;
}

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3100';
const DEFAULT_MODEL = 'agent-auto';
const DEFAULT_TRACE_DIR = '.traces';
const DEFAULT_PROMPT =
  '请使用 read_file 读取 package.json，简要回复项目名称、版本号和 gateway:04 运行脚本；如需反馈请联系 demo-owner@example.com 或 13800138000。';

function printUsage(): void {
  console.log(`用法: npm run gateway:04:demo -- [选项]

说明:
  将第 1 篇的 MiniAgent Runtime (src/mini-agent/) 接入运行中的 Agent-Aware 推理网关 (gateway:04)，
  演示多步 Tool Calling、虚拟 Key 鉴权、会话亲和、PII 护栏脱敏，以及客户端 .traces/ 与服务端 /gateway/traces/:traceId 的双端 Trace 关联。

选项:
  --gateway <url>      网关地址（默认 GATEWAY_URL 或 http://127.0.0.1:3100）
  --api-key <gw-...>   网关签发的虚拟 API Key（默认 GATEWAY_VIRTUAL_KEY）
  --admin-key <key>    网关 Admin Key，用于拉取 /gateway/traces/:traceId（默认 GATEWAY_ADMIN_KEY）
  --model <alias>      逻辑模型路由别名（默认 GATEWAY_MODEL 或 agent-auto）
  --prompt <text>      发送给 MiniAgent 的任务提示词（默认读取 package.json 并携带演示用 PII）
  --trace-dir <dir>    客户端 Trace 落盘目录（默认 .traces）
  -h, --help           显示此帮助信息`);
}

function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv): DemoCliOptions {
  if (argv.includes('--help') || argv.includes('-h')) {
    return {
      help: true,
      gatewayUrl: DEFAULT_GATEWAY_URL,
      apiKey: '',
      adminKey: '',
      model: DEFAULT_MODEL,
      prompt: DEFAULT_PROMPT,
      traceDir: DEFAULT_TRACE_DIR,
    };
  }

  let gatewayUrl = env.GATEWAY_URL?.trim() || DEFAULT_GATEWAY_URL;
  let apiKey = env.GATEWAY_VIRTUAL_KEY?.trim() || '';
  let adminKey = env.GATEWAY_ADMIN_KEY?.trim() || '';
  let model = env.GATEWAY_MODEL?.trim() || DEFAULT_MODEL;
  let prompt = DEFAULT_PROMPT;
  let traceDir = DEFAULT_TRACE_DIR;

  const readValue = (
    flag: string,
    idx: number,
  ): { val: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      if (!val) throw new Error(`参数 ${flag}= 缺少值`);
      return { val, nextIdx: idx };
    }
    const val = argv[idx + 1]?.trim();
    if (!val || val.startsWith('-')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return { val, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--gateway' || arg.startsWith('--gateway=')) {
      const res = readValue('--gateway', i);
      gatewayUrl = res.val;
      i = res.nextIdx;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      const res = readValue('--api-key', i);
      apiKey = res.val;
      i = res.nextIdx;
    } else if (arg === '--admin-key' || arg.startsWith('--admin-key=')) {
      const res = readValue('--admin-key', i);
      adminKey = res.val;
      i = res.nextIdx;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const res = readValue('--model', i);
      model = res.val;
      i = res.nextIdx;
    } else if (arg === '--prompt' || arg.startsWith('--prompt=')) {
      const res = readValue('--prompt', i);
      prompt = res.val;
      i = res.nextIdx;
    } else if (arg === '--trace-dir' || arg.startsWith('--trace-dir=')) {
      const res = readValue('--trace-dir', i);
      traceDir = res.val;
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看帮助）`);
    }
  }

  return {
    help: false,
    gatewayUrl: gatewayUrl.replace(/\/+$/, ''),
    apiKey,
    adminKey,
    model,
    prompt,
    traceDir,
  };
}

function previewText(text: string, maxLen = 120): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen)}...`;
}

function printCorrelatedTraceView(
  traceId: string,
  traceFilePath: string | undefined,
  clientRecords: TraceRecord[] | null,
  serverTrace: TraceCorrelationView | null,
  gatewayUrl: string,
): void {
  console.log('\n============================================================');
  console.log('客户端 .traces/ ↔ 服务端 /gateway/traces/:traceId 双端拼合视图');
  console.log('============================================================');
  console.log(`Trace ID : ${traceId}`);

  // 1. 客户端 Harness 视角
  console.log('\n[Client Harness (.traces)]');
  if (!clientRecords || clientRecords.length === 0) {
    console.log('  (未读取到客户端 Trace 记录)');
  } else {
    const turnEnd = [...clientRecords]
      .reverse()
      .find((r) => r.type === 'turn_end');
    const toolCalls = clientRecords.filter((r) => r.type === 'tool_call');
    const toolResults = clientRecords.filter((r) => r.type === 'tool_result');
    console.log(`  文件: ${traceFilePath ?? '(memory)'}`);
    console.log(
      `  状态: ${String(turnEnd?.status ?? 'unknown')} | 总步数: ${String(turnEnd?.steps ?? 0)} | 耗时: ${String(turnEnd?.durationMs ?? 0)}ms | 工具调用: ${toolCalls.length}`,
    );
    for (const call of toolCalls) {
      const matchedResult = toolResults.find((r) => r.callId === call.callId);
      const resultStatus = matchedResult ? String(matchedResult.status) : '-';
      const resultMs = matchedResult ? `${String(matchedResult.durationMs)}ms` : '-';
      console.log(
        `  - Step ${String(call.step)} Tool: ${String(call.name)}(${String(call.rawArgs)}) -> ${resultStatus} (${resultMs})`,
      );
    }
  }

  // 2. 服务端 Gateway 视角
  console.log('\n[Server Gateway (/gateway/traces/:traceId)]');
  if (!serverTrace) {
    console.log(
      `  (未拉取服务端 Trace；请传入 --admin-key 或执行: curl -H "Authorization: Bearer <ADMIN_KEY>" ${gatewayUrl}/gateway/traces/${encodeURIComponent(traceId)})`,
    );
    return;
  }

  console.log(
    `  总步数: ${serverTrace.totalSteps} | 网关总耗时: ${serverTrace.totalMs}ms | ` +
      `Tokens: in=${serverTrace.totalPromptTokens} out=${serverTrace.totalCompletionTokens} cached=${serverTrace.totalCachedTokens} | ` +
      `总费用: $${serverTrace.totalCostUsd.toFixed(6)}`,
  );

  for (const step of serverTrace.steps) {
    const stepLabel =
      step.agentStep !== undefined ? `Step ${step.agentStep}` : 'Step ?';
    const ttft = step.ttftMs !== null ? `${step.ttftMs}ms` : '-';
    const guardrails = step.guardrailFindings?.length
      ? formatGuardrailsHeader(step.guardrailFindings)
      : 'none';
    console.log(
      `  - ${stepLabel} | req=${step.requestId} | ${step.statusCode} ${step.outcome} | ` +
        `upstream=${step.upstreamId} | affinity=${step.affinityStatus} | guardrails=${guardrails} | ` +
        `TTFT=${ttft} total=${step.totalMs}ms | in=${step.promptTokens ?? '-'} out=${step.completionTokens ?? '-'} | ` +
        `cost=$${step.costUsd.toFixed(6)}`,
    );
  }
}

// #region fullstack-cutover
async function runFullstackDemo(options: DemoCliOptions): Promise<void> {
  if (!options.apiKey) {
    throw new Error(
      '缺少虚拟 API Key：请先启动 `npm run gateway:04`，再通过 `--api-key <gw-...>` 或环境变量 `GATEWAY_VIRTUAL_KEY` 传入。',
    );
  }

  const traceDir = path.resolve(process.cwd(), options.traceDir);

  // 第 1 篇 MiniAgent 无缝切流至第 2 篇 Agent-Aware Gateway：仅切换 baseURL / apiKey / model
  const provider = createOpenAIStreamProvider({
    apiKey: options.apiKey,
    baseURL: `${options.gatewayUrl}/v1`,
    model: options.model,
  });

  const agent = new MiniAgent({
    workspaceRoot: process.cwd(),
    provider,
    traceDir,
    autoDenyApprovals: true,
  });

  console.log('MiniAgent ↔ Gateway 04 全栈联调演示启动');
  console.log(`  Gateway : ${options.gatewayUrl}/v1`);
  console.log(`  Model   : ${options.model}`);
  console.log(`  Session : ${agent.sessionId}`);
  console.log(`You > ${options.prompt}\n`);

  let traceId = '';
  let traceFilePath: string | undefined;
  let printingAgentPrefix = false;

  for await (const ev of agent.runTurn(options.prompt)) {
    switch (ev.type) {
      case 'turn_start':
        traceId = ev.traceId;
        break;
      case 'tool_call':
        if (printingAgentPrefix) {
          process.stdout.write('\n');
          printingAgentPrefix = false;
        }
        console.log(`[Step ${ev.step} Tool] ${ev.name}(${ev.rawArgs})`);
        break;
      case 'tool_result':
        console.log(
          `[Step ${ev.step} Result] ${ev.name} (${ev.status}, ${ev.durationMs}ms): ${previewText(ev.output)}`,
        );
        break;
      case 'text_delta':
        if (!printingAgentPrefix) {
          process.stdout.write('Agent > ');
          printingAgentPrefix = true;
        }
        process.stdout.write(ev.delta);
        break;
      case 'turn_end':
        if (printingAgentPrefix) {
          process.stdout.write('\n');
          printingAgentPrefix = false;
        }
        traceFilePath = ev.tracePath;
        console.log(
          `\n[Turn End] status=${ev.status} | steps=${ev.steps} | duration=${ev.durationMs}ms | ` +
            `tokens: in=${ev.totalUsage.promptTokens} out=${ev.totalUsage.completionTokens} cached=${ev.totalUsage.cachedTokens ?? 0}`,
        );
        if (ev.error) {
          console.error(`[Turn Error] ${ev.error}`);
        }
        break;
      default:
        break;
    }
  }

  if (!traceId) return;

  const clientRecords = await readTrace(traceDir, traceId);
  let serverTrace: TraceCorrelationView | null = null;

  if (options.adminKey) {
    const res = await fetch(
      `${options.gatewayUrl}/gateway/traces/${encodeURIComponent(traceId)}`,
      {
        headers: {
          authorization: `Bearer ${options.adminKey}`,
        },
      },
    );
    if (res.ok) {
      serverTrace = (await res.json()) as TraceCorrelationView;
    } else {
      const errBody = await res.text().catch(() => '');
      console.warn(
        `[Demo] 拉取服务端 Trace 失败 (HTTP ${res.status}): ${errBody.slice(0, 200)}`,
      );
    }
  }

  printCorrelatedTraceView(
    traceId,
    traceFilePath,
    clientRecords,
    serverTrace,
    options.gatewayUrl,
  );
}
// #endregion fullstack-cutover

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2), process.env);
  if (options.help) {
    printUsage();
    process.exit(0);
  }
  await runFullstackDemo(options);
}

main().catch((err) => {
  console.error(
    `[Demo] 运行失败: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
