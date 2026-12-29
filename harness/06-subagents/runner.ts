import type OpenAI from 'openai';
import type { AgentTool } from './tools.js';

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

export interface LlmCallResult {
  content: string;
  toolCalls: ToolCall[];
}

export type LlmCallFn = (
  messages: Message[],
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
  signal?: AbortSignal,
) => Promise<LlmCallResult>;

export type RunnerEvent =
  | { type: 'tool_start'; step: number; name: string; rawArgs: string }
  | { type: 'tool_end'; step: number; name: string; result: string };

export interface RunAgentLoopOptions {
  messages: Message[];
  tools: Map<string, AgentTool>;
  workspaceRoot: string;
  llmCall: LlmCallFn;
  maxSteps: number;
  maxConcurrency?: number;
  /** 若为 true，在最后一步（step === maxSteps）隐藏工具声明，强制模型基于已收集信息收口总结 */
  forceFinalSynthesis?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: RunnerEvent) => void;
}

export interface RunAgentLoopResult {
  status: 'completed' | 'max_steps' | 'aborted';
  content: string;
  steps: number;
  toolCallCount: number;
  internalToolOutputChars: number;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return (
    e.name === 'AbortError' ||
    e.name === 'APIUserAbortError' ||
    e.name === 'TimeoutError' ||
    e.code === 'ABORT_ERR'
  );
}

// #region concurrency-pool
/**
 * 轻量并发限流器：
 * 保证同时在途的异步任务数不超过 maxConcurrency，且严格按输入下标顺序返回结果数组。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(maxConcurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
// #endregion concurrency-pool

function toOpenAITools(tools: Map<string, AgentTool>): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return Array.from(tools.values()).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

async function executeOneTool(
  tools: Map<string, AgentTool>,
  name: string,
  rawArgs: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return 'Error: 当前任务已取消';
  const tool = tools.get(name);
  if (!tool) return `Error: 未知或当前角色无权访问的工具 "${name}"`;

  let parsedArgs: Record<string, unknown>;
  try {
    const raw = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return 'Error: 工具参数必须为 JSON 对象';
    }
    parsedArgs = raw as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: 工具参数不是合法 JSON（${msg}）`;
  }

  try {
    return await tool.execute(parsedArgs, { workspaceRoot, signal });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return 'Error: 工具执行已取消';
    }
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: 执行工具 ${name} 失败: ${msg}`;
  }
}

// #region agent-loop
/**
 * 同构无头 Agent 核心循环：
 * 主 Agent 与所有子 Agent 复用同一套引擎，区别仅在于注入的 messages[]、tools 白名单与 AbortSignal。
 */
export async function runAgentLoop(options: RunAgentLoopOptions): Promise<RunAgentLoopResult> {
  const {
    messages,
    tools,
    workspaceRoot,
    llmCall,
    maxSteps,
    maxConcurrency = 3,
    forceFinalSynthesis = false,
    signal,
    onEvent,
  } = options;

  const openAITools = toOpenAITools(tools);
  let steps = 0;
  let toolCallCount = 0;
  let internalToolOutputChars = 0;
  let lastContent = '';

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) {
      return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
    }

    steps = step;
    // 若开启 forceFinalSynthesis，最后一步不再传 tools，强制模型汇总已有发现而不白白撞熔断
    const stepTools = forceFinalSynthesis && step === maxSteps ? [] : openAITools;
    let llmRes: LlmCallResult;
    try {
      llmRes = await llmCall(messages, stepTools, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
      }
      throw err;
    }

    lastContent = llmRes.content;
    if (llmRes.toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: llmRes.content });
      return { status: 'completed', content: llmRes.content, steps, toolCallCount, internalToolOutputChars };
    }

    messages.push({
      role: 'assistant',
      content: llmRes.content || null,
      tool_calls: llmRes.toolCalls,
    });

    // 单轮多个 tool_calls 使用并发限流池并行执行，并按原顺序回填 role:"tool"
    const outputs = await mapWithConcurrency(llmRes.toolCalls, maxConcurrency, async (tc) => {
      const { name, arguments: rawArgs } = tc.function;
      onEvent?.({ type: 'tool_start', step, name, rawArgs });
      const result = await executeOneTool(tools, name, rawArgs, workspaceRoot, signal);
      onEvent?.({ type: 'tool_end', step, name, result });
      return result;
    });

    if (signal?.aborted) {
      return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
    }

    for (let i = 0; i < llmRes.toolCalls.length; i++) {
      const tc = llmRes.toolCalls[i];
      const output = outputs[i];
      toolCallCount++;
      internalToolOutputChars += output.length;
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: output,
      });
    }
  }

  return { status: 'max_steps', content: lastContent, steps, toolCallCount, internalToolOutputChars };
}
// #endregion agent-loop
