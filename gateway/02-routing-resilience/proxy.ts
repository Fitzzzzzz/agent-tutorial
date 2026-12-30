import http from 'node:http';
import crypto from 'node:crypto';
import type {
  GatewayRequestLog,
  ResilientGatewayConfig,
  RetryPolicy,
  UpstreamTarget,
} from './types.js';
import { CircuitBreakerRegistry, type AcquireResult } from './circuit-breaker.js';
import { ModelRouter, type ResolvedCandidate } from './router.js';
import {
  SseTapParser,
  computeLatencyMetrics,
  parseNonStreamResponse,
} from './sse-tap.js';
import { AccessLogStore } from './logger.js';

export interface ResilientProxyDeps {
  logStore?: AccessLogStore;
  breakers?: CircuitBreakerRegistry;
  router?: ModelRouter;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn?: () => number;
  onFallback?: (info: {
    requestId: string;
    fromUpstream: string;
    toUpstream?: string;
    reason: string;
  }) => void;
}

export interface ResilientProxyServerHandle {
  server: http.Server;
  logStore: AccessLogStore;
  breakers: CircuitBreakerRegistry;
  router: ModelRouter;
}

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

export function computeBackoffDelay(
  attemptIndex: number,
  retry: RetryPolicy,
  randomFn: () => number = Math.random,
): number {
  const base = Math.max(0, retry.baseDelayMs);
  const max = Math.max(base, retry.maxDelayMs);
  if (base === 0 || max === 0) return 0;

  const exponent = Math.max(0, Math.floor(attemptIndex));
  const raw = Math.min(max, base * Math.pow(2, exponent));
  const jitterRatio = Math.max(0, Math.min(1, retry.jitterRatio));
  if (jitterRatio === 0) {
    return Math.round(raw);
  }

  const rand = Math.max(0, Math.min(1, randomFn()));
  const factor = 1 + (rand * 2 - 1) * jitterRatio;
  return Math.min(max, Math.max(0, Math.round(raw * factor)));
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds limit of ${limit} bytes`);
  }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error('sleep_aborted'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('sleep_aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sendOpenAIError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  type: string,
  requestId: string,
  options?: {
    code?: string | null;
    extraHeaders?: Record<string, string>;
  },
): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId,
    ...(options?.extraHeaders ?? {}),
  });
  res.end(
    JSON.stringify({
      error: {
        message,
        type,
        code: options?.code ?? null,
      },
    }),
  );
}

async function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<string> {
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
  if (
    typeof incoming === 'string' &&
    incoming.trim().length > 0 &&
    incoming.length <= 128
  ) {
    return incoming.trim();
  }
  return `gwreq-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function buildUpstreamHeaders(
  req: http.IncomingMessage,
  upstream: UpstreamTarget,
  requestId: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-request-id': requestId,
  };
  const upstreamKey = upstream.apiKey?.trim();
  if (upstreamKey) {
    headers.authorization = `Bearer ${upstreamKey}`;
  } else if (
    typeof req.headers.authorization === 'string' &&
    req.headers.authorization.trim().length > 0
  ) {
    headers.authorization = req.headers.authorization.trim();
  }
  return headers;
}

function buildGatewayHeaders(params: {
  requestId: string;
  upstreamId: string;
  attempts: number;
  fallbackUsed: boolean;
  routeAlias: string;
}): Record<string, string> {
  return {
    'x-request-id': params.requestId,
    'x-gateway-upstream': params.upstreamId,
    'x-gateway-attempts': String(params.attempts),
    'x-gateway-fallback': String(params.fallbackUsed),
    'x-gateway-route': params.routeAlias,
  };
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

interface RequestAbortState {
  controller: AbortController;
  isClientAborted: () => boolean;
  isTimedOut: () => boolean;
  markClientAborted: () => void;
  cleanup: () => void;
}

function createRequestAbortState(
  res: http.ServerResponse,
  requestTimeoutMs: number,
): RequestAbortState {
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
  }, requestTimeoutMs);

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

interface AttemptSignalHandle {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
}

