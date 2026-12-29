import 'dotenv/config';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import {
  compactMessages,
  estimateMessagesTokens,
} from './context.js';
import {
  appendRecord,
  createSessionId,
  initSession,
  listSessions,
  loadSessionMessages,
  type Message,
} from './session.js';
import { executeTool, toolDefinitions } from './tools.js';

type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';
const MAX_STEPS = 10;

// 可通过环境变量调低预算（例如 CONTEXT_MAX_TOKENS=2000）来快速体验自动压缩
const CONTEXT_MAX_TOKENS = Number(process.env.CONTEXT_MAX_TOKENS || 12000);
const COMPACT_TRIGGER_RATIO = 0.8;
const KEEP_RECENT_TURNS = 2;

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });

// #region static-system-prompt
/**
 * Prompt Cache 友好原则：
 * 保持 System Prompt 完全静态稳定（不要把每次变化的时间戳、随机 ID 塞进这里），
 * 这样多轮对话共享同一前缀，更容易命中模型服务端的 KV Cache，降低延迟与费用。
 */
const STATIC_SYSTEM_PROMPT = [
  '你是一个运行在本地终端的迷你工程 Agent（Stage 03）。',
  '当用户询问本地项目文件、目录结构或命令结果时，请主动调用工具获取真实信息，不要猜测。',
  '如果上下文中包含 [早期对话上下文摘要]，请将其作为可信的历史背景继续衔接对话。',
  '回答请保持简洁准确。',
].join('\n');
// #endregion static-system-prompt

interface UsageInfo {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
  usage?: UsageInfo;
}

async function callLLMWithStream(messages: Message[]): Promise<StreamResult> {
  const stream = await client.chat.completions.create({
    model,
    messages,
    tools: toolDefinitions,
    stream: true,
    stream_options: { include_usage: true },
  });

  let content = '';
  let printedPrefix = false;
  let usage: UsageInfo | undefined;
  const toolCallMap = new Map<
    number,
    { id: string; type: 'function'; function: { name: string; arguments: string } }
  >();

  for await (const chunk of stream) {
    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
      };
    }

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

  if (printedPrefix) {
    process.stdout.write('\n');
  }

  const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);

  return { content, toolCalls, usage };
}

// #region maybe-compact
async function maybeCompact(
  sessionId: string,
  messages: Message[],
  force = false,
): Promise<Message[]> {
  const estimated = estimateMessagesTokens(messages);
  const triggerThreshold = Math.floor(CONTEXT_MAX_TOKENS * COMPACT_TRIGGER_RATIO);

  if (!force && estimated < triggerThreshold) {
    return messages;
  }

  console.log(
    `\n[Compaction] 触发上下文压缩（当前估算 ${estimated} tokens / 阈值 ${triggerThreshold}）...`,
  );
  const result = await compactMessages(client, model, messages, KEEP_RECENT_TURNS);

  if (!result.compacted || !result.summary || !result.keptMessages) {
    console.log('[Compaction] 可压缩的早期轮次不足，跳过本次压缩。\n');
    return messages;
  }

  // 把压缩检查点追加写入 JSONL（原始日志不删除，恢复时从最新检查点重建）
  await appendRecord(sessionId, {
    type: 'compaction',
    ts: new Date().toISOString(),
    summary: result.summary,
    compactedMessages: result.compactedCount ?? 0,
    keptMessages: result.keptMessages,
  });

  console.log(
    `[Compaction] 完成！压缩 ${result.compactedCount} 条早期消息，估算 Token：${result.tokensBefore} -> ${result.tokensAfter}\n`,
  );
  return result.newMessages;
}
// #endregion maybe-compact

