import http from 'node:http';
import crypto from 'node:crypto';
import type {
  AffinityStatus,
  AgentGatewayConfig,
  CreateKeyInput,
  GatewayRequestLog,
  GuardrailFinding,
  RateLimitSnapshot,
  RetryPolicy,
  UpstreamTarget,
  VirtualKeyPublicView,
} from './types.js';
import {
  VirtualKeyStore,
  extractBearerToken,
  verifyAdminKey,
} from './auth.js';
import {
  DualTokenBucketLimiter,
  estimateRequestTokens,
  type RateLimitReservation,
} from './rate-limiter.js';
import {
  BudgetLedger,
  estimateMaxCostUsd,
  type BudgetReservation,
} from './budget.js';
import { CircuitBreakerRegistry, type AcquireResult } from './circuit-breaker.js';
import {
  ModelRouter,
  computeAffinityKey,
  type ResolvedCandidate,
  type RouteResolution,
} from './router.js';
import {
  OutputSecretAuditor,
  formatGuardrailsHeader,
  inspectInputMessages,
} from './guardrails.js';
import {
  SseTapParser,
  computeLatencyMetrics,
  parseNonStreamResponse,
} from './sse-tap.js';
import { AccessLogStore } from './logger.js';

export interface AgentGatewayDeps {
  keyStore?: VirtualKeyStore;
  rateLimiter?: DualTokenBucketLimiter;
  budgetLedger?: BudgetLedger;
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
  onGovernanceEvent?: (event: {
    kind:
      | 'auth'
      | 'acl'
      | 'ratelimit'
      | 'budget'
      | 'admin'
      | 'guardrail'
      | 'affinity';
    requestId: string;
    detail: string;
  }) => void;
}

export interface AgentGatewayServerHandle {
  server: http.Server;
  keyStore: VirtualKeyStore;
  rateLimiter: DualTokenBucketLimiter;
  budgetLedger: BudgetLedger;
  logStore: AccessLogStore;
  breakers: CircuitBreakerRegistry;
  router: ModelRouter;
  initialIssuedKeys: Array<{ key: VirtualKeyPublicView; rawKey: string }>;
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

function extractHeaderId(
  raw: string | string[] | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return undefined;
  return trimmed;
}

function extractAgentStep(
  raw: string | string[] | undefined,
): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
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

/**
 * 构建发往上游的请求头：
 * 严禁透传客户端的虚拟 Key（gw-...）！仅当上游自身配置了 apiKey 时才附加 Authorization。
 */
function buildUpstreamHeaders(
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
  }
  return headers;
}

function buildRateLimitHeaders(
  snapshot: RateLimitSnapshot,
  includeRetryAfter = false,
): Record<string, string> {
  const headers: Record<string, string> = {
    'x-ratelimit-limit-requests': String(snapshot.rpmLimit),
    'x-ratelimit-remaining-requests': String(snapshot.rpmRemaining),
    'x-ratelimit-limit-tokens': String(snapshot.tpmLimit),
    'x-ratelimit-remaining-tokens': String(snapshot.tpmRemaining),
  };
  if (includeRetryAfter) {
    headers['retry-after'] = String(Math.max(1, snapshot.retryAfterSec));
  }
  if (snapshot.reason) {
    headers['x-ratelimit-reason'] = snapshot.reason;
  }
  return headers;
}

function buildGatewayHeaders(params: {
  requestId: string;
  tenantId: string;
  upstreamId: string;
  attempts: number;
  fallbackUsed: boolean;
  routeAlias: string;
  affinityStatus: AffinityStatus;
  rateLimitSnapshot?: RateLimitSnapshot;
  traceId?: string;
  guardrailsHeader?: string;
  costUsd?: number;
}): Record<string, string> {
  return {
    'x-request-id': params.requestId,
    'x-gateway-tenant': params.tenantId,
    'x-gateway-route': params.routeAlias,
    'x-gateway-upstream': params.upstreamId,
    'x-gateway-attempts': String(params.attempts),
    'x-gateway-fallback': String(params.fallbackUsed),
    'x-gateway-affinity': params.affinityStatus,
    ...(params.traceId ? { 'x-trace-id': params.traceId } : {}),
    ...(params.guardrailsHeader
      ? { 'x-gateway-guardrails': params.guardrailsHeader }
      : {}),
    ...(params.rateLimitSnapshot
      ? buildRateLimitHeaders(params.rateLimitSnapshot)
      : {}),
    ...(params.costUsd !== undefined
      ? { 'x-gateway-cost-usd': String(params.costUsd) }
      : {}),
  };
}

function computeEffectiveAffinityStatus(
  resolution: RouteResolution,
  servingCandidate?: ResolvedCandidate,
): AffinityStatus {
  if (
    resolution.affinityStatus === 'hit' &&
    servingCandidate &&
    resolution.pinnedUpstreamId &&
    servingCandidate.upstream.id !== resolution.pinnedUpstreamId
  ) {
    return 'fallback';
  }
  return resolution.affinityStatus;
}

function auditNonStreamOutput(
  bodyText: string,
  auditor: OutputSecretAuditor,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    auditor.feed(bodyText);
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    auditor.feed(bodyText);
    return;
  }

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.choices)) {
    auditor.feed(bodyText);
    return;
  }

  for (const rawChoice of obj.choices) {
    if (!rawChoice || typeof rawChoice !== 'object') continue;
    const choice = rawChoice as Record<string, unknown>;
    const rawMessage = choice.message;
    if (!rawMessage || typeof rawMessage !== 'object') continue;
    const message = rawMessage as Record<string, unknown>;

    if (typeof message.content === 'string' && message.content.length > 0) {
      auditor.feed(message.content);
      auditor.feed('\n');
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (
          part &&
          typeof part === 'object' &&
          !Array.isArray(part) &&
          typeof (part as Record<string, unknown>).text === 'string'
        ) {
          auditor.feed((part as Record<string, unknown>).text as string);
          auditor.feed('\n');
        }
      }
    }

    if (
      typeof message.reasoning_content === 'string' &&
      message.reasoning_content.length > 0
    ) {
      auditor.feed(message.reasoning_content);
      auditor.feed('\n');
    }

    if (typeof message.reasoning === 'string' && message.reasoning.length > 0) {
      auditor.feed(message.reasoning);
      auditor.feed('\n');
    }

    if (Array.isArray(message.tool_calls)) {
      for (const rawTc of message.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue;
        const fn = (rawTc as Record<string, unknown>).function;
        if (fn && typeof fn === 'object') {
          const args = (fn as Record<string, unknown>).arguments;
          if (typeof args === 'string' && args.length > 0) {
            auditor.feed(args);
            auditor.feed('\n');
          }
        }
      }
    }
  }
}

function estimateCompletionReserve(body: Record<string, unknown>): number {
  const rawMaxTokens =
    typeof body.max_completion_tokens === 'number' &&
    Number.isFinite(body.max_completion_tokens) &&
    body.max_completion_tokens > 0
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number' &&
          Number.isFinite(body.max_tokens) &&
          body.max_tokens > 0
        ? body.max_tokens
        : 512;
  return Math.min(Math.ceil(rawMaxTokens), 2048);
}

