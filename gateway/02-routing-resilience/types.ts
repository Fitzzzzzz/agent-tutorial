// #region routing-types
export interface UpstreamTarget {
  id: string;
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  timeoutMs?: number;
}

export interface RouteTargetRef {
  upstreamId: string;
  model?: string;
  priority: number;
  weight: number;
}

export interface RouteRule {
  alias: string;
  targets: RouteTargetRef[];
}

export interface RetryPolicy {
  maxRetriesPerTarget: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface UpstreamHealthSnapshot {
  id: string;
  baseUrl: string;
  defaultModel: string;
  state: CircuitState;
  consecutiveFailures: number;
  halfOpenInFlight: boolean;
  retryAfterMs: number;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  lastError?: string;
  lastFailureAt?: string;
  lastSuccessAt?: string;
}

export interface ResilientGatewayConfig {
  host: string;
  port: number;
  upstreams: UpstreamTarget[];
  routes: RouteRule[];
  defaultRoute: string;
  retry: RetryPolicy;
  circuitBreaker: CircuitBreakerConfig;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  logDir?: string;
}

export type RequestOutcome =
  | 'ok'
  | 'upstream_error'
  | 'client_aborted'
  | 'timeout'
  | 'bad_request'
  | 'circuit_open';

export interface TokenUsageSnapshot {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
}

export interface GatewayRequestLog {
  requestId: string;
  timestamp: string;
  method: string;
  path: string;
  clientModel: string;
  routeAlias: string;
  upstreamId: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: RequestOutcome;
  attempts: number;
  fallbackUsed: boolean;
  attemptErrors?: string[];
  ttftMs: number | null;
  totalMs: number;
  tpotMs: number | null;
  tokensPerSec: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  toolCallCount: number;
  finishReason: string | null;
  errorMessage?: string;
}

export interface UpstreamMetrics {
  requests: number;
  successes: number;
  errors: number;
  fallbacksToHere: number;
  promptTokens: number;
  completionTokens: number;
}

export interface GatewayMetricsSummary {
  totalRequests: number;
  okRequests: number;
  errorRequests: number;
  abortedRequests: number;
  circuitOpenRequests: number;
  fallbackRequests: number;
  streamRequests: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  avgTokensPerSec: number | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  byUpstream: Record<string, UpstreamMetrics>;
}
// #endregion routing-types