function createAttemptSignal(
  overallSignal: AbortSignal,
  timeoutMs: number,
): AttemptSignalHandle {
  const controller = new AbortController();
  let attemptTimedOut = false;

  const onOverallAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(overallSignal.reason);
    }
  };

  if (overallSignal.aborted) {
    controller.abort(overallSignal.reason);
  } else {
    overallSignal.addEventListener('abort', onOverallAbort, { once: true });
  }

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      attemptTimedOut = true;
      controller.abort(new Error('attempt_timeout'));
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => attemptTimedOut,
    cleanup: () => {
      clearTimeout(timer);
      overallSignal.removeEventListener('abort', onOverallAbort);
    },
  };
}

interface DispatchContext {
  req: http.IncomingMessage;
  body: Record<string, unknown>;
  isStream: boolean;
  candidates: ResolvedCandidate[];
  config: ResilientGatewayConfig;
  breakers: CircuitBreakerRegistry;
  fetchFn: typeof fetch;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn: () => number;
  abortState: RequestAbortState;
  requestId: string;
  onFallback?: ResilientProxyDeps['onFallback'];
}

type DispatchResult =
  | {
      kind: 'response';
      candidate: ResolvedCandidate;
      permit: AcquireResult;
      upstreamRes: Response;
      attemptHandle: AttemptSignalHandle;
      attempts: number;
      fallbackUsed: boolean;
      attemptErrors: string[];
    }
  | {
      kind: 'circuit_open';
      attempts: 0;
      retryAfterMs: number;
      attemptErrors: string[];
    }
  | {
      kind: 'client_aborted';
      attempts: number;
      fallbackUsed: boolean;
      lastCandidate?: ResolvedCandidate;
      attemptErrors: string[];
    }
  | {
      kind: 'timeout';
      attempts: number;
      fallbackUsed: boolean;
      lastCandidate?: ResolvedCandidate;
      errorMessage: string;
      attemptErrors: string[];
    }
  | {
      kind: 'failed';
      attempts: number;
      fallbackUsed: boolean;
      lastCandidate?: ResolvedCandidate;
      statusCode: number;
      errorMessage: string;
      attemptErrors: string[];
    };

function buildForwardedPayload(
  body: Record<string, unknown>,
  model: string,
  isStream: boolean,
): string {
  const forwarded: Record<string, unknown> = { ...body, model };
  if (isStream && forwarded.stream_options === undefined) {
    forwarded.stream_options = { include_usage: true };
  }
  return JSON.stringify(forwarded);
}

// #region resilient-dispatch
/**
 * 容错分发核心（仅在首字节发往客户端之前执行重试与 Fallback）：
 * 1. 按候选优先级依次向熔断器申请许可；熔断打开的上游直接 O(1) 跳过。
 * 2. 对可重试故障（408/429/500/502/503/504、网络异常、单次超时）执行带抖动的指数退避重试；
 *    若当前是 half_open 探测许可，绝不重复重试同上游，失败后立刻重开熔断并切换下一候选。
 * 3. 非可重试响应（2xx 或 400/401/403/404 等客户端错误）直接交由响应透传阶段处理，
 *    一旦进入流式写出则严格禁止中途拼接其他上游的 Token。
 */