function authenticateAdmin(
  req: http.IncomingMessage,
  expectedAdminKey: string,
): boolean {
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer && verifyAdminKey(bearer, expectedAdminKey)) {
    return true;
  }
  const headerKey = req.headers['x-admin-key'];
  if (
    typeof headerKey === 'string' &&
    verifyAdminKey(headerKey.trim(), expectedAdminKey)
  ) {
    return true;
  }
  return false;
}

function computeTenantBudgets(
  keys: VirtualKeyPublicView[],
): Map<string, number | null> {
  const map = new Map<string, number | null>();
  for (const key of keys) {
    if (!map.has(key.tenantId)) {
      map.set(key.tenantId, key.budgetUsd);
      continue;
    }
    const current = map.get(key.tenantId) ?? null;
    if (key.budgetUsd !== null) {
      map.set(
        key.tenantId,
        current === null ? key.budgetUsd : Math.min(current, key.budgetUsd),
      );
    }
  }
  return map;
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
  body: Record<string, unknown>;
  isStream: boolean;
  candidates: ResolvedCandidate[];
  config: AgentGatewayConfig;
  breakers: CircuitBreakerRegistry;
  fetchFn: typeof fetch;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn: () => number;
  abortState: RequestAbortState;
  requestId: string;
  onFallback?: AgentGatewayDeps['onFallback'];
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
  if (isStream) {
    const existingStreamOptions =
      forwarded.stream_options &&
      typeof forwarded.stream_options === 'object' &&
      !Array.isArray(forwarded.stream_options)
        ? (forwarded.stream_options as Record<string, unknown>)
        : {};
    forwarded.stream_options = {
      ...existingStreamOptions,
      include_usage: true,
    };
  }
  return JSON.stringify(forwarded);
}

async function dispatchWithResilience(
  ctx: DispatchContext,
): Promise<DispatchResult> {
  const {
    body,
    isStream,
    candidates,
    config,
    breakers,
    fetchFn,
    sleepFn,
    randomFn,
    abortState,
    requestId,
    onFallback,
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
      return {
        kind: 'client_aborted',
        attempts,
        fallbackUsed: lastFallbackUsed,
        lastCandidate,
        attemptErrors,
      };
    }
    if (abortState.isTimedOut()) {
      return {
        kind: 'timeout',
        attempts,
        fallbackUsed: lastFallbackUsed,
        lastCandidate,
        attemptErrors,
        errorMessage: timeoutMsg,
      };
    }

    const permit = breakers.acquire(candidate.upstream.id);
    if (!permit.allowed) {
      skippedByCircuit += 1;
      if (permit.state === 'half_open') skippedByHalfOpen = true;
      if (permit.retryAfterMs > 0) {
        minRetryAfterMs =
          minRetryAfterMs === null
            ? permit.retryAfterMs
            : Math.min(minRetryAfterMs, permit.retryAfterMs);
      }
      const skipReason = `circuit_${permit.state}`;
      attemptErrors.push(`${candidate.upstream.id}: ${skipReason}`);
      if (nextCandidate) {
        onFallback?.({
          requestId,
          fromUpstream: candidate.upstream.id,
          toUpstream: nextCandidate.upstream.id,
          reason: skipReason,
        });
      }
      continue;
    }

    const maxAttempts = permit.probe
      ? 1
      : 1 + Math.max(0, Math.floor(config.retry.maxRetriesPerTarget));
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
      const attemptHandle = createAttemptSignal(
        abortState.controller.signal,
        attemptTimeoutMs,
      );
      let upstreamRes: Response | null = null;

      try {
        upstreamRes = await fetchFn(upstreamUrl, {
          method: 'POST',
          headers: buildUpstreamHeaders(candidate.upstream, requestId),
          body: bodyJson,
          signal: attemptHandle.signal,
        });
      } catch (err) {
        attemptHandle.cleanup();
        if (abortState.isClientAborted()) {
          if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
          return {
            kind: 'client_aborted',
            attempts,
            fallbackUsed: lastFallbackUsed,
            lastCandidate,
            attemptErrors,
          };
        }
        if (abortState.isTimedOut()) {
          breakers.recordFailure(candidate.upstream.id, 'request_timeout');
          attemptErrors.push(`${candidate.upstream.id}: request_timeout`);
          return {
            kind: 'timeout',
            attempts,
            fallbackUsed: lastFallbackUsed,
            lastCandidate,
            attemptErrors,
            errorMessage: timeoutMsg,
          };
        }
        candidateLastStatus = attemptHandle.isTimedOut() ? 504 : 502;
        candidateLastError = attemptHandle.isTimedOut()
          ? `timeout(${attemptTimeoutMs}ms)`
          : err instanceof Error
            ? err.message
            : 'network_error';
        attemptErrors.push(
          `${candidate.upstream.id}[#${attemptIdx + 1}]: ${candidateLastError}`,
        );
      }

      if (upstreamRes) {
        if (upstreamRes.ok || !isRetryableStatus(upstreamRes.status)) {
          return {
            kind: 'response',
            candidate,
            permit,
            upstreamRes,
            attemptHandle,
            attempts,
            fallbackUsed,
            attemptErrors,
          };
        }
        const errSnippet = (await upstreamRes.text().catch(() => ''))
          .slice(0, 160)
          .trim();
        attemptHandle.cleanup();
        candidateLastStatus = upstreamRes.status;
        candidateLastError = errSnippet
          ? `HTTP ${upstreamRes.status}: ${errSnippet}`
          : `HTTP ${upstreamRes.status}`;
        attemptErrors.push(
          `${candidate.upstream.id}[#${attemptIdx + 1}]: ${candidateLastError}`,
        );
      }

      if (attemptIdx + 1 < maxAttempts) {
        const delayMs = computeBackoffDelay(attemptIdx, config.retry, randomFn);
        await sleepFn(delayMs, abortState.controller.signal).catch(() => {});
        if (abortState.isClientAborted()) {
          if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
          return {
            kind: 'client_aborted',
            attempts,
            fallbackUsed: lastFallbackUsed,
            lastCandidate,
            attemptErrors,
          };
        }
        if (abortState.isTimedOut()) {
          breakers.recordFailure(candidate.upstream.id, 'request_timeout');
          return {
            kind: 'timeout',
            attempts,
            fallbackUsed: lastFallbackUsed,
            lastCandidate,
            attemptErrors,
            errorMessage: timeoutMsg,
          };
        }
      }
    }

    breakers.recordFailure(
      candidate.upstream.id,
      candidateLastError || `HTTP ${candidateLastStatus}`,
    );
    lastFailedStatus = candidateLastStatus;
    lastFailedError = candidateLastError || `HTTP ${candidateLastStatus}`;
    if (nextCandidate) {
      onFallback?.({
        requestId,
        fromUpstream: candidate.upstream.id,
        toUpstream: nextCandidate.upstream.id,
        reason: lastFailedError,
      });
    }
  }

  if (attempts === 0 && skippedByCircuit > 0) {
    return {
      kind: 'circuit_open',
      attempts: 0,
      attemptErrors,
      retryAfterMs:
        minRetryAfterMs ??
        (skippedByHalfOpen ? 1000 : config.circuitBreaker.cooldownMs),
    };
  }
  return {
    kind: 'failed',
    attempts,
    fallbackUsed: lastFallbackUsed,
    lastCandidate,
    statusCode: lastFailedStatus,
    errorMessage: lastFailedError || 'All upstream candidates failed',
    attemptErrors,
  };
}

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
}

