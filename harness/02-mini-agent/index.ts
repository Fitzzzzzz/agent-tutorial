import 'dotenv/config';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import { executeTool, toolDefinitions } from './tools.js';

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

// #region stream-with-tools
interface StreamResult {
  content: string;
  toolCalls: ToolCall[];
}

/**
 * 流式调用 LLM，同时实时打印文本，并在内存中按 index 拼接碎片化的 tool_calls
 */
async function callLLMWithStream(messages: Message[]): Promise<StreamResult> {
  const stream = await client.chat.completions.create({
    model,
    messages,
    tools: toolDefinitions,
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

    // 1. 普通文本增量直接输出到终端
    if (delta.content) {
      if (!printedPrefix) {
        process.stdout.write('Agent > ');
        printedPrefix = true;
      }
      process.stdout.write(delta.content);
      content += delta.content;
    }

    // 2. tool_calls 在流式响应中会按 index 分片到达，需逐步累积拼接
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

  return { content, toolCalls };
}
// #endregion stream-with-tools

// #region agent-loop
/**
 * Agent 核心闭环：LLM 决策 -> 执行工具 -> 结果回喂 -> 继续推理，直到无需调用工具或触达步数上限
 */
async function runAgentTurn(messages: Message[]): Promise<void> {
  for (let step = 1; step <= MAX_STEPS; step++) {
    const { content, toolCalls } = await callLLMWithStream(messages);

    // 情况 A：模型没有请求任何工具 -> 本轮任务完成，退出循环
    if (toolCalls.length === 0) {
      messages.push({ role: 'assistant', content });
      return;
    }

    // 情况 B：模型请求调用工具 -> 先记录 assistant 的 tool_calls 意图
    messages.push({
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls,
    });

    // 依次执行工具，并把每个结果以 role: "tool" 关联对应的 tool_call_id 写回历史
    for (const tc of toolCalls) {
      const { name, arguments: rawArgs } = tc.function;
      console.log(`  [Step ${step} Tool] ${name}(${rawArgs})`);

      const result = await executeTool(name, rawArgs);
      const preview = result.replace(/\s+/g, ' ').slice(0, 120);
      console.log(`  [Step ${step} Result] ${preview}${result.length > 120 ? '...' : ''}`);

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: result,
      });
    }
  }

  console.log(`\n[熔断] 已达到单轮最大步数上限 (${MAX_STEPS})，停止继续循环。\n`);
}
// #endregion agent-loop

async function main() {
  const rl = readline.createInterface({ input, output });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });

  const messages: Message[] = [
    {
      role: 'system',
      content: [
        '你是一个运行在本地终端的迷你工程 Agent。',
        '当用户询问本地项目文件、目录结构或命令结果时，请主动调用工具获取真实信息，不要猜测。',
        '回答请保持简洁准确。',
      ].join('\n'),
    },
  ];

  console.log(`Stage 02 Mini Agent 已启动（model: ${model}，工具数: ${toolDefinitions.length}），输入 exit 退出。\n`);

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

      messages.push({ role: 'user', content: userInput });
      await runAgentTurn(messages);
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
