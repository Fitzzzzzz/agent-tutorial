import http from 'node:http';
import crypto from 'node:crypto';
import type { GatewayConfig, GatewayRequestLog } from './types.js';
import {
  SseTapParser,
  computeLatencyMetrics,
  parseNonStreamResponse,
} from './sse-tap.js';
import { AccessLogStore } from './logger.js';

export interface ProxyDeps {
  logStore?: AccessLogStore;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds limit of ${limit} bytes`);
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function sendOpenAIError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  type: string,
  requestId: string,
): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId,
  });
  res.end(
    JSON.stringify({
      error: {
        message,
        type,
        code: null,
      },
    }),
  );
}

async function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function generateRequestId(req: http.IncomingMessage): string {
  const incoming = req.headers['x-request-id'];
  if (typeof incoming === 'string' && incoming.trim().length > 0 && incoming.length <= 128) {
    return incoming.trim();
  }
  return `gwreq-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function buildUpstreamHeaders(
  req: http.IncomingMessage,
  config: GatewayConfig,
  requestId: string,
  includeJsonContentType = true,
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-request-id': requestId,
  };
  if (includeJsonContentType) {
    headers['content-type'] = 'application/json';
  }
  if (config.upstreamApiKey) {
    headers.authorization = `Bearer ${config.upstreamApiKey}`;
  } else if (typeof req.headers.authorization === 'string' && req.headers.authorization) {
    headers.authorization = req.headers.authorization;
  }
  return headers;
}

async function writeChunkWithBackpressure(
  res: http.ServerResponse,
  chunk: Uint8Array,
  signal?: AbortSignal,
): Promise<boolean> {
  if (res.writableEnded || res.destroyed || signal?.aborted) return false;
  const ok = res.write(chunk);
  if (ok) return true;
  return new Promise<boolean>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onStop = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onStop);
      res.off('error', onStop);
      signal?.removeEventListener('abort', onStop);
    };
    res.on('drain', onDrain);
    res.on('close', onStop);
    res.on('error', onStop);
    signal?.addEventListener('abort', onStop, { once: true });
  });
}

function buildBaseLog(params: {
  requestId: string;
  timestamp: string;
  clientModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: GatewayRequestLog['outcome'];
  totalMs: number;
  errorMessage?: string;
}): GatewayRequestLog {
  return {
    requestId: params.requestId,
    timestamp: params.timestamp,
    method: 'POST',
    path: '/v1/chat/completions',
    clientModel: params.clientModel,
    upstreamModel: params.upstreamModel,
    stream: params.stream,
    statusCode: params.statusCode,
    outcome: params.outcome,
    ttftMs: null,
    totalMs: params.totalMs,
    tpotMs: null,
    tokensPerSec: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    toolCallCount: 0,
    finishReason: null,
    errorMessage: params.errorMessage,
  };
}

// #region sse-passthrough-core
function createCascadeAbortController(
  res: http.ServerResponse,
  timeoutMs: number,
): {
  controller: AbortController;
  isClientAborted: () => boolean;
  isTimedOut: () => boolean;
  markClientAborted: () => void;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let clientAborted = false;
  let timedOut = false;

  const markClientAborted = () => {
    if (timedOut || clientAborted) return;
    clientAborted = true;
    controller.abort(new Error('client_aborted'));
  };

  // 必须监听 res.close（而非 req.close）：POST 请求体读完时 req 就会触发 close
  const onClientClose = () => {
    if (!res.writableEnded && !timedOut) {
      markClientAborted();
    }
  };
  if (res.destroyed || res.closed) {
    markClientAborted();
  } else {
    res.on('close', onClientClose);
  }

  const timeoutHandle = setTimeout(() => {
    if (!clientAborted) {
      timedOut = true;
      controller.abort(new Error('gateway_timeout'));
    }
  }, timeoutMs);

  return {
    controller,
    isClientAborted: () => clientAborted,
    isTimedOut: () => timedOut,
    markClientAborted,
    cleanup: () => {
      clearTimeout(timeoutHandle);
      res.off('close', onClientClose);
    },
  };
}

async function pipeSseResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  res: http.ServerResponse,
  tap: SseTapParser,
  requestId: string,
  onClientDisconnect: () => void,
  signal?: AbortSignal,
): Promise<void> {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-request-id': requestId,
  });
  res.flushHeaders();

  const reader = upstreamBody.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      // 先转发、再旁路解析：保证零缓冲直通客户端，同时尊重下游背压
      const wrote = await writeChunkWithBackpressure(res, value, signal);
      tap.feed(value);
      if (!wrote) {
        if (!signal?.aborted) {
          onClientDisconnect();
        }
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }

  tap.flush();
  if (!res.writableEnded) res.end();
}
// #endregion sse-passthrough-core