function buildBaseLog(params: {
  requestId: string;
  timestamp: string;
  tenantId: string;
  keyId: string;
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
  costUsd?: number;
  rateLimitReason?: 'rpm_exceeded' | 'tpm_exceeded';
  errorMessage?: string;
  traceId?: string;
  sessionId?: string;
  agentStep?: number;
  affinityKey?: string;
  affinityStatus?: AffinityStatus;
  guardrailFindings?: GuardrailFinding[];
}): GatewayRequestLog {
  return {
    requestId: params.requestId,
    timestamp: params.timestamp,
    method: 'POST',
    path: '/v1/chat/completions',
    tenantId: params.tenantId,
    keyId: params.keyId,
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
    costUsd: params.costUsd ?? 0,
    ...(params.rateLimitReason !== undefined
      ? { rateLimitReason: params.rateLimitReason }
      : {}),
    toolCallCount: 0,
    finishReason: null,
    ...(params.errorMessage !== undefined
      ? { errorMessage: params.errorMessage }
      : {}),
    ...(params.traceId !== undefined ? { traceId: params.traceId } : {}),
    ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
    ...(params.agentStep !== undefined ? { agentStep: params.agentStep } : {}),
    ...(params.affinityKey !== undefined
      ? { affinityKey: params.affinityKey }
      : {}),
    affinityStatus: params.affinityStatus ?? 'disabled',
    ...(params.guardrailFindings && params.guardrailFindings.length > 0
      ? { guardrailFindings: params.guardrailFindings }
      : {}),
  };
}

interface ServerRuntimeContext {
  config: AgentGatewayConfig;
  keyStore: VirtualKeyStore;
  rateLimiter: DualTokenBucketLimiter;
  budgetLedger: BudgetLedger;
  logStore: AccessLogStore;
  breakers: CircuitBreakerRegistry;
  router: ModelRouter;
  fetchFn: typeof fetch;
  nowFn: () => number;
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn: () => number;
  onFallback?: AgentGatewayDeps['onFallback'];
  onGovernanceEvent?: AgentGatewayDeps['onGovernanceEvent'];
}

interface AdmissionGranted {
  ok: true;
  key: VirtualKeyPublicView;
  body: Record<string, unknown>;
  clientModel: string;
  isStream: boolean;
  traceId?: string;
  sessionId?: string;
  agentStep?: number;
  inputFindings: GuardrailFinding[];
  resolution: RouteResolution;
  estimatedTokens: number;
  rateLimitReservation: RateLimitReservation;
  rateLimitSnapshot: RateLimitSnapshot;
  budgetReservation: BudgetReservation;
}

type AdmissionResult = AdmissionGranted | { ok: false };

function rejectAdmission(
  res: http.ServerResponse,
  ctx: ServerRuntimeContext,
  requestId: string,
  startedAt: number,
  timestamp: string,
  opts: {
    statusCode: number;
    type: string;
    code?: string;
    message: string;
    outcome: GatewayRequestLog['outcome'];
    tenantId?: string;
    keyId?: string;
    clientModel?: string;
    routeAlias?: string;
    stream?: boolean;
    rateLimitReason?: 'rpm_exceeded' | 'tpm_exceeded';
    traceId?: string;
    sessionId?: string;
    agentStep?: number;
    affinityKey?: string;
    guardrailFindings?: GuardrailFinding[];
    extraHeaders?: Record<string, string>;
  },
): { ok: false } {
  const mergedHeaders: Record<string, string> = {
    ...(opts.traceId ? { 'x-trace-id': opts.traceId } : {}),
    ...(opts.extraHeaders ?? {}),
  };
  sendOpenAIError(res, opts.statusCode, opts.message, opts.type, requestId, {
    code: opts.code ?? null,
    extraHeaders: mergedHeaders,
  });
  ctx.logStore.record(
    buildBaseLog({
      requestId,
      timestamp,
      tenantId: opts.tenantId ?? 'anonymous',
      keyId: opts.keyId ?? '',
      clientModel: opts.clientModel ?? '',
      routeAlias: opts.routeAlias ?? '',
      upstreamId: 'none',
      upstreamModel: '',
      stream: opts.stream ?? false,
      statusCode: opts.statusCode,
      outcome: opts.outcome,
      attempts: 0,
      fallbackUsed: false,
      totalMs: round2(Math.max(0, ctx.nowFn() - startedAt)),
      rateLimitReason: opts.rateLimitReason,
      errorMessage: opts.message,
      traceId: opts.traceId,
      sessionId: opts.sessionId,
      agentStep: opts.agentStep,
      affinityKey: opts.affinityKey,
      affinityStatus: 'disabled',
      guardrailFindings: opts.guardrailFindings,
    }),
  );
  return { ok: false };
}

// #region agent-aware-pipeline
/**
 * 7 步 Agent-Aware 准入流水线（对应全链路 9 步中的 Step 1~7，在任何上游调用之前执行）：
 * 1. 提取 Agent Trace 请求头（x-trace-id / x-session-id / x-agent-step），后续全路径回显 x-trace-id
 * 2. 虚拟 API Key 鉴权（401 authentication_error / invalid_api_key）
 * 3. 读取并校验 JSON 请求体与非空 messages（400 / 413）
 * 4. 输入安全护栏（密钥 / PII 脱敏或拦截、Prompt Injection 检测）：在限流与预算之前执行，被拦截绝不扣配额
 * 5. 会话/前缀亲和路由解析（computeAffinityKey + ModelRouter.resolve）与模型 ACL 校验（403）
 * 6. 双维度 RPM + TPM 令牌桶预扣（429 rate_limit_exceeded）
 * 7. 按候选路由最贵单价预占租户预算（429 insufficient_quota，失败立即回滚限流预扣）
 */
