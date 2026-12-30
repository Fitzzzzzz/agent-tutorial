import type { TokenUsageSnapshot } from './types.js';

export interface SseTapParserOptions {
  startedAtMs?: number;
  now?: () => number;
  onTextDelta?: (text: string) => void;
}

export interface SseTapSnapshot {
  firstTokenAtMs: number | null;
  ttftMs: number | null;
  usage: TokenUsageSnapshot;
  toolCallCount: number;
  finishReason: string | null;
  done: boolean;
  contentChars: number;
}

export interface NonStreamParsed {
  usage: TokenUsageSnapshot;
  toolCallCount: number;
  finishReason: string | null;
  contentChars: number;
  hasOutput: boolean;
}

export interface LatencyMetricsInput {
  stream: boolean;
  totalMs: number;
  ttftMs: number | null;
  completionTokens: number | null;
  hasOutput: boolean;
}

export interface LatencyMetrics {
  ttftMs: number | null;
  tpotMs: number | null;
  tokensPerSec: number | null;
}

function emptyUsage(): TokenUsageSnapshot {
  return {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractUsage(rawUsage: unknown, target: TokenUsageSnapshot): void {
  if (!rawUsage || typeof rawUsage !== 'object') return;
  const u = rawUsage as Record<string, unknown>;
  if (typeof u.prompt_tokens === 'number') {
    target.promptTokens = u.prompt_tokens;
  }
  if (typeof u.completion_tokens === 'number') {
    target.completionTokens = u.completion_tokens;
  }
  if (typeof u.total_tokens === 'number') {
    target.totalTokens = u.total_tokens;
  }
  const details = u.prompt_tokens_details;
  if (details && typeof details === 'object') {
    const cached = (details as Record<string, unknown>).cached_tokens;
    if (typeof cached === 'number') {
      target.cachedTokens = cached;
      return;
    }
  }
  if (typeof u.cached_tokens === 'number') {
    target.cachedTokens = u.cached_tokens;
  }
}

// #region sse-tap-parser
/**
 * 零缓冲 SSE 旁路解析器（Tap Parser）：
 * - 在转发给客户端的同时旁路读取原始 Uint8Array，绝不修改原 chunk，也不阻塞透传；
 * - 使用流式 TextDecoder('utf-8') 跨 chunk 拼接 UTF-8 多字节字符（如中文）与残缺 SSE 行；
 * - 可选提供 onTextDelta 回调，在非空 content / reasoning_content / reasoning / tool_calls.arguments 到达时旁路通知（支持零全量缓冲输出审计）；
 * - 遇到注释行、空行、非法 JSON 或观测回调异常静默忽略，永不抛出异常中断主数据流。
 */
export class SseTapParser {
  private readonly decoder = new TextDecoder('utf-8');
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly onTextDelta?: (text: string) => void;

  private lineBuffer = '';
  private firstTokenAtMs: number | null = null;
  private readonly usage: TokenUsageSnapshot = emptyUsage();
  private readonly toolCallIndices = new Set<number>();
  private finishReason: string | null = null;
  private done = false;
  private contentChars = 0;

  constructor(options: SseTapParserOptions = {}) {
    this.now = options.now ?? (() => performance.now());
    this.startedAtMs = options.startedAtMs ?? this.now();
    this.onTextDelta = options.onTextDelta;
  }

  feed(chunk: Uint8Array, nowMs?: number): void {
    const timestampMs = nowMs ?? this.now();
    const text = this.decoder.decode(chunk, { stream: true });
    if (text.length === 0) return;

    this.lineBuffer += text;
    let newlineIdx = this.lineBuffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.lineBuffer.slice(0, newlineIdx);
      this.lineBuffer = this.lineBuffer.slice(newlineIdx + 1);
      this.processLine(rawLine, timestampMs);
      newlineIdx = this.lineBuffer.indexOf('\n');
    }
  }

  flush(nowMs?: number): void {
    const timestampMs = nowMs ?? this.now();
    const remaining = this.decoder.decode();
    if (remaining.length > 0) {
      this.lineBuffer += remaining;
    }
    if (this.lineBuffer.length === 0) return;

    const lines = this.lineBuffer.split('\n');
    this.lineBuffer = '';
    for (const line of lines) {
      this.processLine(line, timestampMs);
    }
  }

  getSnapshot(): SseTapSnapshot {
    const ttftMs =
      this.firstTokenAtMs !== null
        ? round2(Math.max(0, this.firstTokenAtMs - this.startedAtMs))
        : null;

    return {
      firstTokenAtMs: this.firstTokenAtMs,
      ttftMs,
      usage: { ...this.usage },
      toolCallCount: this.toolCallIndices.size,
      finishReason: this.finishReason,
      done: this.done,
      contentChars: this.contentChars,
    };
  }

  private markFirstToken(timestampMs: number): void {
    if (this.firstTokenAtMs === null) {
      this.firstTokenAtMs = timestampMs;
    }
  }

  private emitTextDelta(text: string): void {
    if (!this.onTextDelta || text.length === 0) return;
    try {
      this.onTextDelta(text);
    } catch {
      // 观测回调异常绝不中断主数据流
    }
  }

  private processLine(rawLine: string, timestampMs: number): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;

    const payload = line.slice(5).trim();
    if (payload.length === 0) return;
    if (payload === '[DONE]') {
      this.done = true;
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const obj = parsed as Record<string, unknown>;

    if (obj.usage !== undefined) {
      extractUsage(obj.usage, this.usage);
    }

    if (!Array.isArray(obj.choices)) return;
    for (const rawChoice of obj.choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;

      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        this.finishReason = choice.finish_reason;
      }

      const rawDelta = choice.delta;
      if (!rawDelta || typeof rawDelta !== 'object') continue;
      const delta = rawDelta as Record<string, unknown>;

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        this.contentChars += delta.content.length;
        this.markFirstToken(timestampMs);
        this.emitTextDelta(delta.content);
      }

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        this.contentChars += delta.reasoning_content.length;
        this.markFirstToken(timestampMs);
        this.emitTextDelta(delta.reasoning_content);
      }

      if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
        this.contentChars += delta.reasoning.length;
        this.markFirstToken(timestampMs);
        this.emitTextDelta(delta.reasoning);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawToolCall of delta.tool_calls) {
          if (!rawToolCall || typeof rawToolCall !== 'object') continue;
          const tc = rawToolCall as Record<string, unknown>;

          if (typeof tc.index === 'number') {
            this.toolCallIndices.add(tc.index);
          }

          const hasId = typeof tc.id === 'string' && tc.id.length > 0;
          const fn = tc.function && typeof tc.function === 'object'
            ? (tc.function as Record<string, unknown>)
            : null;
          const hasFnName = fn !== null && typeof fn.name === 'string' && fn.name.length > 0;
          const fnArgs = fn !== null && typeof fn.arguments === 'string' ? fn.arguments : '';
          const hasFnArgs = fnArgs.length > 0;

          if (hasId || hasFnName || hasFnArgs) {
            this.markFirstToken(timestampMs);
          }
          if (hasFnArgs) {
            this.emitTextDelta(fnArgs);
          }
        }
      }
    }
  }
}
// #endregion sse-tap-parser