// #region minimal-proxy-server
export function createMinimalProxyServer(
  rawConfig: GatewayConfig,
  deps: ProxyDeps = {},
): http.Server {
  const config: GatewayConfig = {
    ...rawConfig,
    upstreamUrl: rawConfig.upstreamUrl.replace(/\/+$/, ''),
  };
  const logStore = deps.logStore ?? new AccessLogStore({ logDir: config.logDir });
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const nowFn = deps.nowFn ?? (() => performance.now());

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, { config, logStore, fetchFn, nowFn }).catch((err) => {
      const requestId = generateRequestId(req);
      const message = err instanceof Error ? err.message : 'Internal gateway error';
      sendOpenAIError(res, 500, message, 'gateway_error', requestId);
      if (!res.writableEnded) res.end();
    });
  });

  return server;
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    config: GatewayConfig;
    logStore: AccessLogStore;
    fetchFn: typeof fetch;
    nowFn: () => number;
  },
): Promise<void> {
  const { config, logStore, fetchFn, nowFn } = ctx;
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  const requestId = generateRequestId(req);

  // 1. 网关健康检查与只读观测端点
  if (method === 'GET' && pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ status: 'ok', upstream: config.upstreamUrl }));
    return;
  }

  if (method === 'GET' && pathname === '/gateway/metrics') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(logStore.getSummary(), null, 2));
    return;
  }

  if (method === 'GET' && pathname === '/gateway/logs') {
    const limitParam = Number(url.searchParams.get('limit') ?? '20');
    const limit = Number.isFinite(limitParam) ? limitParam : 20;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ logs: logStore.getRecent(limit) }, null, 2));
    return;
  }

  // 2. OpenAI 兼容模型列表透传（支持 defaultUpstreamModel 兜底）
  if (method === 'GET' && pathname === '/v1/models') {
    try {
      const upstreamRes = await fetchFn(`${config.upstreamUrl}/models`, {
        headers: buildUpstreamHeaders(req, config, requestId, false),
        signal: AbortSignal.timeout(10_000),
      });
      if (upstreamRes.ok) {
        const text = await upstreamRes.text();
        res.writeHead(200, {
          'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
          'x-request-id': requestId,
        });
        res.end(text);
        return;
      }
      await upstreamRes.body?.cancel().catch(() => {});
    } catch {
      // 下方尝试用 defaultUpstreamModel 兜底
    }

    if (config.defaultUpstreamModel) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'x-request-id': requestId,
      });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: config.defaultUpstreamModel, object: 'model', owned_by: 'local' }],
        }),
      );
      return;
    }

    sendOpenAIError(res, 502, 'Failed to query upstream /models', 'gateway_error', requestId);
    return;
  }

  // 3. 核心 OpenAI Chat Completions 零缓冲透明代理
  if (method === 'POST' && pathname === '/v1/chat/completions') {
    await handleChatCompletions(req, res, { config, logStore, fetchFn, nowFn, requestId });
    return;
  }

  sendOpenAIError(
    res,
    404,
    `Route ${method} ${pathname} not found`,
    'invalid_request_error',
    requestId,
  );
}