async function runAgentAwareAdmission(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ServerRuntimeContext,
  requestId: string,
  startedAt: number,
  timestamp: string,
): Promise<AdmissionResult> {
  const { config, keyStore, rateLimiter, budgetLedger, router, onGovernanceEvent } = ctx;

  // Step 1: 提取 Agent Trace 关联头（x-trace-id / x-session-id / x-agent-step）
  const traceId = extractHeaderId(req.headers['x-trace-id']);
  const sessionId = extractHeaderId(req.headers['x-session-id']);
  const agentStep = extractAgentStep(req.headers['x-agent-step']);
  const reject = (opts: Parameters<typeof rejectAdmission>[5]) =>
    rejectAdmission(res, ctx, requestId, startedAt, timestamp, {
      traceId, sessionId, agentStep, ...opts,
    });

  // Step 2: 虚拟 API Key 鉴权（401）
  const auth = keyStore.authenticate(req.headers.authorization);
  if (!auth.ok) {
    onGovernanceEvent?.({ kind: 'auth', requestId, detail: `${auth.reason}: ${auth.message}` });
    return reject({
      statusCode: 401, type: 'authentication_error', code: 'invalid_api_key',
      message: auth.message, outcome: 'unauthorized',
    });
  }
  const { key } = auth;

  // Step 3: 读取并校验请求体（400 / 413）
  let body: Record<string, unknown>;
  try {
    const rawBody = await readRequestBody(req, config.maxBodyBytes);
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    const statusCode = err instanceof BodyTooLargeError ? 413 : 400;
    const message = err instanceof Error ? err.message : 'Invalid JSON request body';
    return reject({
      statusCode, type: 'invalid_request_error', message, outcome: 'bad_request',
      tenantId: key.tenantId, keyId: key.id, extraHeaders: { 'x-gateway-tenant': key.tenantId },
    });
  }

  const clientModel = typeof body.model === 'string' ? body.model : '';
  const isStream = body.stream === true;
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return reject({
      statusCode: 400, type: 'invalid_request_error', message: '"messages" must be a non-empty array',
      outcome: 'bad_request', tenantId: key.tenantId, keyId: key.id, clientModel, stream: isStream,
      extraHeaders: { 'x-gateway-tenant': key.tenantId },
    });
  }

  // Step 4: 输入安全护栏（先于限流/预算，拦截绝不消耗配额；脱敏绝不原地修改原对象）
  const guardrail = inspectInputMessages(body.messages, config.guardrails);
  const guardrailsHeader = formatGuardrailsHeader(guardrail.findings);
  if (guardrail.blocked) {
    const message = guardrail.blockReason ?? 'Request blocked by input guardrail';
    onGovernanceEvent?.({ kind: 'guardrail', requestId, detail: message });
    return reject({
      statusCode: 400, type: 'content_policy_violation', code: 'guardrail_blocked', message,
      outcome: 'guardrail_blocked', tenantId: key.tenantId, keyId: key.id, clientModel,
      stream: isStream, guardrailFindings: guardrail.findings,
      extraHeaders: {
        'x-gateway-tenant': key.tenantId,
        ...(guardrailsHeader ? { 'x-gateway-guardrails': guardrailsHeader } : {}),
      },
    });
  }
  if (guardrail.findings.length > 0) {
    onGovernanceEvent?.({ kind: 'guardrail', requestId, detail: guardrailsHeader ?? 'guardrail_findings' });
  }
  const effectiveBody = guardrail.modified ? { ...body, messages: guardrail.messages } : body;

  // Step 5: 会话/前缀亲和路由解析 + 模型 ACL 白名单检查（403）
  const affinityKey = computeAffinityKey(sessionId, effectiveBody);
  const resolution = router.resolve(clientModel, affinityKey);
  if (!keyStore.authorizeModel(key, clientModel, resolution.routeAlias)) {
    const message = `Virtual key "${key.id}" is not allowed to access model "${clientModel || resolution.routeAlias}"`;
    onGovernanceEvent?.({ kind: 'acl', requestId, detail: message });
    return reject({
      statusCode: 403, type: 'permission_error', code: 'model_not_allowed', message,
      outcome: 'forbidden', tenantId: key.tenantId, keyId: key.id, clientModel,
      routeAlias: resolution.routeAlias, stream: isStream, affinityKey,
      guardrailFindings: guardrail.findings, extraHeaders: { 'x-gateway-tenant': key.tenantId },
    });
  }

  // Step 6: 双维度 RPM + TPM 限流预扣（429 rate_limit_exceeded）
  const estimatedTokens = estimateRequestTokens(effectiveBody);
  const rlPolicy = { rpmLimit: key.rpmLimit, tpmLimit: key.tpmLimit };
  const rl = rateLimiter.tryAcquire(key.id, rlPolicy, estimatedTokens);
  if (!rl.allowed) {
    const reason = rl.snapshot.reason ?? 'rpm_exceeded';
    const message = `Rate limit exceeded (${reason}); retry after ${rl.snapshot.retryAfterSec}s`;
    onGovernanceEvent?.({ kind: 'ratelimit', requestId, detail: `${key.id}: ${reason}` });
    return reject({
      statusCode: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded', message,
      outcome: 'rate_limited', tenantId: key.tenantId, keyId: key.id, clientModel,
      routeAlias: resolution.routeAlias, stream: isStream, rateLimitReason: reason,
      affinityKey, guardrailFindings: guardrail.findings,
      extraHeaders: { 'x-gateway-tenant': key.tenantId, ...buildRateLimitHeaders(rl.snapshot, true) },
    });
  }

  // Step 7: 按候选路由最贵单价预占租户预算（429 insufficient_quota，失败立即回滚限流）
  const completionReserve = estimateCompletionReserve(effectiveBody);
  const promptEstimate = Math.max(0, estimatedTokens - completionReserve);
  const candidatePricings = resolution.candidates.map((c) => budgetLedger.getPricing(c.upstream.id));
  const estimatedMaxCostUsd = estimateMaxCostUsd(candidatePricings, promptEstimate, completionReserve);
  const budgetRes = budgetLedger.reserve(key.tenantId, key.budgetUsd, estimatedMaxCostUsd);
  if (!budgetRes.allowed) {
    rateLimiter.rollback(rl.reservation);
    const rolledBackRl = rateLimiter.peek(key.id, rlPolicy);
    onGovernanceEvent?.({ kind: 'budget', requestId, detail: budgetRes.message });
    return reject({
      statusCode: 429, type: 'insufficient_quota', code: 'budget_exceeded',
      message: budgetRes.message, outcome: 'budget_exceeded', tenantId: key.tenantId,
      keyId: key.id, clientModel, routeAlias: resolution.routeAlias, stream: isStream,
      affinityKey, guardrailFindings: guardrail.findings,
      extraHeaders: {
        'x-gateway-tenant': key.tenantId,
        'x-gateway-budget-remaining': String(budgetRes.snapshot.remainingUsd ?? 'unlimited'),
        ...buildRateLimitHeaders(rolledBackRl),
      },
    });
  }

  return {
    ok: true, key, body: effectiveBody, clientModel, isStream,
    traceId, sessionId, agentStep, inputFindings: guardrail.findings,
    resolution, estimatedTokens, rateLimitReservation: rl.reservation,
    rateLimitSnapshot: rl.snapshot, budgetReservation: budgetRes.reservation,
  };
}
// #endregion agent-aware-pipeline

