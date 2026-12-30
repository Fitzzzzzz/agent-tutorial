import type {
  ChatMessage,
  PrefixAlignmentReport,
  ProbeMetrics,
  ProbeRequestOptions,
  ToolDefinition,
} from './types.js';

interface StreamUsagePayload {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  prompt_cache_hit_tokens?: unknown;
  prompt_tokens_details?: {
    cached_tokens?: unknown;
  } | null;
}

interface StreamChunkPayload {
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: unknown;
    } | null;
  }>;
  usage?: StreamUsagePayload | null;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function escapeContextSnippet(text: string): string {
  return text.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

function buildErrorMetrics(
  model: string,
  status: number,
  error: string,
  totalMs: number,
): ProbeMetrics {
  return {
    ok: false,
    status,
    error,
    model,
    ttftMs: null,
    totalMs,
    decodeMs: null,
    promptTokens: null,
    completionTokens: null,
    cachedTokens: null,
    cacheHitRatio: null,
    tpotMs: null,
    tpotEstimated: false,
    prefillTokensPerSec: null,
    decodeTokensPerSec: null,
    itlMsList: [],
    itlP50Ms: null,
    itlP95Ms: null,
    itlP99Ms: null,
    maxItlMs: null,
    chunkCount: 0,
    reasoningChars: 0,
    contentChars: 0,
    outputPreview: '',
  };
}

export function computePercentile(values: number[], p: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const clamped = Math.min(100, Math.max(0, p));
  const sorted = [...values].sort((a, b) => a - b);
  if (clamped === 0) {
    return sorted[0];
  }
  const rankIndex = Math.ceil((clamped / 100) * sorted.length) - 1;
  const safeIndex = Math.max(0, Math.min(sorted.length - 1, rankIndex));
  return sorted[safeIndex];
}

export function renderChatMlApprox(
  messages: ChatMessage[],
  tools?: ToolDefinition[],
): string {
  const renderedMessages: ChatMessage[] = messages.map((msg) => ({ ...msg }));

  if (tools && tools.length > 0) {
    const toolsBlock = `<tools>\n${JSON.stringify(tools)}\n</tools>`;
    if (renderedMessages.length > 0 && renderedMessages[0].role === 'system') {
      const existing = renderedMessages[0].content;
      renderedMessages[0] = {
        ...renderedMessages[0],
        content: existing.length > 0 ? `${existing}\n${toolsBlock}` : toolsBlock,
      };
    } else {
      renderedMessages.unshift({
        role: 'system',
        content: toolsBlock,
      });
    }
  }

  let output = '';
  for (const msg of renderedMessages) {
    output += `<|im_start|>${msg.role}\n${msg.content}<|im_end|>\n`;
  }
  return output;
}

// #region prefix-lcp
export function analyzePrefixAlignment(
  messagesA: ChatMessage[],
  messagesB: ChatMessage[],
  toolsA?: ToolDefinition[],
  toolsB?: ToolDefinition[],
): PrefixAlignmentReport {
  const renderedA = renderChatMlApprox(messagesA, toolsA);
  const renderedB = renderChatMlApprox(messagesB, toolsB);
  const renderedLenA = renderedA.length;
  const renderedLenB = renderedB.length;
  const minLen = Math.min(renderedLenA, renderedLenB);
  const maxLen = Math.max(renderedLenA, renderedLenB);

  let lcpChars = 0;
  while (
    lcpChars < minLen &&
    renderedA.charCodeAt(lcpChars) === renderedB.charCodeAt(lcpChars)
  ) {
    lcpChars += 1;
  }

  const identical = renderedLenA === renderedLenB && lcpChars === minLen;
  const firstDiffOffset = identical ? -1 : lcpChars;
  const lcpRatio = maxLen === 0 ? 0 : lcpChars / maxLen;

  let diffContextA = '';
  let diffContextB = '';
  if (firstDiffOffset !== -1) {
    const windowRadius = 24;
    const start = Math.max(0, firstDiffOffset - windowRadius);
    const endA = Math.min(renderedLenA, firstDiffOffset + windowRadius);
    const endB = Math.min(renderedLenB, firstDiffOffset + windowRadius);
    diffContextA = escapeContextSnippet(renderedA.slice(start, endA));
    diffContextB = escapeContextSnippet(renderedB.slice(start, endB));
  }

  return {
    renderedLenA,
    renderedLenB,
    lcpChars,
    lcpRatio,
    firstDiffOffset,
    diffContextA,
    diffContextB,
  };
}
// #endregion prefix-lcp

// #region sse-probe
export async function probeChatCompletion(
  options: ProbeRequestOptions,
): Promise<ProbeMetrics> {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const endpoint = `${baseUrl}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const wantStreamOptions = options.includeUsage !== false;

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...options.extraHeaders,
  };
  if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }

  const buildPayload = (includeStreamOptions: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: options.model,
      messages: options.messages,
      stream: true,
    };
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools;
    }
    if (options.maxTokens !== undefined) {
      body.max_tokens = options.maxTokens;
    }
    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }
    if (includeStreamOptions) {
      body.stream_options = { include_usage: true };
    }
    return body;
  };

  let startAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    let response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildPayload(wantStreamOptions)),
      signal: controller.signal,
    });

    if (response.status === 400 && wantStreamOptions) {
      await response.text().catch(() => '');
      startAt = performance.now();
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildPayload(false)),
        signal: controller.signal,
      });
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      const message =
        errBody.trim().slice(0, 500) ||
        response.statusText ||
        `HTTP ${response.status}`;
      return buildErrorMetrics(
        options.model,
        response.status,
        message,
        performance.now() - startAt,
      );
    }

    if (!response.body) {
      return buildErrorMetrics(
        options.model,
        response.status,
        'Empty response body for SSE stream',
        performance.now() - startAt,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    let firstTokenAt: number | null = null;
    let prevTokenAt: number | null = null;
    const itlMsList: number[] = [];

    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    let cachedTokens: number | null = null;

    let chunkCount = 0;
    let reasoningChars = 0;
    let contentChars = 0;
    let contentPreviewBuf = '';
    let reasoningPreviewBuf = '';

    const processLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, '');
      if (line.length === 0 || line.startsWith(':')) {
        return;
      }
      if (!line.startsWith('data:')) {
        return;
      }
      const dataStr = line.slice(5).trim();
      if (dataStr.length === 0 || dataStr === '[DONE]') {
        return;
      }

      let parsed: StreamChunkPayload;
      try {
        parsed = JSON.parse(dataStr) as StreamChunkPayload;
      } catch {
        return;
      }

      if (parsed.usage && typeof parsed.usage === 'object') {
        if (typeof parsed.usage.prompt_tokens === 'number') {
          promptTokens = parsed.usage.prompt_tokens;
        }
        if (typeof parsed.usage.completion_tokens === 'number') {
          completionTokens = parsed.usage.completion_tokens;
        }
        const rawCached =
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          parsed.usage.prompt_cache_hit_tokens;
        if (typeof rawCached === 'number') {
          cachedTokens = rawCached;
        }
      }

      const delta = parsed.choices?.[0]?.delta;
      if (!delta || typeof delta !== 'object') {
        return;
      }

      const contentPiece = typeof delta.content === 'string' ? delta.content : '';
      const reasoningPiece =
        typeof delta.reasoning_content === 'string' &&
        delta.reasoning_content.length > 0
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';
      const hasToolCalls =
        Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;

      if (
        contentPiece.length > 0 ||
        reasoningPiece.length > 0 ||
        hasToolCalls
      ) {
        const now = performance.now();
        chunkCount += 1;
        if (firstTokenAt === null) {
          firstTokenAt = now;
        } else if (prevTokenAt !== null) {
          itlMsList.push(now - prevTokenAt);
        }
        prevTokenAt = now;

        if (contentPiece.length > 0) {
          contentChars += contentPiece.length;
          if (contentPreviewBuf.length < 360) {
            contentPreviewBuf += contentPiece;
          }
        }
        if (reasoningPiece.length > 0) {
          reasoningChars += reasoningPiece.length;
          if (reasoningPreviewBuf.length < 360) {
            reasoningPreviewBuf += reasoningPiece;
          }
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const tailLine of buffer.split('\n')) {
        processLine(tailLine);
      }
    }

    const endAt = performance.now();
    const totalMs = endAt - startAt;
    const ttftMs = firstTokenAt !== null ? firstTokenAt - startAt : null;
    const decodeMs = firstTokenAt !== null ? Math.max(0, endAt - firstTokenAt) : null;

    let tpotMs: number | null = null;
    let tpotEstimated = false;
    if (completionTokens !== null) {
      if (completionTokens > 1 && decodeMs !== null && decodeMs > 0) {
        tpotMs = decodeMs / (completionTokens - 1);
      }
    } else if (chunkCount > 1) {
      const sumItl = itlMsList.reduce((acc, v) => acc + v, 0);
      if (itlMsList.length > 0 && sumItl > 0) {
        tpotMs = sumItl / itlMsList.length;
        tpotEstimated = true;
      } else if (decodeMs !== null && decodeMs > 0) {
        tpotMs = decodeMs / (chunkCount - 1);
        tpotEstimated = true;
      }
    }

    const prefillTokensPerSec =
      promptTokens !== null && ttftMs !== null && ttftMs > 0
        ? (promptTokens / ttftMs) * 1000
        : null;
    const decodeTokensPerSec =
      tpotMs !== null && tpotMs > 0 ? 1000 / tpotMs : null;
    const cacheHitRatio =
      cachedTokens !== null && promptTokens !== null && promptTokens > 0
        ? Math.min(1, Math.max(0, cachedTokens / promptTokens))
        : null;

    const itlP50Ms = computePercentile(itlMsList, 50);
    const itlP95Ms = computePercentile(itlMsList, 95);
    const itlP99Ms = computePercentile(itlMsList, 99);
    const maxItlMs = itlMsList.length > 0 ? Math.max(...itlMsList) : null;

    const rawPreview =
      contentPreviewBuf.length > 0 ? contentPreviewBuf : reasoningPreviewBuf;
    const outputPreview = rawPreview
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 120);

    return {
      ok: true,
      status: response.status,
      model: options.model,
      ttftMs,
      totalMs,
      decodeMs,
      promptTokens,
      completionTokens,
      cachedTokens,
      cacheHitRatio,
      tpotMs,
      tpotEstimated,
      prefillTokensPerSec,
      decodeTokensPerSec,
      itlMsList,
      itlP50Ms,
      itlP95Ms,
      itlP99Ms,
      maxItlMs,
      chunkCount,
      reasoningChars,
      contentChars,
      outputPreview,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildErrorMetrics(
      options.model,
      0,
      message,
      performance.now() - startAt,
    );
  } finally {
    clearTimeout(timer);
  }
}
// #endregion sse-probe

export async function resolveEngineModel(
  baseUrl: string,
  apiKey?: string,
  explicitModel?: string,
  timeoutMs = 10_000,
): Promise<string> {
  if (explicitModel && explicitModel.trim().length > 0) {
    return explicitModel.trim();
  }

  const normalized = normalizeBaseUrl(baseUrl);
  const endpoint = `${normalized}/models`;
  const headers: Record<string, string> = {};
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`GET ${endpoint} timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `Failed to list models from ${endpoint}: HTTP ${response.status} ${body.trim().slice(0, 200)}`.trim(),
      );
    }

    const json = (await response.json()) as {
      data?: Array<{ id?: unknown }>;
    } | null;
    const firstValid = json?.data?.find(
      (item) => typeof item?.id === 'string' && item.id.trim().length > 0,
    );
    if (!firstValid || typeof firstValid.id !== 'string') {
      throw new Error(`No models returned from ${endpoint}`);
    }
    return firstValid.id.trim();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Failed to list models')) {
      throw err;
    }
    if (err instanceof Error && err.message.startsWith('No models returned')) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to reach model endpoint ${endpoint}: ${detail}`);
  } finally {
    clearTimeout(timer);
  }
}