async function dispatchWithResilience(ctx: DispatchContext): Promise<DispatchResult> {
  const {
    req, body, isStream, candidates, config, breakers,
    fetchFn, sleepFn, randomFn, abortState, requestId, onFallback,
  } = ctx;

  let attempts = 0;
  let skippedByCircuit = 0;
  let skippedByHalfOpen = false;
  let minRetryAfterMs: number | null = null;
  let lastCandidate: ResolvedCandidate | undefined;
  let lastFallbackUsed = false;
  let lastFailedStatus = 502;
  let lastFailedError = '';
  const attemptErrors: string[] = [];
  const timeoutMsg = `Request timed out after ${config.requestTimeoutMs}ms`;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const nextCandidate = candidates[i + 1];
    if (abortState.isClientAborted()) {
      return { kind: 'client_aborted', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors };
    }
    if (abortState.isTimedOut()) {
      return { kind: 'timeout', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors, errorMessage: timeoutMsg };
    }

    const permit = breakers.acquire(candidate.upstream.id);
    if (!permit.allowed) {
      skippedByCircuit += 1;
      if (permit.state === 'half_open') skippedByHalfOpen = true;
      if (permit.retryAfterMs > 0) {
        minRetryAfterMs = minRetryAfterMs === null
          ? permit.retryAfterMs
          : Math.min(minRetryAfterMs, permit.retryAfterMs);
      }
      const skipReason = `circuit_${permit.state}`;
      attemptErrors.push(`${candidate.upstream.id}: ${skipReason}`);
      if (nextCandidate) {
        onFallback?.({
          requestId, fromUpstream: candidate.upstream.id,
          toUpstream: nextCandidate.upstream.id, reason: skipReason,
        });
      }
      continue;
    }

    const maxAttempts = permit.probe ? 1 : 1 + Math.max(0, Math.floor(config.retry.maxRetriesPerTarget));
    const fallbackUsed = candidate.isFallback || i > 0;
    const bodyJson = buildForwardedPayload(body, candidate.model, isStream);
    const upstreamUrl = `${candidate.upstream.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const attemptTimeoutMs = candidate.upstream.timeoutMs ?? config.requestTimeoutMs;
    let candidateLastError = '';
    let candidateLastStatus = 502;

    for (let attemptIdx = 0; attemptIdx < maxAttempts; attemptIdx += 1) {
      attempts += 1;
      lastCandidate = candidate;
      lastFallbackUsed = fallbackUsed;
      const attemptHandle = createAttemptSignal(abortState.controller.signal, attemptTimeoutMs);
      let upstreamRes: Response | null = null;

      try {
        upstreamRes = await fetchFn(upstreamUrl, {
          method: 'POST',
          headers: buildUpstreamHeaders(req, candidate.upstream, requestId),
          body: bodyJson,
          signal: attemptHandle.signal,
        });
      } catch (err) {
        attemptHandle.cleanup();
        if (abortState.isClientAborted()) {
          if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
          return { kind: 'client_aborted', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors };
        }
        if (abortState.isTimedOut()) {
          breakers.recordFailure(candidate.upstream.id, 'request_timeout');
          attemptErrors.push(`${candidate.upstream.id}: request_timeout`);
          return { kind: 'timeout', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors, errorMessage: timeoutMsg };
        }
        candidateLastStatus = attemptHandle.isTimedOut() ? 504 : 502;
        candidateLastError = attemptHandle.isTimedOut()
          ? `timeout(${attemptTimeoutMs}ms)`
          : err instanceof Error ? err.message : 'network_error';
        attemptErrors.push(`${candidate.upstream.id}[#${attemptIdx + 1}]: ${candidateLastError}`);
      }

      if (upstreamRes) {
        if (upstreamRes.ok || !isRetryableStatus(upstreamRes.status)) {
          return {
            kind: 'response', candidate, permit, upstreamRes, attemptHandle,
            attempts, fallbackUsed, attemptErrors,
          };
        }
        const errSnippet = (await upstreamRes.text().catch(() => '')).slice(0, 160).trim();
        attemptHandle.cleanup();
        candidateLastStatus = upstreamRes.status;
        candidateLastError = errSnippet ? `HTTP ${upstreamRes.status}: ${errSnippet}` : `HTTP ${upstreamRes.status}`;
        attemptErrors.push(`${candidate.upstream.id}[#${attemptIdx + 1}]: ${candidateLastError}`);
      }

      if (attemptIdx + 1 < maxAttempts) {
        const delayMs = computeBackoffDelay(attemptIdx, config.retry, randomFn);
        await sleepFn(delayMs, abortState.controller.signal).catch(() => {});
        if (abortState.isClientAborted()) {
          if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
          return { kind: 'client_aborted', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors };
        }
        if (abortState.isTimedOut()) {
          breakers.recordFailure(candidate.upstream.id, 'request_timeout');
          return { kind: 'timeout', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, attemptErrors, errorMessage: timeoutMsg };
        }
      }
    }

    breakers.recordFailure(candidate.upstream.id, candidateLastError || `HTTP ${candidateLastStatus}`);
    lastFailedStatus = candidateLastStatus;
    lastFailedError = candidateLastError || `HTTP ${candidateLastStatus}`;
    if (nextCandidate) {
      onFallback?.({
        requestId, fromUpstream: candidate.upstream.id,
        toUpstream: nextCandidate.upstream.id, reason: lastFailedError,
      });
    }
  }

  if (attempts === 0 && skippedByCircuit > 0) {
    return {
      kind: 'circuit_open', attempts: 0, attemptErrors,
      retryAfterMs: minRetryAfterMs ?? (skippedByHalfOpen ? 1000 : config.circuitBreaker.cooldownMs),
    };
  }
  return {
    kind: 'failed', attempts, fallbackUsed: lastFallbackUsed, lastCandidate, statusCode: lastFailedStatus,
    errorMessage: lastFailedError || 'All upstream candidates failed', attemptErrors,
  };
}
// #endregion resilient-dispatch