export function createAgentGatewayServer(
  rawConfig: AgentGatewayConfig,
  deps: AgentGatewayDeps = {},
): AgentGatewayServerHandle {
  const normalizedUpstreams = rawConfig.upstreams.map((u) => ({
    ...u,
    baseUrl: u.baseUrl.replace(/\/+$/, ''),
  }));
  const config: AgentGatewayConfig = {
    ...rawConfig,
    upstreams: normalizedUpstreams,
  };

  const nowFn = deps.nowFn ?? (() => Date.now());
  const initialIssuedKeys: Array<{ key: VirtualKeyPublicView; rawKey: string }> = [];

  const keyStore = deps.keyStore ?? new VirtualKeyStore(nowFn);
  if (!deps.keyStore && Array.isArray(config.initialKeys)) {
    for (const keyInput of config.initialKeys) {
      initialIssuedKeys.push(keyStore.issueKey(keyInput));
    }
  }

  const rateLimiter = deps.rateLimiter ?? new DualTokenBucketLimiter(nowFn);
  const budgetLedger =
    deps.budgetLedger ??
    new BudgetLedger({
      logDir: config.logDir,
      pricing: config.pricing,
      defaultPricing: config.defaultPricing,
    });
  const logStore = deps.logStore ?? new AccessLogStore({ logDir: config.logDir });
  const breakers =
    deps.breakers ??
    new CircuitBreakerRegistry(config.upstreams, config.circuitBreaker, { nowFn });
  const router =
    deps.router ??
    new ModelRouter(
      config.upstreams,
      config.routes,
      config.defaultRoute,
      config.affinity,
      nowFn,
    );
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const randomFn = deps.randomFn ?? Math.random;

  const runtimeCtx: ServerRuntimeContext = {
    config,
    keyStore,
    rateLimiter,
    budgetLedger,
    logStore,
    breakers,
    router,
    fetchFn,
    nowFn,
    sleepFn,
    randomFn,
    onFallback: deps.onFallback,
    onGovernanceEvent: deps.onGovernanceEvent,
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res, runtimeCtx).catch((err) => {
      const requestId = generateRequestId(req);
      const traceId = extractHeaderId(req.headers['x-trace-id']);
      const message = err instanceof Error ? err.message : 'Internal gateway error';
      sendOpenAIError(res, 500, message, 'gateway_error', requestId, {
        extraHeaders: traceId ? { 'x-trace-id': traceId } : undefined,
      });
      if (!res.writableEnded && !res.destroyed) res.end();
    });
  });

  return {
    server,
    keyStore,
    rateLimiter,
    budgetLedger,
    logStore,
    breakers,
    router,
    initialIssuedKeys,
  };
}

