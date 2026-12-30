import OpenAI from 'openai';
import type { TokenUsage } from './events.js';

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

export type LlmStreamChunk =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_calls'; toolCalls: ToolCall[] }
  | { type: 'usage'; usage: TokenUsage };

export interface LlmCallMetadata {
  traceId?: string;
  sessionId?: string;
  step?: number;
}

export type LlmStreamFn = (
  messages: Message[],
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
  signal?: AbortSignal,
  meta?: LlmCallMetadata,
) => AsyncIterable<LlmStreamChunk>;

export interface OpenAIProviderOptions {
  apiKey: string;
  baseURL?: string;
  model: string;
}

export function createOpenAIStreamProvider(options: OpenAIProviderOptions): LlmStreamFn {
  const client = new OpenAI({
    apiKey: options.apiKey,
    baseURL: options.baseURL || 'https://api.openai.com/v1',
  });

  return async function* streamFromOpenAI(messages, tools, signal, meta) {
    const headers: Record<string, string> = {};
    if (meta?.traceId?.trim()) headers['x-trace-id'] = meta.traceId.trim();
    if (meta?.sessionId?.trim()) headers['x-session-id'] = meta.sessionId.trim();
    if (meta?.step !== undefined) headers['x-agent-step'] = String(meta.step);

    const stream = await client.chat.completions.create(
      {
        model: options.model,
        messages,
        tools: tools.length > 0 ? tools : undefined,
        stream: true,
        stream_options: { include_usage: true },
      },
      { signal, ...(Object.keys(headers).length > 0 ? { headers } : {}) },
    );

    const toolCallMap = new Map<
      number,
      { id: string; type: 'function'; function: { name: string; arguments: string } }
    >();

    for await (const chunk of stream) {
      if (chunk.usage) {
        yield {
          type: 'usage',
          usage: {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens,
            cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
          },
        };
      }

      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        yield { type: 'text_delta', delta: delta.content };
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

    if (toolCallMap.size > 0) {
      const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
        .sort(([a], [b]) => a - b)
        .map(([, v]) => v);
      yield { type: 'tool_calls', toolCalls };
    }
  };
}