// #region agent-turn
async function runAgentTurn(
  sessionId: string,
  messages: Message[],
  onUsage: (u: UsageInfo) => void,
): Promise<Message[]> {
  let currentMessages = messages;

  for (let step = 1; step <= MAX_STEPS; step++) {
    // 每步调用 LLM 前检查上下文预算，超阈值自动触发压缩
    currentMessages = await maybeCompact(sessionId, currentMessages);

    const { content, toolCalls, usage } = await callLLMWithStream(currentMessages);
    if (usage) onUsage(usage);

    if (toolCalls.length === 0) {
      const assistantMsg: Message = { role: 'assistant', content };
      currentMessages.push(assistantMsg);
      await appendRecord(sessionId, {
        type: 'message',
        ts: new Date().toISOString(),
        message: assistantMsg,
      });
      return currentMessages;
    }

    const assistantToolMsg: Message = {
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls,
    };
    currentMessages.push(assistantToolMsg);
    await appendRecord(sessionId, {
      type: 'message',
      ts: new Date().toISOString(),
      message: assistantToolMsg,
    });

    for (const tc of toolCalls) {
      const { name, arguments: rawArgs } = tc.function;
      console.log(`  [Step ${step} Tool] ${name}(${rawArgs})`);

      const result = await executeTool(name, rawArgs);
      const preview = result.replace(/\s+/g, ' ').slice(0, 120);
      console.log(`  [Step ${step} Result] ${preview}${result.length > 120 ? '...' : ''}`);

      const toolMsg: Message = {
        role: 'tool',
        tool_call_id: tc.id,
        content: result,
      };
      currentMessages.push(toolMsg);
      await appendRecord(sessionId, {
        type: 'message',
        ts: new Date().toISOString(),
        message: toolMsg,
      });
    }
  }

  console.log(`\n[熔断] 已达到单轮最大步数上限 (${MAX_STEPS})，停止继续循环。\n`);
  return currentMessages;
}
// #endregion agent-turn

function parseArgs(argv: string[]): { resume?: string; list: boolean } {
  let resume: string | undefined;
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--list') {
      list = true;
    } else if (argv[i] === '--resume') {
      resume = argv[i + 1] || 'latest';
      i++;
    }
  }
  return { resume, list };
}

async function printSessions(): Promise<void> {
  const sessions = await listSessions();
  if (sessions.length === 0) {
    console.log('暂无历史会话（目录 .sessions/ 为空）。');
    return;
  }
  console.log('已保存的会话：');
  for (const s of sessions) {
    console.log(`  - ${s.sessionId}  (${s.model}, ${s.recordCount} 条记录, ${s.createdAt})`);
  }
}

async function main() {
  const { resume, list } = parseArgs(process.argv.slice(2));
  if (list) {
    await printSessions();
    return;
  }

  let sessionId: string;
  let messages: Message[];

  if (resume) {
    if (resume === 'latest') {
      const sessions = await listSessions();
      if (sessions.length === 0) {
        console.error('没有可恢复的历史会话。');
        process.exit(1);
      }
      sessionId = sessions[0].sessionId;
    } else {
      sessionId = resume;
    }
    messages = await loadSessionMessages(sessionId, STATIC_SYSTEM_PROMPT);
    console.log(`已恢复会话：${sessionId}（当前活跃上下文 ${messages.length} 条消息）`);
  } else {
    sessionId = createSessionId();
    await initSession(sessionId, model);
    messages = [{ role: 'system', content: STATIC_SYSTEM_PROMPT }];
    console.log(`已创建新会话：${sessionId}`);
  }

  let lastUsage: UsageInfo | undefined;
  const rl = readline.createInterface({ input, output });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });

  console.log(
    `Stage 03 Agent 已启动（model: ${model}，上下文预算: ${CONTEXT_MAX_TOKENS} tokens）`,
  );
  console.log('内置命令：/status 查看预算 | /compact 手动压缩 | /sessions 列出会话 | exit 退出\n');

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

      if (userInput === '/status') {
        const est = estimateMessagesTokens(messages);
        const pct = ((est / CONTEXT_MAX_TOKENS) * 100).toFixed(1);
        console.log(
          [
            `  Session: ${sessionId}`,
            `  活跃消息数: ${messages.length} 条`,
            `  估算 Token: ${est} / ${CONTEXT_MAX_TOKENS} (${pct}%)`,
            lastUsage
              ? `  上次 API 实测: prompt=${lastUsage.promptTokens}, completion=${lastUsage.completionTokens}${lastUsage.cachedTokens !== undefined ? `, cached=${lastUsage.cachedTokens}` : ''}`
              : '  上次 API 实测: (暂无)',
          ].join('\n'),
        );
        console.log();
        continue;
      }

      if (userInput === '/compact') {
        messages = await maybeCompact(sessionId, messages, true);
        continue;
      }

      if (userInput === '/sessions') {
        await printSessions();
        console.log();
        continue;
      }

      const userMsg: Message = { role: 'user', content: userInput };
      messages.push(userMsg);
      await appendRecord(sessionId, {
        type: 'message',
        ts: new Date().toISOString(),
        message: userMsg,
      });

      messages = await runAgentTurn(sessionId, messages, (u) => {
        lastUsage = u;
      });
      console.log();
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('运行失败:', err);
  process.exit(1);
});