export function parseNonStreamResponse(bodyText: string): NonStreamParsed {
  const usage = emptyUsage();
  let toolCallCount = 0;
  let finishReason: string | null = null;
  let contentChars = 0;

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {
      usage,
      toolCallCount,
      finishReason,
      contentChars,
      hasOutput: false,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      usage,
      toolCallCount,
      finishReason,
      contentChars,
      hasOutput: false,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.usage !== undefined) {
    extractUsage(obj.usage, usage);
  }

  if (Array.isArray(obj.choices)) {
    for (const rawChoice of obj.choices) {
      if (!rawChoice || typeof rawChoice !== 'object') continue;
      const choice = rawChoice as Record<string, unknown>;

      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason;
      }

      const rawMessage = choice.message;
      if (!rawMessage || typeof rawMessage !== 'object') continue;
      const message = rawMessage as Record<string, unknown>;

      if (typeof message.content === 'string' && message.content.length > 0) {
        contentChars += message.content.length;
      }
      if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
        contentChars += message.reasoning_content.length;
      }
      if (typeof message.reasoning === 'string' && message.reasoning.length > 0) {
        contentChars += message.reasoning.length;
      }
      if (Array.isArray(message.tool_calls)) {
        toolCallCount += message.tool_calls.length;
      }
    }
  }

  const hasOutput =
    contentChars > 0 ||
    toolCallCount > 0 ||
    (usage.completionTokens !== null && usage.completionTokens > 0);

  return {
    usage,
    toolCallCount,
    finishReason,
    contentChars,
    hasOutput,
  };
}

export function computeLatencyMetrics(input: LatencyMetricsInput): LatencyMetrics {
  const totalMs = round2(Math.max(0, input.totalMs));
  const ttftMs = input.stream
    ? input.ttftMs !== null
      ? round2(Math.min(totalMs, Math.max(0, input.ttftMs)))
      : null
    : input.hasOutput
      ? totalMs
      : null;

  const tokens = input.completionTokens;

  const tpotMs =
    input.stream &&
    ttftMs !== null &&
    tokens !== null &&
    tokens > 1 &&
    totalMs > ttftMs
      ? round2((totalMs - ttftMs) / (tokens - 1))
      : null;

  let tokensPerSec: number | null = null;
  if (tokens !== null && tokens > 0) {
    let durationMs: number;
    if (input.stream) {
      const genMs = totalMs - (ttftMs ?? 0);
      durationMs = genMs > 0 ? genMs : totalMs;
    } else {
      durationMs = totalMs;
    }
    if (durationMs > 0) {
      tokensPerSec = round2(tokens / (durationMs / 1000));
    }
  }

  return { ttftMs, tpotMs, tokensPerSec };
}