async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    config: GatewayConfig;
    logStore: AccessLogStore;
    fetchFn: typeof fetch;
    nowFn: () => number;
    requestId: string;
  },
): Promise<void> {
  const { config, logStore, fetchFn, nowFn, requestId } = ctx;
  const startedAt = nowFn();
  const timestamp = new Date().toISOString();

  let rawBody: string;
  try {
    rawBody = await readRequestBody(req, config.maxBodyBytes);
  } catch (err) {
    const status = err instanceof BodyTooLargeError ? 413 : 400;
    const message = err instanceof Error ? err.message : 'Failed to read request body';
    sendOpenAIError(res, status, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: '',
        upstreamModel: '',
        stream: false,
        statusCode: status,
        outcome: 'bad_request',
        totalMs: round2(Math.max(0, nowFn() - startedAt)),
        errorMessage: message,
      }),
    );
    return;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON request body';
    sendOpenAIError(res, 400, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: '',
        upstreamModel: '',
        stream: false,
        statusCode: 400,
        outcome: 'bad_request',
        totalMs: round2(Math.max(0, nowFn() - startedAt)),
        errorMessage: message,
      }),
    );
    return;
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    const message = '"messages" must be a non-empty array';
    sendOpenAIError(res, 400, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: typeof body.model === 'string' ? body.model : '',
        upstreamModel: '',
        stream: Boolean(body.stream),
        statusCode: 400,
        outcome: 'bad_request',
        totalMs: round2(Math.max(0, nowFn() - startedAt)),
        errorMessage: message,
      }),
    );
    return;
  }

  const clientModel = typeof body.model === 'string' ? body.model : '';
  const upstreamModel =
    config.forceUpstreamModel && config.defaultUpstreamModel
      ? config.defaultUpstreamModel
      : clientModel || config.defaultUpstreamModel || '';
  const isStream = body.stream === true;

  const forwardedBody: Record<string, unknown> = {
    ...body,
    ...(upstreamModel ? { model: upstreamModel } : {}),
  };

  // 流式请求默认补齐 include_usage，便于网关旁路统计真实 Token 消耗
  if (isStream && forwardedBody.stream_options === undefined) {
    forwardedBody.stream_options = { include_usage: true };
  }

  // 客户端断连 + 请求超时双源级联取消上游推理
  const cascade = createCascadeAbortController(res, config.requestTimeoutMs);
  const tap = new SseTapParser({ startedAtMs: startedAt, now: nowFn });
  let statusCode = 502;

  try {
    const upstreamRes = await fetchFn(`${config.upstreamUrl}/chat/completions`, {
      method: 'POST',
      headers: buildUpstreamHeaders(req, config, requestId, true),
      body: JSON.stringify(forwardedBody),
      signal: cascade.controller.signal,
    });
    statusCode = upstreamRes.status;

    // 上游返回 4xx / 5xx：原样透传状态码与错误体
    if (!upstreamRes.ok) {
      const errorBody = await upstreamRes.text();
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(upstreamRes.status, {
          'content-type':
            upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'x-request-id': requestId,
        });
        res.end(errorBody);
      }
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          upstreamModel,
          stream: isStream,
          statusCode: upstreamRes.status,
          outcome: 'upstream_error',
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
          errorMessage: errorBody.slice(0, 300),
        }),
      );
      return;
    }

    const contentType = upstreamRes.headers.get('content-type') ?? '';
    const isSseResponse =
      isStream &&
      contentType.toLowerCase().includes('text/event-stream') &&
      upstreamRes.body !== null;

    if (isSseResponse && upstreamRes.body) {
      await pipeSseResponse(
        upstreamRes.body,
        res,
        tap,
        requestId,
        cascade.markClientAborted,
        cascade.controller.signal,
      );

      const snap = tap.getSnapshot();
      const totalMs = round2(Math.max(0, nowFn() - startedAt));
      const metrics = computeLatencyMetrics({
        stream: true,
        totalMs,
        ttftMs: snap.ttftMs,
        completionTokens: snap.usage.completionTokens,
        hasOutput:
          snap.firstTokenAtMs !== null || snap.contentChars > 0 || snap.toolCallCount > 0,
      });

      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: true,
        statusCode: 200,
        outcome: cascade.isTimedOut()
          ? 'timeout'
          : cascade.isClientAborted()
            ? 'client_aborted'
            : 'ok',
        totalMs,
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
      });
      return;
    }

    // 非流式 JSON 响应透传
    const bodyText = await upstreamRes.text();
    const parsed = parseNonStreamResponse(bodyText);
    const totalMs = round2(Math.max(0, nowFn() - startedAt));
    const metrics = computeLatencyMetrics({
      stream: false,
      totalMs,
      ttftMs: null,
      completionTokens: parsed.usage.completionTokens,
      hasOutput: parsed.hasOutput,
    });

    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(upstreamRes.status, {
        'content-type': contentType || 'application/json; charset=utf-8',
        'x-request-id': requestId,
        'x-gateway-total-ms': String(totalMs),
      });
      res.end(bodyText);
    }

    logStore.record({
      requestId,
      timestamp,
      method: 'POST',
      path: '/v1/chat/completions',
      clientModel,
      upstreamModel,
      stream: false,
      statusCode: upstreamRes.status,
      outcome: 'ok',
      totalMs,
      ...metrics,
      ...parsed.usage,
      toolCallCount: parsed.toolCallCount,
      finishReason: parsed.finishReason,
    });
  } catch (err) {
    tap.flush();
    const snap = tap.getSnapshot();
    const totalMs = round2(Math.max(0, nowFn() - startedAt));
    const metrics = computeLatencyMetrics({
      stream: isStream,
      totalMs,
      ttftMs: snap.ttftMs,
      completionTokens: snap.usage.completionTokens,
      hasOutput:
        snap.firstTokenAtMs !== null || snap.contentChars > 0 || snap.toolCallCount > 0,
    });

    if (cascade.isClientAborted()) {
      if (!res.writableEnded) res.end();
      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: isStream,
        statusCode: res.headersSent ? statusCode : 499,
        outcome: 'client_aborted',
        totalMs,
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
      });
      return;
    }

    if (cascade.isTimedOut()) {
      const message = `Upstream inference timed out after ${config.requestTimeoutMs}ms`;
      sendOpenAIError(res, 504, message, 'gateway_timeout', requestId);
      if (!res.writableEnded) res.end();
      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: isStream,
        statusCode: 504,
        outcome: 'timeout',
        totalMs,
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
        errorMessage: message,
      });
      return;
    }

    const message =
      err instanceof Error
        ? `Upstream connection failed (${config.upstreamUrl}): ${err.message}`
        : 'Upstream connection failed';
    sendOpenAIError(res, 502, message, 'gateway_error', requestId);
    if (!res.writableEnded) res.end();
    logStore.record({
      requestId,
      timestamp,
      method: 'POST',
      path: '/v1/chat/completions',
      clientModel,
      upstreamModel,
      stream: isStream,
      statusCode: 502,
      outcome: 'upstream_error',
      totalMs,
      ...metrics,
      ...snap.usage,
      toolCallCount: snap.toolCallCount,
      finishReason: snap.finishReason,
      errorMessage: message,
    });
  } finally {
    cascade.cleanup();
  }
}
// #endregion minimal-proxy-server