async function pipeSseResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  res: http.ServerResponse,
  tap: SseTapParser,
  headers: Record<string, string>,
  onClientDisconnect: () => void,
  signal?: AbortSignal,
): Promise<void> {
  if (res.destroyed || res.writableEnded || signal?.aborted) {
    if (!signal?.aborted) {
      onClientDisconnect();
    }
    await upstreamBody.cancel().catch(() => {});
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    ...headers,
  });
  res.flushHeaders();

  const reader = upstreamBody.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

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
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

function buildBaseLog(params: {
  requestId: string;
  timestamp: string;
  clientModel: string;
  routeAlias: string;
  upstreamId: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: GatewayRequestLog['outcome'];
  attempts: number;
  fallbackUsed: boolean;
  attemptErrors?: string[];
  totalMs: number;
  errorMessage?: string;
}): GatewayRequestLog {
  return {
    requestId: params.requestId,
    timestamp: params.timestamp,
    method: 'POST',
    path: '/v1/chat/completions',
    clientModel: params.clientModel,
    routeAlias: params.routeAlias,
    upstreamId: params.upstreamId,
    upstreamModel: params.upstreamModel,
    stream: params.stream,
    statusCode: params.statusCode,
    outcome: params.outcome,
    attempts: params.attempts,
    fallbackUsed: params.fallbackUsed,
    ...(params.attemptErrors && params.attemptErrors.length > 0
      ? { attemptErrors: params.attemptErrors }
      : {}),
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
    ...(params.errorMessage !== undefined
      ? { errorMessage: params.errorMessage }
      : {}),
  };
}

interface ServerRuntimeContext {
  config: ResilientGatewayConfig;
  logStore: AccessLogStore;
  breakers: CircuitBreakerRegistry;
  router: ModelRouter;
  fetchFn: typeof fetch;
  nowFn: () => number;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn: () => number;
  onFallback?: ResilientProxyDeps['onFallback'];
}

