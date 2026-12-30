// #region gateway-sdk-types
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

export interface TokenUsageSnapshot {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
}

export interface UpstreamMetrics {
  requests: number;
  successes: number;
  errors: number;
  fallbacksToHere: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ModelPricing {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface RateLimitPolicy {
  rpmLimit: number;
  tpmLimit: number;
}

export interface VirtualKeyRecord {
  id: string;
  tenantId: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  enabled: boolean;
  allowedModels?: string[];
  rpmLimit: number;
  tpmLimit: number;
  budgetUsd: number | null;
  createdAt: string;
  expiresAt?: string;
  revokedAt?: string;
}

export type VirtualKeyPublicView = Omit<VirtualKeyRecord, 'keyHash'>;

export interface CreateKeyInput {
  id?: string;
  tenantId: string;
  name: string;
  allowedModels?: string[];
  rpmLimit: number;
  tpmLimit: number;
  budgetUsd: number | null;
  expiresAt?: string;
  rawKey?: string;
}

export interface RateLimitSnapshot {
  rpmLimit: number;
  rpmRemaining: number;
  tpmLimit: number;
  tpmRemaining: number;
  retryAfterSec: number;
  reason?: 'rpm_exceeded' | 'tpm_exceeded';
}

export interface BudgetSnapshot {
  tenantId: string;
  budgetUsd: number | null;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number | null;
  totalRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
}

export interface LedgerEntry {
  timestamp: string;
  requestId: string;
  tenantId: string;
  keyId: string;
  upstreamId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface TenantMetrics {
  requests: number;
  successes: number;
  rateLimited: number;
  budgetExceeded: number;
  costUsd: number;
  promptTokens: number;
  completionTokens: number;
}

export type GuardrailAction = 'off' | 'audit' | 'redact' | 'block';

export type InjectionGuardrailAction = 'off' | 'audit' | 'block';

export interface GuardrailConfig {
  secretAction: GuardrailAction;
  piiAction: GuardrailAction;
  injectionAction: InjectionGuardrailAction;
  outputSecretAudit: boolean;
}

export interface GuardrailFinding {
  category: 'secret' | 'pii' | 'prompt_injection' | 'output_secret';
  rule: string;
  action: 'audit' | 'redacted' | 'blocked';
  messageIndex?: number;
  count: number;
}

export interface AffinityConfig {
  enabled: boolean;
  ttlMs: number;
  maxEntries: number;
}

export type AffinityStatus = 'hit' | 'miss' | 'fallback' | 'disabled';

export type RequestOutcome =
  | 'ok'
  | 'upstream_error'
  | 'client_aborted'
  | 'timeout'
  | 'bad_request'
  | 'circuit_open'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'budget_exceeded'
  | 'guardrail_blocked';

export interface GatewayRequestLog {
  requestId: string;
  timestamp: string;
  method: string;
  path: string;
  tenantId: string;
  keyId: string;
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
  costUsd: number;
  rateLimitReason?: 'rpm_exceeded' | 'tpm_exceeded';
  toolCallCount: number;
  finishReason: string | null;
  errorMessage?: string;
  traceId?: string;
  sessionId?: string;
  agentStep?: number;
  affinityKey?: string;
  affinityStatus: AffinityStatus;
  guardrailFindings?: GuardrailFinding[];
}

export interface GatewayMetricsSummary {
  totalRequests: number;
  okRequests: number;
  errorRequests: number;
  abortedRequests: number;
  circuitOpenRequests: number;
  unauthorizedRequests: number;
  forbiddenRequests: number;
  rateLimitedRequests: number;
  budgetExceededRequests: number;
  guardrailBlockedRequests: number;
  guardrailRedactedRequests: number;
  guardrailAuditedRequests: number;
  affinityHits: number;
  affinityMisses: number;
  affinityFallbacks: number;
  fallbackRequests: number;
  streamRequests: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  avgTokensPerSec: number | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  totalCostUsd: number;
  byUpstream: Record<string, UpstreamMetrics>;
  byTenant: Record<string, TenantMetrics>;
}

export interface TraceCorrelationView {
  traceId: string;
  totalSteps: number;
  totalMs: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  totalCostUsd: number;
  steps: GatewayRequestLog[];
}

export interface GovernedGatewayConfig {
  host: string;
  port: number;
  adminKey: string;
  upstreams: UpstreamTarget[];
  routes: RouteRule[];
  defaultRoute: string;
  retry: RetryPolicy;
  circuitBreaker: CircuitBreakerConfig;
  pricing: Record<string, ModelPricing>;
  defaultPricing: ModelPricing;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  logDir?: string;
  initialKeys?: CreateKeyInput[];
}

export interface AgentGatewayConfig extends GovernedGatewayConfig {
  affinity: AffinityConfig;
  guardrails: GuardrailConfig;
}
// #endregion gateway-sdk-types
