// #region gateway-types
export interface GatewayConfig {
  host: string;
  port: number;
  upstreamUrl: string;
  upstreamApiKey?: string;
  defaultUpstreamModel?: string;
  forceUpstreamModel?: boolean;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  logDir?: string;
}

export type RequestOutcome =
  | 'ok'
  | 'upstream_error'
  | 'client_aborted'
  | 'timeout'
  | 'bad_request';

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
  clientModel: string | null;
  upstreamModel: string | null;
  stream: boolean;
  statusCode: number;
  outcome: RequestOutcome;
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

export interface GatewayMetricsSummary {
  totalRequests: number;
  okRequests: number;
  errorRequests: number;
  abortedRequests: number;
  streamRequests: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  avgTokensPerSec: number | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
}
// #endregion gateway-types