function parseCreateKeyBody(raw: Record<string, unknown>): CreateKeyInput {
  if (typeof raw.tenantId !== 'string' || !raw.tenantId.trim()) {
    throw new Error('"tenantId" must be a non-empty string');
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error('"name" must be a non-empty string');
  }
  if (
    typeof raw.rpmLimit !== 'number' ||
    !Number.isFinite(raw.rpmLimit) ||
    raw.rpmLimit < 0
  ) {
    throw new Error('"rpmLimit" must be a non-negative finite number');
  }
  if (
    typeof raw.tpmLimit !== 'number' ||
    !Number.isFinite(raw.tpmLimit) ||
    raw.tpmLimit < 0
  ) {
    throw new Error('"tpmLimit" must be a non-negative finite number');
  }

  let budgetUsd: number | null = null;
  if (raw.budgetUsd !== undefined && raw.budgetUsd !== null) {
    if (
      typeof raw.budgetUsd !== 'number' ||
      !Number.isFinite(raw.budgetUsd) ||
      raw.budgetUsd < 0
    ) {
      throw new Error('"budgetUsd" must be null or a non-negative finite number');
    }
    budgetUsd = raw.budgetUsd;
  }

  let allowedModels: string[] | undefined;
  if (raw.allowedModels !== undefined) {
    if (
      !Array.isArray(raw.allowedModels) ||
      raw.allowedModels.some((m) => typeof m !== 'string' || !m.trim())
    ) {
      throw new Error('"allowedModels" must be an array of non-empty strings');
    }
    allowedModels = raw.allowedModels.map((m) => (m as string).trim());
  }

  if (raw.id !== undefined && (typeof raw.id !== 'string' || !raw.id.trim())) {
    throw new Error('"id" must be a non-empty string when provided');
  }
  if (
    raw.rawKey !== undefined &&
    (typeof raw.rawKey !== 'string' || !raw.rawKey.trim())
  ) {
    throw new Error('"rawKey" must be a non-empty string when provided');
  }
  if (raw.expiresAt !== undefined && typeof raw.expiresAt !== 'string') {
    throw new Error('"expiresAt" must be an ISO timestamp string when provided');
  }

  return {
    ...(raw.id !== undefined ? { id: (raw.id as string).trim() } : {}),
    tenantId: raw.tenantId.trim(),
    name: raw.name.trim(),
    ...(allowedModels !== undefined ? { allowedModels } : {}),
    rpmLimit: Math.floor(raw.rpmLimit),
    tpmLimit: Math.floor(raw.tpmLimit),
    budgetUsd,
    ...(raw.expiresAt !== undefined ? { expiresAt: raw.expiresAt } : {}),
    ...(raw.rawKey !== undefined ? { rawKey: (raw.rawKey as string).trim() } : {}),
  };
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ServerRuntimeContext,
): Promise<void> {
  const {
    config,
    keyStore,
    budgetLedger,
    logStore,
    breakers,
    router,
    onGovernanceEvent,
  } = ctx;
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
        activeKeys: keyStore.activeCount(),
        affinity: router.getAffinityStats(),
        upstreams: snapshots.map((s) => ({ id: s.id, state: s.state })),
      }),
    );
    return;
  }

  if (method === 'GET' && pathname === '/v1/models') {
    const auth = keyStore.authenticate(req.headers.authorization);
    if (!auth.ok) {
      onGovernanceEvent?.({
        kind: 'auth',
        requestId,
        detail: `${auth.reason}: ${auth.message}`,
      });
      sendOpenAIError(res, 401, auth.message, 'authentication_error', requestId, {
        code: 'invalid_api_key',
      });
      return;
    }

    const filteredModels = router
      .listLogicalModels()
      .filter((id) => keyStore.authorizeModel(auth.key, id, id));

    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': requestId,
      'x-gateway-tenant': auth.key.tenantId,
    });
    res.end(
      JSON.stringify({
        object: 'list',
        data: filteredModels.map((id) => ({
          id,
          object: 'model',
          owned_by: 'gateway',
        })),
      }),
    );
    return;
  }

  if (method === 'POST' && pathname === '/v1/chat/completions') {
    await handleChatCompletions(req, res, ctx, requestId);
    return;
  }

  // 管理面与观测面（/admin/* 和 /gateway/*）统一使用 Admin Key 保护
  const isProtectedControlPlane =
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname === '/gateway' ||
    pathname.startsWith('/gateway/');

  if (isProtectedControlPlane) {
    if (!authenticateAdmin(req, config.adminKey)) {
      onGovernanceEvent?.({
        kind: 'admin',
        requestId,
        detail: `unauthorized ${method} ${pathname}`,
      });
      sendOpenAIError(
        res,
        401,
        'Invalid or missing admin API key',
        'authentication_error',
        requestId,
        { code: 'invalid_api_key' },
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

    const traceMatch = /^\/gateway\/traces\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && traceMatch) {
      let traceIdParam: string;
      try {
        traceIdParam = decodeURIComponent(traceMatch[1]).trim();
      } catch {
        sendOpenAIError(
          res,
          400,
          'Invalid traceId encoding',
          'invalid_request_error',
          requestId,
        );
        return;
      }

      if (!traceIdParam || traceIdParam.length > 128) {
        sendOpenAIError(
          res,
          400,
          '"traceId" must be a non-empty string with length <= 128',
          'invalid_request_error',
          requestId,
        );
        return;
      }

      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'x-request-id': requestId,
      });
      res.end(JSON.stringify(logStore.getByTraceId(traceIdParam), null, 2));
      return;
    }

    if (method === 'GET' && pathname === '/admin/keys') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ keys: keyStore.listKeys() }, null, 2));
      return;
    }

    if (method === 'POST' && pathname === '/admin/keys') {
      let rawBody: string;
      try {
        rawBody = await readRequestBody(req, config.maxBodyBytes);
      } catch (err) {
        const status = err instanceof BodyTooLargeError ? 413 : 400;
        const message =
          err instanceof Error ? err.message : 'Failed to read request body';
        sendOpenAIError(res, status, message, 'invalid_request_error', requestId);
        return;
      }

      let parsedObj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Request body must be a JSON object');
        }
        parsedObj = parsed as Record<string, unknown>;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Invalid JSON request body';
        sendOpenAIError(res, 400, message, 'invalid_request_error', requestId);
        return;
      }

      try {
        const input = parseCreateKeyBody(parsedObj);
        const issued = keyStore.issueKey(input);
        onGovernanceEvent?.({
          kind: 'admin',
          requestId,
          detail: `issued key ${issued.key.id} for tenant=${issued.key.tenantId}`,
        });
        res.writeHead(201, {
          'content-type': 'application/json; charset=utf-8',
          'x-request-id': requestId,
        });
        res.end(
          JSON.stringify(
            {
              key: issued.key,
              apiKey: issued.rawKey,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Invalid key parameters';
        const isConflict = /already exists|duplicate/i.test(message);
        sendOpenAIError(
          res,
          isConflict ? 409 : 400,
          message,
          'invalid_request_error',
          requestId,
        );
      }
      return;
    }

    const revokeMatch = /^\/admin\/keys\/([^/]+)\/revoke$/.exec(pathname);
    if (method === 'POST' && revokeMatch) {
      let keyId: string;
      try {
        keyId = decodeURIComponent(revokeMatch[1]);
      } catch {
        sendOpenAIError(
          res,
          400,
          'Invalid key id encoding',
          'invalid_request_error',
          requestId,
        );
        return;
      }

      const revoked = keyStore.revokeKey(keyId);
      if (!revoked) {
        sendOpenAIError(
          res,
          404,
          `Virtual key "${keyId}" not found`,
          'not_found_error',
          requestId,
          { code: 'key_not_found' },
        );
        return;
      }

      onGovernanceEvent?.({
        kind: 'admin',
        requestId,
        detail: `revoked key ${revoked.id} for tenant=${revoked.tenantId}`,
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'x-request-id': requestId,
      });
      res.end(JSON.stringify({ key: revoked }, null, 2));
      return;
    }

    if (method === 'GET' && pathname === '/admin/usage') {
      const tenantBudgets = computeTenantBudgets(keyStore.listKeys());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify(
          { tenants: budgetLedger.getAllSnapshots(tenantBudgets) },
          null,
          2,
        ),
      );
      return;
    }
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
  const {
    config,
    rateLimiter,
    budgetLedger,
    logStore,
    breakers,
    router,
    fetchFn,
    nowFn,
    sleepFn,
    randomFn,
    onFallback,
    onGovernanceEvent,
  } = ctx;
  const startedAt = nowFn();
  const timestamp = new Date(startedAt).toISOString();

  const admission = await runAgentAwareAdmission(
    req,
    res,
    ctx,
    requestId,
    startedAt,
    timestamp,
  );
  if (!admission.ok) {
    return;
  }

  const {
    key,
    body,
    clientModel,
    isStream,
    traceId,
    sessionId,
    agentStep,
    inputFindings,
    resolution,
    estimatedTokens,
    rateLimitReservation,
    rateLimitSnapshot,
    budgetReservation,
  } = admission;
  const rlPolicy = { rpmLimit: key.rpmLimit, tpmLimit: key.tpmLimit };
  const inputGuardrailsHeader = formatGuardrailsHeader(inputFindings);

  const settleSuccess = (
    candidate: ResolvedCandidate,
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      totalTokens: number | null;
      cachedTokens: number | null;
    },
  ) => {
    const hasReportedUsage =
      usage.totalTokens !== null ||
      usage.promptTokens !== null ||
      usage.completionTokens !== null;
    const promptTokens = usage.promptTokens ?? 0;
    const completionTokens = usage.completionTokens ?? 0;
    const cachedTokens = usage.cachedTokens ?? 0;

    if (hasReportedUsage) {
      const actualTotalTokens =
        usage.totalTokens ?? promptTokens + completionTokens;
      rateLimiter.reconcile(rateLimitReservation, actualTotalTokens);
      return budgetLedger.commit(budgetReservation, {
        timestamp,
        requestId,
        tenantId: key.tenantId,
        keyId: key.id,
        upstreamId: candidate.upstream.id,
        model: candidate.model,
        promptTokens,
        completionTokens,
        cachedTokens,
      });
    }

    // 上游 200 但未上报 usage：保守按 estimatedTokens 扣减 TPM，付费上游按预占费用结算防白嫖
    rateLimiter.reconcile(rateLimitReservation, estimatedTokens);
    const upstreamPricing = budgetLedger.getPricing(candidate.upstream.id);
    const isPaidUpstream =
      upstreamPricing.inputPerMillionUsd > 0 ||
      upstreamPricing.cachedInputPerMillionUsd > 0 ||
      upstreamPricing.outputPerMillionUsd > 0;
    return budgetLedger.commit(budgetReservation, {
      timestamp,
      requestId,
      tenantId: key.tenantId,
      keyId: key.id,
      upstreamId: candidate.upstream.id,
      model: candidate.model,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      costUsd: isPaidUpstream ? budgetReservation.estimatedCostUsd : 0,
    });
  };

  const emitAffinityEvent = (
    effectiveAffinityStatus: AffinityStatus,
    servingUpstreamId: string,
  ) => {
    if (effectiveAffinityStatus === 'hit') {
      onGovernanceEvent?.({
        kind: 'affinity',
        requestId,
        detail: `hit ${resolution.affinityKey ?? ''} -> ${servingUpstreamId}`,
      });
    } else if (effectiveAffinityStatus === 'fallback') {
      onGovernanceEvent?.({
        kind: 'affinity',
        requestId,
        detail: `fallback ${resolution.affinityKey ?? ''}: ${resolution.pinnedUpstreamId ?? 'unknown'} -> ${servingUpstreamId}`,
      });
    }
  };

  const abortState = createRequestAbortState(res, config.requestTimeoutMs);
  let activeAttemptCleanup: (() => void) | null = null;

  try {
    const dispatch = await dispatchWithResilience({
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
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      const retryAfterSec = Math.max(1, Math.ceil(dispatch.retryAfterMs / 1000));
      const message = `All upstream circuits for route "${resolution.routeAlias}" are open; retry after ${retryAfterSec}s`;
      const effectiveAffinityStatus = computeEffectiveAffinityStatus(resolution);
      sendOpenAIError(res, 503, message, 'service_unavailable', requestId, {
        code: 'circuit_open',
        extraHeaders: {
          'retry-after': String(retryAfterSec),
          ...buildGatewayHeaders({
            requestId,
            tenantId: key.tenantId,
            upstreamId: 'none',
            attempts: 0,
            fallbackUsed: false,
            routeAlias: resolution.routeAlias,
            affinityStatus: effectiveAffinityStatus,
            traceId,
            guardrailsHeader: inputGuardrailsHeader,
            rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
          }),
        },
      });
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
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
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
        }),
      );
      return;
    }

    if (dispatch.kind === 'client_aborted') {
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      if (!res.writableEnded && !res.destroyed) res.end();
      const effectiveAffinityStatus = computeEffectiveAffinityStatus(
        resolution,
        dispatch.lastCandidate,
      );
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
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
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
        }),
      );
      return;
    }

    if (dispatch.kind === 'timeout') {
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      const effectiveAffinityStatus = computeEffectiveAffinityStatus(
        resolution,
        dispatch.lastCandidate,
      );
      sendOpenAIError(res, 504, dispatch.errorMessage, 'gateway_timeout', requestId, {
        extraHeaders: buildGatewayHeaders({
          requestId,
          tenantId: key.tenantId,
          upstreamId: dispatch.lastCandidate?.upstream.id ?? 'none',
          attempts: dispatch.attempts,
          fallbackUsed: dispatch.fallbackUsed,
          routeAlias: resolution.routeAlias,
          affinityStatus: effectiveAffinityStatus,
          traceId,
          guardrailsHeader: inputGuardrailsHeader,
          rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
        }),
      });
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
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
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
        }),
      );
      return;
    }

    if (dispatch.kind === 'failed') {
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      const upstreamId = dispatch.lastCandidate?.upstream.id ?? 'none';
      const fallbackUsed = dispatch.fallbackUsed;
      const effectiveAffinityStatus = computeEffectiveAffinityStatus(
        resolution,
        dispatch.lastCandidate,
      );
      sendOpenAIError(
        res,
        dispatch.statusCode,
        dispatch.errorMessage,
        dispatch.statusCode === 504 ? 'gateway_timeout' : 'gateway_error',
        requestId,
        {
          extraHeaders: buildGatewayHeaders({
            requestId,
            tenantId: key.tenantId,
            upstreamId,
            attempts: dispatch.attempts,
            fallbackUsed,
            routeAlias: resolution.routeAlias,
            affinityStatus: effectiveAffinityStatus,
            traceId,
            guardrailsHeader: inputGuardrailsHeader,
            rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
          }),
        },
      );
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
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
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
        }),
      );
      return;
    }

    // Phase 2: 已拿到非重试 HTTP 响应（2xx 或非可重试 4xx），不再重试或切换上游
    const {
      candidate,
      permit,
      upstreamRes,
      attemptHandle,
      attempts,
      fallbackUsed,
      attemptErrors,
    } = dispatch;
    activeAttemptCleanup = attemptHandle.cleanup;

    const effectiveAffinityStatus = computeEffectiveAffinityStatus(
      resolution,
      candidate,
    );

    const gatewayHeaders = buildGatewayHeaders({
      requestId,
      tenantId: key.tenantId,
      upstreamId: candidate.upstream.id,
      attempts,
      fallbackUsed,
      routeAlias: resolution.routeAlias,
      affinityStatus: effectiveAffinityStatus,
      traceId,
      guardrailsHeader: inputGuardrailsHeader,
      rateLimitSnapshot,
    });

    // 非可重试客户端错误（400/401/403/404/422 等）：透传错误体、释放预占与退还 TPM，不写入亲和绑定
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
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(upstreamRes.status, {
          'content-type':
            upstreamRes.headers.get('content-type') ??
            'application/json; charset=utf-8',
          ...buildGatewayHeaders({
            requestId,
            tenantId: key.tenantId,
            upstreamId: candidate.upstream.id,
            attempts,
            fallbackUsed,
            routeAlias: resolution.routeAlias,
            affinityStatus: effectiveAffinityStatus,
            traceId,
            guardrailsHeader: inputGuardrailsHeader,
            rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
          }),
        });
        res.end(errorBody);
      }
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
          clientModel,
          routeAlias: resolution.routeAlias,
          upstreamId: candidate.upstream.id,
          upstreamModel: candidate.model,
          stream: isStream,
          statusCode: upstreamRes.status,
          outcome: abortState.isClientAborted()
            ? 'client_aborted'
            : 'upstream_error',
          attempts,
          fallbackUsed,
          attemptErrors,
          totalMs: round2(Math.max(0, nowFn() - startedAt)),
          errorMessage: errorBody.slice(0, 300),
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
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
      const outputAuditor = new OutputSecretAuditor(
        config.guardrails.outputSecretAudit,
      );
      const tap = new SseTapParser({
        startedAtMs: startedAt,
        now: nowFn,
        onTextDelta: (delta) => outputAuditor.feed(delta),
      });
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
      }

      const snap = tap.getSnapshot();
      const totalMs = round2(Math.max(0, nowFn() - startedAt));
      const metrics = computeLatencyMetrics({
        stream: true,
        totalMs,
        ttftMs: snap.ttftMs,
        completionTokens: snap.usage.completionTokens,
        hasOutput:
          snap.firstTokenAtMs !== null ||
          snap.contentChars > 0 ||
          snap.toolCallCount > 0,
      });

      const outputFindings = outputAuditor.getFindings();
      if (outputFindings.length > 0) {
        onGovernanceEvent?.({
          kind: 'guardrail',
          requestId,
          detail: formatGuardrailsHeader(outputFindings) ?? 'output_secret:audit',
        });
      }
      const allFindings = [...inputFindings, ...outputFindings];

      const timedOut = abortState.isTimedOut() || attemptHandle.isTimedOut();
      const clientAborted = abortState.isClientAborted();

      let outcome: GatewayRequestLog['outcome'];
      let errorMessage: string | undefined;
      let statusCode = 200;
      let costUsd = 0;

      if (clientAborted) {
        if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
        budgetLedger.release(budgetReservation);
        rateLimiter.reconcile(rateLimitReservation, 0);
        statusCode = res.headersSent ? 200 : 499;
        outcome = 'client_aborted';
      } else if (timedOut) {
        errorMessage = 'Upstream SSE stream timed out';
        breakers.recordFailure(candidate.upstream.id, errorMessage);
        budgetLedger.release(budgetReservation);
        rateLimiter.reconcile(rateLimitReservation, 0);
        if (!res.headersSent && !res.writableEnded) {
          sendOpenAIError(res, 504, errorMessage, 'gateway_timeout', requestId, {
            extraHeaders: buildGatewayHeaders({
              requestId,
              tenantId: key.tenantId,
              upstreamId: candidate.upstream.id,
              attempts,
              fallbackUsed,
              routeAlias: resolution.routeAlias,
              affinityStatus: effectiveAffinityStatus,
              traceId,
              guardrailsHeader: inputGuardrailsHeader,
              rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
            }),
          });
          statusCode = 504;
        } else {
          statusCode = res.headersSent ? res.statusCode : 504;
        }
        outcome = 'timeout';
      } else if (streamError !== null) {
        errorMessage =
          streamError instanceof Error
            ? `Upstream SSE stream interrupted: ${streamError.message}`
            : 'Upstream SSE stream interrupted';
        breakers.recordFailure(candidate.upstream.id, errorMessage);
        budgetLedger.release(budgetReservation);
        rateLimiter.reconcile(rateLimitReservation, 0);
        outcome = 'upstream_error';
      } else {
        breakers.recordSuccess(candidate.upstream.id);
        router.recordAffinity(
          resolution.routeAlias,
          resolution.affinityKey,
          candidate.upstream.id,
        );
        emitAffinityEvent(effectiveAffinityStatus, candidate.upstream.id);
        const ledgerEntry = settleSuccess(candidate, snap.usage);
        costUsd = ledgerEntry.costUsd;
        outcome = 'ok';
      }

      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        tenantId: key.tenantId,
        keyId: key.id,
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
        costUsd,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(traceId !== undefined ? { traceId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(agentStep !== undefined ? { agentStep } : {}),
        ...(resolution.affinityKey !== undefined
          ? { affinityKey: resolution.affinityKey }
          : {}),
        affinityStatus: effectiveAffinityStatus,
        ...(allFindings.length > 0 ? { guardrailFindings: allFindings } : {}),
      });

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return;
    }

    // 非流式 2xx JSON 响应透传
    let bodyText: string;
    try {
      bodyText = await upstreamRes.text();
    } catch (err) {
      const totalMs = round2(Math.max(0, nowFn() - startedAt));
      budgetLedger.release(budgetReservation);
      rateLimiter.reconcile(rateLimitReservation, 0);
      if (abortState.isClientAborted()) {
        if (permit.probe) breakers.releaseProbe(candidate.upstream.id);
        if (!res.writableEnded && !res.destroyed) res.end();
        logStore.record(
          buildBaseLog({
            requestId,
            timestamp,
            tenantId: key.tenantId,
            keyId: key.id,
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
            traceId,
            sessionId,
            agentStep,
            affinityKey: resolution.affinityKey,
            affinityStatus: effectiveAffinityStatus,
            guardrailFindings: inputFindings,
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
        {
          extraHeaders: buildGatewayHeaders({
            requestId,
            tenantId: key.tenantId,
            upstreamId: candidate.upstream.id,
            attempts,
            fallbackUsed,
            routeAlias: resolution.routeAlias,
            affinityStatus: effectiveAffinityStatus,
            traceId,
            guardrailsHeader: inputGuardrailsHeader,
            rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
          }),
        },
      );
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          tenantId: key.tenantId,
          keyId: key.id,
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
          traceId,
          sessionId,
          agentStep,
          affinityKey: resolution.affinityKey,
          affinityStatus: effectiveAffinityStatus,
          guardrailFindings: inputFindings,
        }),
      );
      return;
    }

    breakers.recordSuccess(candidate.upstream.id);
    router.recordAffinity(
      resolution.routeAlias,
      resolution.affinityKey,
      candidate.upstream.id,
    );
    emitAffinityEvent(effectiveAffinityStatus, candidate.upstream.id);

    const parsed = parseNonStreamResponse(bodyText);
    const outputAuditor = new OutputSecretAuditor(
      config.guardrails.outputSecretAudit,
    );
    auditNonStreamOutput(bodyText, outputAuditor);
    const outputFindings = outputAuditor.getFindings();
    if (outputFindings.length > 0) {
      onGovernanceEvent?.({
        kind: 'guardrail',
        requestId,
        detail: formatGuardrailsHeader(outputFindings) ?? 'output_secret:audit',
      });
    }
    const allFindings = [...inputFindings, ...outputFindings];

    const totalMs = round2(Math.max(0, nowFn() - startedAt));
    const metrics = computeLatencyMetrics({
      stream: false,
      totalMs,
      ttftMs: null,
      completionTokens: parsed.usage.completionTokens,
      hasOutput: parsed.hasOutput,
    });

    const ledgerEntry = settleSuccess(candidate, parsed.usage);

    logStore.record({
      requestId,
      timestamp,
      method: 'POST',
      path: '/v1/chat/completions',
      tenantId: key.tenantId,
      keyId: key.id,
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
      costUsd: ledgerEntry.costUsd,
      toolCallCount: parsed.toolCallCount,
      finishReason: parsed.finishReason,
      ...(traceId !== undefined ? { traceId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(agentStep !== undefined ? { agentStep } : {}),
      ...(resolution.affinityKey !== undefined
        ? { affinityKey: resolution.affinityKey }
        : {}),
      affinityStatus: effectiveAffinityStatus,
      ...(allFindings.length > 0 ? { guardrailFindings: allFindings } : {}),
    });

    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(upstreamRes.status, {
        'content-type': contentType || 'application/json; charset=utf-8',
        ...buildGatewayHeaders({
          requestId,
          tenantId: key.tenantId,
          upstreamId: candidate.upstream.id,
          attempts,
          fallbackUsed,
          routeAlias: resolution.routeAlias,
          affinityStatus: effectiveAffinityStatus,
          traceId,
          guardrailsHeader: inputGuardrailsHeader,
          rateLimitSnapshot: rateLimiter.peek(key.id, rlPolicy),
          costUsd: ledgerEntry.costUsd,
        }),
        'x-gateway-total-ms': String(totalMs),
      });
      res.end(bodyText);
    }
  } finally {
    // 幂等兜底：任何异常分支均保证不泄漏预算预占与 TPM 预扣
    budgetLedger.release(budgetReservation);
    rateLimiter.reconcile(rateLimitReservation, 0);
    activeAttemptCleanup?.();
    abortState.cleanup();
  }
}