export function createResilientProxyServer(
  rawConfig: ResilientGatewayConfig,
  deps: ResilientProxyDeps = {},
): ResilientProxyServerHandle {
  const normalizedUpstreams = rawConfig.upstreams.map((u) => ({
    ...u,
    baseUrl: u.baseUrl.replace(/\/+$/, ''),
  }));
  const config: ResilientGatewayConfig = {
    ...rawConfig,
    upstreams: normalizedUpstreams,
  };

  const nowFn = deps.nowFn ?? (() => Date.now());
  const logStore = deps.logStore ?? new AccessLogStore({ logDir: config.logDir });
  const breakers =
    deps.breakers ??
    new CircuitBreakerRegistry(config.upstreams, config.circuitBreaker, { nowFn });
  const router =
    deps.router ??
    new ModelRouter(config.upstreams, config.routes, config.defaultRoute);
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const randomFn = deps.randomFn ?? Math.random;

  const runtimeCtx: ServerRuntimeContext = {
    config,
    logStore,
    breakers,
    router,
    fetchFn,
    nowFn,
    sleepFn,
    randomFn,
    onFallback: deps.onFallback,
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, runtimeCtx).catch((err) => {
      const requestId = generateRequestId(req);
      const message = err instanceof Error ? err.message : 'Internal gateway error';
      sendOpenAIError(res, 500, message, 'gateway_error', requestId);
      if (!res.writableEnded && !res.destroyed) res.end();
    });
  });

  return { server, logStore, breakers, router };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ServerRuntimeContext,
): Promise<void> {
  const { config, logStore, breakers, router } = ctx;
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  const requestId = generateRequestId(req);

  if (method === 'GET' && pathname === '/health') {
    const snapshots = breakers.getSnapshots();
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        status: 'ok',
        defaultRoute: config.defaultRoute,
        upstreams: snapshots.map((s) => ({ id: s.id, state: s.state })),
      }),
    );
    return;
  }

  if (method === 'GET' && pathname === '/v1/models') {
    const logicalModels = router.listLogicalModels();
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': requestId,
    });
    res.end(
      JSON.stringify({
        object: 'list',
        data: logicalModels.map((id) => ({
          id,
          object: 'model',
          owned_by: 'gateway',
        })),
      }),
    );
    return;
  }

  if (method === 'GET' && pathname === '/gateway/upstreams') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ upstreams: breakers.getSnapshots() }, null, 2));
    return;
  }

  if (method === 'GET' && pathname === '/gateway/routes') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify(
        { defaultRoute: config.defaultRoute, routes: router.getRoutes() },
        null,
        2,
      ),
    );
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

  if (method === 'POST' && pathname === '/v1/chat/completions') {
    await handleChatCompletions(req, res, ctx, requestId);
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
  ctx: ServerRuntimeContext,
  requestId: string,
): Promise<void> {
  const { config, logStore, breakers, router, fetchFn, nowFn, sleepFn, randomFn, onFallback } =
    ctx;
  const startedAt = nowFn();
  const timestamp = new Date(startedAt).toISOString();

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
        routeAlias: '',
        upstreamId: 'none',
        upstreamModel: '',
        stream: false,
        statusCode: status,
        outcome: 'bad_request',
        attempts: 0,
        fallbackUsed: false,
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
        routeAlias: '',
        upstreamId: 'none',
        upstreamModel: '',
        stream: false,
        statusCode: 400,
        outcome: 'bad_request',
        attempts: 0,
        fallbackUsed: false,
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
        routeAlias: '',
        upstreamId: 'none',
        upstreamModel: '',
        stream: Boolean(body.stream),
        statusCode: 400,
        outcome: 'bad_request',
        attempts: 0,
        fallbackUsed: false,
        totalMs: round2(Math.max(0, nowFn() - startedAt)),
        errorMessage: message,
      }),
    );
    return;
  }

  const clientModel = typeof body.model === 'string' ? body.model : '';
  const isStream = body.stream === true;
  const resolution = router.resolve(clientModel);

  const abortState = createRequestAbortState(res, config.requestTimeoutMs);
  let activeAttemptCleanup: (() => void) | null = null;

  try {
    const dispatch = await dispatchWithResilience({
      req,
      body,
      isStream,
      candidates: resolution.candidates,
      config,
      breakers,
      fetchFn,
      sleepFn,
      randomFn,
      abortState,
      requestId,
      onFallback,
    });

    if (dispatch.kind === 'circuit_open') {
      const retryAfterSec = Math.max(1, Math.ceil(dispatch.retryAfterMs / 1000));
      const message = `All upstream circuits for route "${resolution.routeAlias}" are open; retry after ${retryAfterSec}s`;
      sendOpenAIError(res, 503, message, 'service_unavailable', requestId, {
        code: 'circuit_open',
        extraHeaders: {
          'retry-after': String(retryAfterSec),
          ...buildGatewayHeaders({
            requestId,
            upstreamId: 'none',
            attempts: 0,
            fallbackUsed: false,
            routeAlias: resolution.routeAlias,
          }),
        },
      });
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: 'none',
          upstreamModel: '',
          stream: isStream,
          statusCode: 503,
          outcome: 'circuit_open',
          attempts: 0,
          fallbackUsed: false,
          attemptErrors: dispatch.attemptErrors,
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
          errorMessage: message,
        }),
      );
      return;
    }

    if (dispatch.kind === 'client_aborted') {
      if (!res.writableEnded && !res.destroyed) res.end();
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: dispatch.lastCandidate?.upstream.id ?? 'none',
          upstreamModel: dispatch.lastCandidate?.model ?? '',
          stream: isStream,
          statusCode: 499,
          outcome: 'client_aborted',
          attempts: dispatch.attempts,
          fallbackUsed: dispatch.fallbackUsed,
          attemptErrors: dispatch.attemptErrors,
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
        }),
      );
      return;
    }

    if (dispatch.kind === 'timeout') {
      sendOpenAIError(res, 504, dispatch.errorMessage, 'gateway_timeout', requestId, {
        extraHeaders: buildGatewayHeaders({
          requestId,
          upstreamId: dispatch.lastCandidate?.upstream.id ?? 'none',
          attempts: dispatch.attempts,
          fallbackUsed: dispatch.fallbackUsed,
          routeAlias: resolution.routeAlias,
        }),
      });
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: dispatch.lastCandidate?.upstream.id ?? 'none',
          upstreamModel: dispatch.lastCandidate?.model ?? '',
          stream: isStream,
          statusCode: 504,
          outcome: 'timeout',
          attempts: dispatch.attempts,
          fallbackUsed: dispatch.fallbackUsed,
          attemptErrors: dispatch.attemptErrors,
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
          errorMessage: dispatch.errorMessage,
        }),
      );
      return;
    }

    if (dispatch.kind === 'failed') {
      const upstreamId = dispatch.lastCandidate?.upstream.id ?? 'none';
      const fallbackUsed = dispatch.fallbackUsed;
      sendOpenAIError(
        res,
        dispatch.statusCode,
        dispatch.errorMessage,
        dispatch.statusCode === 504 ? 'gateway_timeout' : 'gateway_error',
        requestId,
        {
          extraHeaders: buildGatewayHeaders({
            requestId,
            upstreamId,
            attempts: dispatch.attempts,
            fallbackUsed,
            routeAlias: resolution.routeAlias,
          }),
        },
      );
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId,
          upstreamModel: dispatch.lastCandidate?.model ?? '',
          stream: isStream,
          statusCode: dispatch.statusCode,
          outcome: dispatch.statusCode === 504 ? 'timeout' : 'upstream_error',
          attempts: dispatch.attempts,
          fallbackUsed,
          attemptErrors: dispatch.attemptErrors,
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
          errorMessage: dispatch.errorMessage,
        }),
      );
      return;
    }

    // Phase 2: 已拿到非重试 HTTP 响应（2xx 或非可重试 4xx），不再重试或切换上游
    const { candidate, permit, upstreamRes, attemptHandle, attempts, fallbackUsed, attemptErrors } =
      dispatch;
    activeAttemptCleanup = attemptHandle.cleanup;

    const gatewayHeaders = buildGatewayHeaders({
      requestId,
      upstreamId: candidate.upstream.id,
      attempts,
      fallbackUsed,
      routeAlias: resolution.routeAlias,
    });

    // 非可重试客户端错误（400/401/403/404/422 等）：直接透传，不记上游故障；若持有探测锁则释放
    if (!upstreamRes.ok) {
      let errorBody = '';
      try {
        errorBody = await upstreamRes.text();
      } catch {
        // 忽略读取错误体时的断连异常
      }
      if (permit.probe) {
        breakers.releaseProbe(candidate.upstream.id);
      }
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(upstreamRes.status, {
          'content-type':
            upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
          ...gatewayHeaders,
        });
        res.end(errorBody);
      }
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: candidate.upstream.id,
          upstreamModel: candidate.model,
          stream: isStream,
          statusCode: upstreamRes.status,
          outcome: abortState.isClientAborted() ? 'client_aborted' : 'upstream_error',
          attempts,
          fallbackUsed,
          attemptErrors,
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
      const tap = new SseTapParser({ startedAtMs: startedAt, now: nowFn });
      let streamError: unknown = null;
      try {
        await pipeSseResponse(
          upstreamRes.body,
          res,
          tap,
          gatewayHeaders,
          abortState.markClientAborted,
          attemptHandle.signal,
        );
      } catch (err) {
        streamError = err;
        tap.flush();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      }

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

      const timedOut = abortState.isTimedOut() || attemptHandle.isTimedOut();
      const clientAborted = abortState.isClientAborted();

      let outcome: GatewayRequestLog['outcome'];
      let errorMessage: string | undefined;
      let statusCode = 200;
      if (clientAborted) {
        if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
        statusCode = res.headersSent ? 200 : 499;
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        outcome = 'client_aborted';
      } else if (timedOut) {
        errorMessage = 'Upstream SSE stream timed out';
        breakers.recordFailure(candidate.upstream.id, errorMessage);
        if (!res.headersSent && !res.writableEnded) {
          sendOpenAIError(res, 504, errorMessage, 'gateway_timeout', requestId, {
            extraHeaders: gatewayHeaders,
          });
          statusCode = 504;
        } else {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          statusCode = res.headersSent ? res.statusCode : 504;
        }
        outcome = 'timeout';
      } else if (streamError !== null) {
        errorMessage =
          streamError instanceof Error
            ? `Upstream SSE stream interrupted: ${streamError.message}`
            : 'Upstream SSE stream interrupted';
        breakers.recordFailure(candidate.upstream.id, errorMessage);
        outcome = 'upstream_error';
      } else {
        breakers.recordSuccess(candidate.upstream.id);
        outcome = 'ok';
      }

      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        routeAlias: resolution.routeAlias,
        upstreamId: candidate.upstream.id,
        upstreamModel: candidate.model,
        stream: true,
        statusCode,
        outcome,
        attempts,
        fallbackUsed,
        ...(attemptErrors.length > 0 ? { attemptErrors } : {}),
        totalMs,
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      });
      return;
    }

    // 非流式 2xx JSON 响应透传
    let bodyText: string;
    try {
      bodyText = await upstreamRes.text();
    } catch (err) {
      const totalMs = round2(Math.max(0, nowFn() - startedAt));
      if (abortState.isClientAborted()) {
        if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
        if (!res.writableEnded && !res.destroyed) res.end();
        logStore.record(
          buildBaseLog({
            requestId,
            timestamp,
            clientModel,
            routeAlias: resolution.routeAlias,
            upstreamId: candidate.upstream.id,
            upstreamModel: candidate.model,
            stream: isStream,
            statusCode: 499,
            outcome: 'client_aborted',
            attempts,
            fallbackUsed,
            attemptErrors,
            totalMs,
          }),
        );
        return;
      }
      const timedOut = abortState.isTimedOut() || attemptHandle.isTimedOut();
      const status = timedOut ? 504 : 502;
      const message =
        err instanceof Error ? err.message : 'Failed to read upstream response body';
      breakers.recordFailure(candidate.upstream.id, message);
      sendOpenAIError(
        res,
        status,
        message,
        timedOut ? 'gateway_timeout' : 'gateway_error',
        requestId,
        { extraHeaders: gatewayHeaders },
      );
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: candidate.upstream.id,
          upstreamModel: candidate.model,
          stream: isStream,
          statusCode: status,
          outcome: timedOut ? 'timeout' : 'upstream_error',
          attempts,
          fallbackUsed,
          attemptErrors,
          totalMs,
          errorMessage: message,
        }),
      );
      return;
    }

    breakers.recordSuccess(candidate.upstream.id);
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
        ...gatewayHeaders,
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
      routeAlias: resolution.routeAlias,
      upstreamId: candidate.upstream.id,
      upstreamModel: candidate.model,
      stream: false,
      statusCode: upstreamRes.status,
      outcome: 'ok',
      attempts,
      fallbackUsed,
      ...(attemptErrors.length > 0 ? { attemptErrors } : {}),
      totalMs,
      ...metrics,
      ...parsed.usage,
      toolCallCount: parsed.toolCallCount,
      finishReason: parsed.finishReason,
    });
  } finally {
    activeAttemptCleanup?.();
    abortState.cleanup();
  }
}
