import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_CLOUD_PRICING, LOCAL_FREE_PRICING } from './budget.js';
import type {
  AffinityConfig,
  AgentGatewayConfig,
  CircuitBreakerConfig,
  CreateKeyInput,
  GuardrailAction,
  GuardrailConfig,
  InjectionGuardrailAction,
  ModelPricing,
  RetryPolicy,
  RouteRule,
  RouteTargetRef,
  UpstreamTarget,
} from './types.js';

export interface AgentGatewayConfigOverrides {
  host?: string;
  port?: number;
  logDir?: string;
  adminKey?: string;
  cbThreshold?: number;
  cbCooldownMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  defaultRpm?: number;
  defaultTpm?: number;
  defaultBudgetUsd?: number | null;
  affinityEnabled?: boolean;
  affinityTtlMs?: number;
  affinityMaxEntries?: number;
  secretAction?: GuardrailAction;
  piiAction?: GuardrailAction;
  injectionAction?: InjectionGuardrailAction;
  outputSecretAudit?: boolean;
}

export interface LoadedAgentGatewayConfig {
  config: AgentGatewayConfig;
  warnings: string[];
  adminKeyGenerated: boolean;
}

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3100;
const DEFAULT_LOG_DIR = '.gateway-logs';
const DEFAULT_LOCAL_ENGINE_HOST = '127.0.0.1';
const DEFAULT_LOCAL_ENGINE_PORT = 8080;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_LOCAL_TIMEOUT_MS = 90_000;
const DEFAULT_CLOUD_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_CB_THRESHOLD = 3;
const DEFAULT_CB_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_RETRY_MAX_MS = 2_000;
const DEFAULT_RETRY_JITTER_RATIO = 0.2;
const DEFAULT_RPM_LIMIT = 20;
const DEFAULT_TPM_LIMIT = 40_000;
const DEFAULT_BUDGET_USD = 1.0;

const DEFAULT_AFFINITY_ENABLED = true;
const DEFAULT_AFFINITY_TTL_MS = 600_000;
const DEFAULT_AFFINITY_MAX_ENTRIES = 1000;

const DEFAULT_SECRET_ACTION: GuardrailAction = 'redact';
const DEFAULT_PII_ACTION: GuardrailAction = 'redact';
const DEFAULT_INJECTION_ACTION: InjectionGuardrailAction = 'audit';
const DEFAULT_OUTPUT_SECRET_AUDIT = true;

const VALID_GUARDRAIL_ACTIONS = new Set<GuardrailAction>([
  'off',
  'audit',
  'redact',
  'block',
]);
const VALID_INJECTION_ACTIONS = new Set<InjectionGuardrailAction>([
  'off',
  'audit',
  'block',
]);

const LOCAL_EQUIVALENT_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '0.0.0.0',
  '::',
]);
const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function normalizeHostname(host: string): string {
  const lower = host.trim().toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBaseUrl(raw: string, fieldName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error(`${fieldName} 不能为空`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldName} 不是合法的 URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} 仅支持 http/https 协议，实际收到: ${raw}`);
  }
  return trimmed;
}

function parsePort(
  raw: unknown,
  fallback: number,
  source: string,
  minPort = 0,
): number {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(
      `${source} 必须是 ${minPort}..65535 的整数，实际收到: ${String(raw)}`,
    );
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (
    (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) ||
    !Number.isInteger(num) ||
    num < minPort ||
    num > 65535
  ) {
    throw new Error(
      `${source} 必须是 ${minPort}..65535 的整数，实际收到: ${String(raw)}`,
    );
  }
  return num;
}

function parsePositiveInt(
  raw: unknown,
  fallback: number,
  source: string,
): number {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`${source} 必须是正整数，实际收到: ${String(raw)}`);
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (
    (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) ||
    !Number.isInteger(num) ||
    num <= 0
  ) {
    throw new Error(`${source} 必须是正整数，实际收到: ${String(raw)}`);
  }
  return num;
}

function parseNonNegativeInt(
  raw: unknown,
  fallback: number,
  source: string,
): number {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`${source} 必须是非负整数，实际收到: ${String(raw)}`);
  }
  const num = typeof raw === 'number' ? raw : Number(raw.trim());
  if (
    (typeof raw === 'string' && !/^\d+$/.test(raw.trim())) ||
    !Number.isInteger(num) ||
    num < 0
  ) {
    throw new Error(`${source} 必须是非负整数，实际收到: ${String(raw)}`);
  }
  return num;
}

function parseNonNegativeNumber(raw: unknown, source: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new Error(`${source} 必须是非负有限数字，实际收到: ${String(raw)}`);
  }
  return raw;
}

function parseBoolean(
  raw: unknown,
  fallback: boolean,
  source: string,
): boolean {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === '') return fallback;
    if (
      normalized === 'true' ||
      normalized === '1' ||
      normalized === 'yes' ||
      normalized === 'on'
    ) {
      return true;
    }
    if (
      normalized === 'false' ||
      normalized === '0' ||
      normalized === 'no' ||
      normalized === 'off'
    ) {
      return false;
    }
  }
  throw new Error(`${source} 必须是布尔值 (true/false)，实际收到: ${String(raw)}`);
}

function parseStrictBoolean(raw: unknown, source: string): boolean {
  if (typeof raw !== 'boolean') {
    throw new Error(`${source} 必须是布尔值，实际收到: ${String(raw)}`);
  }
  return raw;
}

function parseStrictPositiveInt(raw: unknown, source: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new Error(`${source} 必须是正整数，实际收到: ${String(raw)}`);
  }
  return raw;
}

function parseGuardrailAction(
  raw: unknown,
  fallback: GuardrailAction,
  source: string,
  allowEmpty = true,
): GuardrailAction {
  if (raw === undefined || (allowEmpty && raw === '')) return fallback;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (allowEmpty && normalized === '') return fallback;
    if (VALID_GUARDRAIL_ACTIONS.has(normalized as GuardrailAction)) {
      return normalized as GuardrailAction;
    }
  }
  throw new Error(
    `${source} 必须是 off | audit | redact | block，实际收到: ${String(raw)}`,
  );
}

function parseInjectionAction(
  raw: unknown,
  fallback: InjectionGuardrailAction,
  source: string,
  allowEmpty = true,
): InjectionGuardrailAction {
  if (raw === undefined || (allowEmpty && raw === '')) return fallback;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (allowEmpty && normalized === '') return fallback;
    if (VALID_INJECTION_ACTIONS.has(normalized as InjectionGuardrailAction)) {
      return normalized as InjectionGuardrailAction;
    }
  }
  throw new Error(
    `${source} 必须是 off | audit | block，实际收到: ${String(raw)}`,
  );
}

function parseEnvBudget(
  raw: string | undefined,
  fallback: number,
  source: string,
): number | null {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'null' || trimmed === 'unlimited') return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${source} 必须是非负数字或 unlimited，实际收到: ${raw}`);
  }
  return num;
}

function expandEnvPlaceholders(
  value: string,
  env: NodeJS.ProcessEnv,
  fieldName: string,
): string {
  return value.replace(ENV_PLACEHOLDER_RE, (_match, varName: string) => {
    const resolved = env[varName];
    if (resolved === undefined || resolved.trim() === '') {
      throw new Error(
        `配置项 ${fieldName} 引用了环境变量 \${${varName}}，但该变量未设置或为空`,
      );
    }
    return resolved.trim();
  });
}

function generateAdminKey(): string {
  return `gw-admin-${randomBytes(16).toString('hex')}`;
}

function parseModelPricing(raw: unknown, source: string): ModelPricing {
  if (!isPlainObject(raw)) {
    throw new Error(`配置项 ${source} 必须是对象`);
  }
  return {
    inputPerMillionUsd: parseNonNegativeNumber(
      raw.inputPerMillionUsd,
      `${source}.inputPerMillionUsd`,
    ),
    cachedInputPerMillionUsd: parseNonNegativeNumber(
      raw.cachedInputPerMillionUsd,
      `${source}.cachedInputPerMillionUsd`,
    ),
    outputPerMillionUsd: parseNonNegativeNumber(
      raw.outputPerMillionUsd,
      `${source}.outputPerMillionUsd`,
    ),
  };
}

function parseInitialKey(
  raw: unknown,
  index: number,
  env: NodeJS.ProcessEnv,
): CreateKeyInput {
  const prefix = `initialKeys[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`${prefix} 必须是对象`);
  }

  let id: string | undefined;
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !raw.id.trim()) {
      throw new Error(`${prefix}.id 必须是非空字符串`);
    }
    id = raw.id.trim();
  }

  if (typeof raw.tenantId !== 'string' || !raw.tenantId.trim()) {
    throw new Error(`${prefix}.tenantId 必须是非空字符串`);
  }
  const tenantId = raw.tenantId.trim();

  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error(`${prefix}.name 必须是非空字符串`);
  }
  const name = raw.name.trim();

  let allowedModels: string[] | undefined;
  if (raw.allowedModels !== undefined) {
    if (!Array.isArray(raw.allowedModels)) {
      throw new Error(`${prefix}.allowedModels 必须是字符串数组`);
    }
    allowedModels = raw.allowedModels.map((item, j) => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new Error(`${prefix}.allowedModels[${j}] 必须是非空字符串`);
      }
      return item.trim();
    });
  }

  if (
    raw.rpmLimit === undefined ||
    (typeof raw.rpmLimit === 'string' && raw.rpmLimit.trim() === '')
  ) {
    throw new Error(`${prefix}.rpmLimit 必须提供正整数`);
  }
  const rpmLimit = parsePositiveInt(raw.rpmLimit, 0, `${prefix}.rpmLimit`);

  if (
    raw.tpmLimit === undefined ||
    (typeof raw.tpmLimit === 'string' && raw.tpmLimit.trim() === '')
  ) {
    throw new Error(`${prefix}.tpmLimit 必须提供正整数`);
  }
  const tpmLimit = parsePositiveInt(raw.tpmLimit, 0, `${prefix}.tpmLimit`);

  let budgetUsd: number | null;
  if (raw.budgetUsd === null) {
    budgetUsd = null;
  } else {
    budgetUsd = parseNonNegativeNumber(raw.budgetUsd, `${prefix}.budgetUsd`);
  }

  let expiresAt: string | undefined;
  if (raw.expiresAt !== undefined) {
    if (
      typeof raw.expiresAt !== 'string' ||
      !raw.expiresAt.trim() ||
      Number.isNaN(Date.parse(raw.expiresAt))
    ) {
      throw new Error(`${prefix}.expiresAt 必须是合法的 ISO 时间字符串`);
    }
    expiresAt = raw.expiresAt.trim();
  }

  let rawKey: string | undefined;
  if (raw.rawKey !== undefined) {
    if (typeof raw.rawKey !== 'string' || !raw.rawKey.trim()) {
      throw new Error(`${prefix}.rawKey 必须是非空字符串`);
    }
    rawKey = expandEnvPlaceholders(raw.rawKey, env, `${prefix}.rawKey`).trim();
    if (!rawKey) {
      throw new Error(`${prefix}.rawKey 展开后不能为空`);
    }
  }

  return {
    ...(id !== undefined ? { id } : {}),
    tenantId,
    name,
    ...(allowedModels !== undefined ? { allowedModels } : {}),
    rpmLimit,
    tpmLimit,
    budgetUsd,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(rawKey !== undefined ? { rawKey } : {}),
  };
}

export function isSelfLoopUrl(
  targetUrl: string,
  gatewayHost: string,
  gatewayPort: number,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl.trim());
  } catch {
    return false;
  }

  const targetPort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : parsed.protocol === 'http:'
        ? 80
        : Number.NaN;

  if (!Number.isInteger(targetPort) || targetPort !== gatewayPort) {
    return false;
  }

  const targetHost = normalizeHostname(parsed.hostname);
  const gwHost = normalizeHostname(gatewayHost);

  return (
    targetHost === gwHost ||
    (LOCAL_EQUIVALENT_HOSTS.has(gwHost) &&
      LOCAL_EQUIVALENT_HOSTS.has(targetHost))
  );
}

function buildRetryAndBreaker(
  env: NodeJS.ProcessEnv,
  overrides: AgentGatewayConfigOverrides,
  rawRetry: Record<string, unknown> = {},
  rawCb: Record<string, unknown> = {},
): { retry: RetryPolicy; circuitBreaker: CircuitBreakerConfig } {
  const retryBaseMs =
    overrides.retryBaseMs !== undefined
      ? parsePositiveInt(overrides.retryBaseMs, DEFAULT_RETRY_BASE_MS, 'overrides.retryBaseMs')
      : rawRetry.baseDelayMs !== undefined
        ? parsePositiveInt(rawRetry.baseDelayMs, DEFAULT_RETRY_BASE_MS, 'retry.baseDelayMs')
        : parsePositiveInt(env.GATEWAY_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS, 'GATEWAY_RETRY_BASE_MS');

  if (
    rawRetry.jitterRatio !== undefined &&
    (typeof rawRetry.jitterRatio !== 'number' ||
      !Number.isFinite(rawRetry.jitterRatio) ||
      rawRetry.jitterRatio < 0 ||
      rawRetry.jitterRatio > 1)
  ) {
    throw new Error(
      `retry.jitterRatio 必须是 0..1 之间的数字，实际收到: ${String(rawRetry.jitterRatio)}`,
    );
  }

  const retry: RetryPolicy = {
    maxRetriesPerTarget:
      overrides.maxRetries !== undefined
        ? parseNonNegativeInt(overrides.maxRetries, DEFAULT_MAX_RETRIES, 'overrides.maxRetries')
        : rawRetry.maxRetriesPerTarget !== undefined
          ? parseNonNegativeInt(rawRetry.maxRetriesPerTarget, DEFAULT_MAX_RETRIES, 'retry.maxRetriesPerTarget')
          : parseNonNegativeInt(env.GATEWAY_MAX_RETRIES, DEFAULT_MAX_RETRIES, 'GATEWAY_MAX_RETRIES'),
    baseDelayMs: retryBaseMs,
    maxDelayMs: Math.max(
      rawRetry.maxDelayMs !== undefined
        ? parsePositiveInt(rawRetry.maxDelayMs, DEFAULT_RETRY_MAX_MS, 'retry.maxDelayMs')
        : parsePositiveInt(env.GATEWAY_RETRY_MAX_MS, DEFAULT_RETRY_MAX_MS, 'GATEWAY_RETRY_MAX_MS'),
      retryBaseMs,
    ),
    jitterRatio:
      typeof rawRetry.jitterRatio === 'number'
        ? rawRetry.jitterRatio
        : DEFAULT_RETRY_JITTER_RATIO,
  };

  const circuitBreaker: CircuitBreakerConfig = {
    failureThreshold:
      overrides.cbThreshold !== undefined
        ? parsePositiveInt(overrides.cbThreshold, DEFAULT_CB_THRESHOLD, 'overrides.cbThreshold')
        : rawCb.failureThreshold !== undefined
          ? parsePositiveInt(rawCb.failureThreshold, DEFAULT_CB_THRESHOLD, 'circuitBreaker.failureThreshold')
          : parsePositiveInt(env.GATEWAY_CB_THRESHOLD, DEFAULT_CB_THRESHOLD, 'GATEWAY_CB_THRESHOLD'),
    cooldownMs:
      overrides.cbCooldownMs !== undefined
        ? parseNonNegativeInt(overrides.cbCooldownMs, DEFAULT_CB_COOLDOWN_MS, 'overrides.cbCooldownMs')
        : rawCb.cooldownMs !== undefined
          ? parseNonNegativeInt(rawCb.cooldownMs, DEFAULT_CB_COOLDOWN_MS, 'circuitBreaker.cooldownMs')
          : parseNonNegativeInt(env.GATEWAY_CB_COOLDOWN_MS, DEFAULT_CB_COOLDOWN_MS, 'GATEWAY_CB_COOLDOWN_MS'),
  };

  return { retry, circuitBreaker };
}

function buildAffinityAndGuardrails(
  env: NodeJS.ProcessEnv,
  overrides: AgentGatewayConfigOverrides,
  rawAffinity: Record<string, unknown> = {},
  rawGuardrails: Record<string, unknown> = {},
  strictFileTypes = false,
): { affinity: AffinityConfig; guardrails: GuardrailConfig } {
  // Affinity
  const affinityEnabled =
    overrides.affinityEnabled !== undefined
      ? parseStrictBoolean(overrides.affinityEnabled, 'overrides.affinityEnabled')
      : rawAffinity.enabled !== undefined
        ? strictFileTypes
          ? parseStrictBoolean(rawAffinity.enabled, 'affinity.enabled')
          : parseBoolean(rawAffinity.enabled, DEFAULT_AFFINITY_ENABLED, 'affinity.enabled')
        : parseBoolean(
            env.GATEWAY_AFFINITY_ENABLED,
            DEFAULT_AFFINITY_ENABLED,
            'GATEWAY_AFFINITY_ENABLED',
          );

  const affinityTtlMs =
    overrides.affinityTtlMs !== undefined
      ? parsePositiveInt(overrides.affinityTtlMs, DEFAULT_AFFINITY_TTL_MS, 'overrides.affinityTtlMs')
      : rawAffinity.ttlMs !== undefined
        ? strictFileTypes
          ? parseStrictPositiveInt(rawAffinity.ttlMs, 'affinity.ttlMs')
          : parsePositiveInt(rawAffinity.ttlMs, DEFAULT_AFFINITY_TTL_MS, 'affinity.ttlMs')
        : parsePositiveInt(
            env.GATEWAY_AFFINITY_TTL_MS,
            DEFAULT_AFFINITY_TTL_MS,
            'GATEWAY_AFFINITY_TTL_MS',
          );

  const affinityMaxEntries =
    overrides.affinityMaxEntries !== undefined
      ? parsePositiveInt(
          overrides.affinityMaxEntries,
          DEFAULT_AFFINITY_MAX_ENTRIES,
          'overrides.affinityMaxEntries',
        )
      : rawAffinity.maxEntries !== undefined
        ? strictFileTypes
          ? parseStrictPositiveInt(rawAffinity.maxEntries, 'affinity.maxEntries')
          : parsePositiveInt(
              rawAffinity.maxEntries,
              DEFAULT_AFFINITY_MAX_ENTRIES,
              'affinity.maxEntries',
            )
        : parsePositiveInt(
            env.GATEWAY_AFFINITY_MAX_ENTRIES,
            DEFAULT_AFFINITY_MAX_ENTRIES,
            'GATEWAY_AFFINITY_MAX_ENTRIES',
          );

  // Guardrails
  const secretAction =
    overrides.secretAction !== undefined
      ? parseGuardrailAction(
          overrides.secretAction,
          DEFAULT_SECRET_ACTION,
          'overrides.secretAction',
          false,
        )
      : rawGuardrails.secretAction !== undefined
        ? parseGuardrailAction(
            rawGuardrails.secretAction,
            DEFAULT_SECRET_ACTION,
            'guardrails.secretAction',
            !strictFileTypes,
          )
        : parseGuardrailAction(
            env.GATEWAY_GUARDRAIL_SECRET,
            DEFAULT_SECRET_ACTION,
            'GATEWAY_GUARDRAIL_SECRET',
          );

  const piiAction =
    overrides.piiAction !== undefined
      ? parseGuardrailAction(
          overrides.piiAction,
          DEFAULT_PII_ACTION,
          'overrides.piiAction',
          false,
        )
      : rawGuardrails.piiAction !== undefined
        ? parseGuardrailAction(
            rawGuardrails.piiAction,
            DEFAULT_PII_ACTION,
            'guardrails.piiAction',
            !strictFileTypes,
          )
        : parseGuardrailAction(
            env.GATEWAY_GUARDRAIL_PII,
            DEFAULT_PII_ACTION,
            'GATEWAY_GUARDRAIL_PII',
          );

  const injectionAction =
    overrides.injectionAction !== undefined
      ? parseInjectionAction(
          overrides.injectionAction,
          DEFAULT_INJECTION_ACTION,
          'overrides.injectionAction',
          false,
        )
      : rawGuardrails.injectionAction !== undefined
        ? parseInjectionAction(
            rawGuardrails.injectionAction,
            DEFAULT_INJECTION_ACTION,
            'guardrails.injectionAction',
            !strictFileTypes,
          )
        : parseInjectionAction(
            env.GATEWAY_GUARDRAIL_INJECTION,
            DEFAULT_INJECTION_ACTION,
            'GATEWAY_GUARDRAIL_INJECTION',
          );

  const outputSecretAudit =
    overrides.outputSecretAudit !== undefined
      ? parseStrictBoolean(overrides.outputSecretAudit, 'overrides.outputSecretAudit')
      : rawGuardrails.outputSecretAudit !== undefined
        ? strictFileTypes
          ? parseStrictBoolean(rawGuardrails.outputSecretAudit, 'guardrails.outputSecretAudit')
          : parseBoolean(
              rawGuardrails.outputSecretAudit,
              DEFAULT_OUTPUT_SECRET_AUDIT,
              'guardrails.outputSecretAudit',
            )
        : parseBoolean(
            env.GATEWAY_GUARDRAIL_OUTPUT_SECRET_AUDIT,
            DEFAULT_OUTPUT_SECRET_AUDIT,
            'GATEWAY_GUARDRAIL_OUTPUT_SECRET_AUDIT',
          );

  return {
    affinity: {
      enabled: affinityEnabled,
      ttlMs: affinityTtlMs,
      maxEntries: affinityMaxEntries,
    },
    guardrails: {
      secretAction,
      piiAction,
      injectionAction,
      outputSecretAudit,
    },
  };
}

// #region agent-gateway-config
/**
 * 零配置 Agent-Aware 推理网关装配：
 * - 自动发现本地推理引擎（local-qwen，免费定价）+ 云端备源（cloud-primary，按 Token 定价）
 * - 内置对称自环防护（isSelfLoopUrl），防止 LLM_BASE_URL 指向网关自身导致死循环
 * - 默认开启会话亲和（TTL 10 分钟、最多 1000 槽位）与输入/输出安全护栏（Secret/PII 默认 redact，Injection 默认 audit）
 * - 自动解析或生成随机管理密钥（gw-admin-...），并预置演示用虚拟 Key（demo-dev / demo-local-only）
 */
export function buildConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: AgentGatewayConfigOverrides = {},
): LoadedAgentGatewayConfig {
  const warnings: string[] = [];

  const host =
    overrides.host?.trim() || env.GATEWAY_HOST?.trim() || DEFAULT_HOST;
  const port =
    overrides.port !== undefined
      ? parsePort(overrides.port, DEFAULT_PORT, 'overrides.port')
      : parsePort(env.GATEWAY_PORT, DEFAULT_PORT, 'GATEWAY_PORT');
  const logDir =
    overrides.logDir !== undefined
      ? overrides.logDir
      : env.GATEWAY_LOG_DIR?.trim() || DEFAULT_LOG_DIR;

  const explicitAdminKey =
    overrides.adminKey?.trim() || env.GATEWAY_ADMIN_KEY?.trim() || '';
  const adminKeyGenerated = explicitAdminKey === '';
  const adminKey = adminKeyGenerated ? generateAdminKey() : explicitAdminKey;

  const { retry, circuitBreaker } = buildRetryAndBreaker(env, overrides);
  const { affinity, guardrails } = buildAffinityAndGuardrails(env, overrides);
  const requestTimeoutMs = parsePositiveInt(
    env.GATEWAY_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    'GATEWAY_TIMEOUT_MS',
  );
  const maxBodyBytes = parsePositiveInt(
    env.GATEWAY_MAX_BODY_BYTES,
    DEFAULT_MAX_BODY_BYTES,
    'GATEWAY_MAX_BODY_BYTES',
  );

  const upstreams: UpstreamTarget[] = [];
  let hasLocal = false;
  let hasCloud = false;

  // 1. 本地推理引擎（支持 GATEWAY_UPSTREAM_* 或 LOCAL_MODEL_PATH / LOCAL_ENGINE_*）
  const gatewayUpstreamUrl = env.GATEWAY_UPSTREAM_URL?.trim() || '';
  const gatewayUpstreamModel = env.GATEWAY_UPSTREAM_MODEL?.trim() || '';
  const gatewayUpstreamApiKey = env.GATEWAY_UPSTREAM_API_KEY?.trim() || undefined;
  const localModelPath = env.LOCAL_MODEL_PATH?.trim() || '';
  const localHostEnv = env.LOCAL_ENGINE_HOST?.trim() || '';
  const localPortEnv = env.LOCAL_ENGINE_PORT?.trim() || '';

  if (
    gatewayUpstreamUrl ||
    gatewayUpstreamModel ||
    localModelPath ||
    localHostEnv ||
    localPortEnv
  ) {
    const localBaseUrl = gatewayUpstreamUrl
      ? normalizeBaseUrl(gatewayUpstreamUrl, 'GATEWAY_UPSTREAM_URL')
      : normalizeBaseUrl(
          `http://${formatHostForUrl(localHostEnv || DEFAULT_LOCAL_ENGINE_HOST)}:${parsePort(
            localPortEnv || undefined,
            DEFAULT_LOCAL_ENGINE_PORT,
            'LOCAL_ENGINE_PORT',
            1,
          )}/v1`,
          'LOCAL_ENGINE',
        );

    if (isSelfLoopUrl(localBaseUrl, host, port)) {
      warnings.push(
        `检测到本地上游地址 (${localBaseUrl}) 指向网关自身 (${host}:${port})，已自动跳过 local-qwen 以防止死循环 (self-loop)。`,
      );
    } else {
      upstreams.push({
        id: 'local-qwen',
        baseUrl: localBaseUrl,
        ...(gatewayUpstreamApiKey ? { apiKey: gatewayUpstreamApiKey } : {}),
        defaultModel: localModelPath || gatewayUpstreamModel || 'local-model',
        timeoutMs: parsePositiveInt(
          env.GATEWAY_LOCAL_TIMEOUT_MS,
          DEFAULT_LOCAL_TIMEOUT_MS,
          'GATEWAY_LOCAL_TIMEOUT_MS',
        ),
      });
      hasLocal = true;
    }
  }

  // 2. 云端备源（优先 CLOUD_UPSTREAM_*，回落 LLM_*）
  const cloudUrlRaw =
    env.CLOUD_UPSTREAM_URL?.trim() || env.LLM_BASE_URL?.trim() || '';
  const cloudApiKey =
    env.CLOUD_UPSTREAM_API_KEY?.trim() || env.LLM_API_KEY?.trim() || undefined;
  const cloudModel =
    env.CLOUD_UPSTREAM_MODEL?.trim() || env.LLM_MODEL?.trim() || 'gpt-4o-mini';

  if (cloudUrlRaw) {
    const normalizedCloudUrl = normalizeBaseUrl(
      cloudUrlRaw,
      env.CLOUD_UPSTREAM_URL?.trim() ? 'CLOUD_UPSTREAM_URL' : 'LLM_BASE_URL',
    );
    if (isSelfLoopUrl(normalizedCloudUrl, host, port)) {
      warnings.push(
        `检测到云端上游地址 (${normalizedCloudUrl}) 指向网关自身 (${host}:${port})，已自动跳过 cloud-primary 以防止死循环 (self-loop)；如需启用云端备源，请显式配置 CLOUD_UPSTREAM_URL。`,
      );
    } else {
      upstreams.push({
        id: 'cloud-primary',
        baseUrl: normalizedCloudUrl,
        apiKey: cloudApiKey,
        defaultModel: cloudModel,
        timeoutMs: parsePositiveInt(
          env.GATEWAY_CLOUD_TIMEOUT_MS,
          DEFAULT_CLOUD_TIMEOUT_MS,
          'GATEWAY_CLOUD_TIMEOUT_MS',
        ),
      });
      hasCloud = true;
    }
  }

  // 3. 自动生成逻辑路由表
  const routes: RouteRule[] = [];
  if (hasLocal && hasCloud) {
    routes.push(
      {
        alias: 'agent-auto',
        targets: [
          { upstreamId: 'local-qwen', priority: 1, weight: 1 },
          { upstreamId: 'cloud-primary', priority: 2, weight: 1 },
        ],
      },
      { alias: 'agent-local', targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }] },
      { alias: 'agent-cloud', targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }] },
    );
  } else if (hasLocal) {
    routes.push(
      { alias: 'agent-auto', targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }] },
      { alias: 'agent-local', targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }] },
    );
  } else if (hasCloud) {
    routes.push(
      { alias: 'agent-auto', targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }] },
      { alias: 'agent-cloud', targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }] },
    );
  } else {
    warnings.push(
      '未检测到任何可用上游：请配置 LOCAL_MODEL_PATH 或 CLOUD_UPSTREAM_URL / LLM_BASE_URL，或使用 --config 指定 JSON 配置文件。',
    );
  }

  // 4. 默认模型定价与演示虚拟 Key
  const pricing: Record<string, ModelPricing> = {
    'local-qwen': { ...LOCAL_FREE_PRICING },
    'cloud-primary': { ...DEFAULT_CLOUD_PRICING },
  };

  const defaultRpm =
    overrides.defaultRpm !== undefined
      ? parsePositiveInt(overrides.defaultRpm, DEFAULT_RPM_LIMIT, 'overrides.defaultRpm')
      : parsePositiveInt(env.GATEWAY_DEFAULT_RPM, DEFAULT_RPM_LIMIT, 'GATEWAY_DEFAULT_RPM');
  const defaultTpm =
    overrides.defaultTpm !== undefined
      ? parsePositiveInt(overrides.defaultTpm, DEFAULT_TPM_LIMIT, 'overrides.defaultTpm')
      : parsePositiveInt(env.GATEWAY_DEFAULT_TPM, DEFAULT_TPM_LIMIT, 'GATEWAY_DEFAULT_TPM');
  const defaultBudgetUsd =
    overrides.defaultBudgetUsd !== undefined
      ? overrides.defaultBudgetUsd === null
        ? null
        : parseNonNegativeNumber(overrides.defaultBudgetUsd, 'overrides.defaultBudgetUsd')
      : parseEnvBudget(env.GATEWAY_DEFAULT_BUDGET_USD, DEFAULT_BUDGET_USD, 'GATEWAY_DEFAULT_BUDGET_USD');

  const initialKeys: CreateKeyInput[] = [
    {
      id: 'demo-dev',
      tenantId: 'tenant-dev',
      name: 'Demo Dev Key (All Routes)',
      allowedModels: ['*'],
      rpmLimit: defaultRpm,
      tpmLimit: defaultTpm,
      budgetUsd: defaultBudgetUsd,
    },
  ];
  if (hasLocal) {
    initialKeys.push({
      id: 'demo-local-only',
      tenantId: 'tenant-local',
      name: 'Demo Local-Only Key',
      allowedModels: ['agent-local'],
      rpmLimit: defaultRpm,
      tpmLimit: defaultTpm,
      budgetUsd: null,
    });
  }

  return {
    config: {
      host,
      port,
      adminKey,
      upstreams,
      routes,
      defaultRoute: 'agent-auto',
      retry,
      circuitBreaker,
      affinity,
      guardrails,
      pricing,
      defaultPricing: { ...DEFAULT_CLOUD_PRICING },
      requestTimeoutMs,
      maxBodyBytes,
      logDir,
      initialKeys,
    },
    warnings,
    adminKeyGenerated,
  };
}
// #endregion agent-gateway-config

/**
 * 从自定义 JSON 配置文件加载 Agent-Aware 网关配置，支持 ${ENV_VAR} 占位符展开与严格类型校验。
 */
export function loadConfigFromFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides: AgentGatewayConfigOverrides = {},
): LoadedAgentGatewayConfig {
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(
      `无法读取网关配置文件 "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `网关配置文件 "${filePath}" 不是合法的 JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`网关配置文件 "${filePath}" 顶层必须是 JSON 对象`);
  }

  const doc = parsed;

  if (doc.host !== undefined && (typeof doc.host !== 'string' || !doc.host.trim())) {
    throw new Error('配置项 host 必须是非空字符串');
  }
  const host =
    overrides.host?.trim() ||
    (typeof doc.host === 'string' && doc.host.trim()) ||
    env.GATEWAY_HOST?.trim() ||
    DEFAULT_HOST;

  const port =
    overrides.port !== undefined
      ? parsePort(overrides.port, DEFAULT_PORT, 'overrides.port')
      : doc.port !== undefined
        ? parsePort(doc.port, DEFAULT_PORT, 'config.port')
        : parsePort(env.GATEWAY_PORT, DEFAULT_PORT, 'GATEWAY_PORT');

  if (doc.logDir !== undefined && typeof doc.logDir !== 'string') {
    throw new Error('配置项 logDir 必须是字符串');
  }
  const logDir =
    overrides.logDir !== undefined
      ? overrides.logDir
      : typeof doc.logDir === 'string'
        ? doc.logDir.trim()
        : env.GATEWAY_LOG_DIR?.trim() || DEFAULT_LOG_DIR;

  let configAdminKey: string | undefined;
  if (doc.adminKey !== undefined) {
    if (typeof doc.adminKey !== 'string' || !doc.adminKey.trim()) {
      throw new Error('配置项 adminKey 必须是非空字符串');
    }
    configAdminKey = expandEnvPlaceholders(doc.adminKey, env, 'adminKey').trim();
    if (!configAdminKey) {
      throw new Error('配置项 adminKey 展开后不能为空');
    }
  }
  const explicitAdminKey =
    overrides.adminKey?.trim() ||
    configAdminKey ||
    env.GATEWAY_ADMIN_KEY?.trim() ||
    '';
  const adminKeyGenerated = explicitAdminKey === '';
  const adminKey = adminKeyGenerated ? generateAdminKey() : explicitAdminKey;

  if (doc.retry !== undefined && !isPlainObject(doc.retry)) {
    throw new Error('配置项 retry 必须是对象');
  }
  if (doc.circuitBreaker !== undefined && !isPlainObject(doc.circuitBreaker)) {
    throw new Error('配置项 circuitBreaker 必须是对象');
  }
  const { retry, circuitBreaker } = buildRetryAndBreaker(
    env,
    overrides,
    isPlainObject(doc.retry) ? doc.retry : {},
    isPlainObject(doc.circuitBreaker) ? doc.circuitBreaker : {},
  );

  if (doc.affinity !== undefined && !isPlainObject(doc.affinity)) {
    throw new Error('配置项 affinity 必须是对象');
  }
  if (doc.guardrails !== undefined && !isPlainObject(doc.guardrails)) {
    throw new Error('配置项 guardrails 必须是对象');
  }
  const { affinity, guardrails } = buildAffinityAndGuardrails(
    env,
    overrides,
    isPlainObject(doc.affinity) ? doc.affinity : {},
    isPlainObject(doc.guardrails) ? doc.guardrails : {},
    true,
  );

  const requestTimeoutMs =
    doc.requestTimeoutMs !== undefined
      ? parsePositiveInt(doc.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 'requestTimeoutMs')
      : parsePositiveInt(env.GATEWAY_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, 'GATEWAY_TIMEOUT_MS');

  const maxBodyBytes =
    doc.maxBodyBytes !== undefined
      ? parsePositiveInt(doc.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, 'maxBodyBytes')
      : parsePositiveInt(env.GATEWAY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 'GATEWAY_MAX_BODY_BYTES');

  // 校验并展开 upstreams
  if (!Array.isArray(doc.upstreams) || doc.upstreams.length === 0) {
    throw new Error('配置项 upstreams 必须是非空数组');
  }

  const upstreams: UpstreamTarget[] = [];
  const upstreamIds = new Set<string>();

  for (let i = 0; i < doc.upstreams.length; i += 1) {
    const item = doc.upstreams[i];
    if (!isPlainObject(item)) {
      throw new Error(`upstreams[${i}] 必须是对象`);
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) {
      throw new Error(`upstreams[${i}].id 必须是非空字符串`);
    }
    if (upstreamIds.has(id)) {
      throw new Error(`upstreams 中存在重复的 id: "${id}"`);
    }
    upstreamIds.add(id);

    if (typeof item.baseUrl !== 'string' || !item.baseUrl.trim()) {
      throw new Error(`upstreams[${i}].baseUrl 必须是非空字符串`);
    }
    const normalizedBaseUrl = normalizeBaseUrl(
      expandEnvPlaceholders(item.baseUrl, env, `upstreams[${i}].baseUrl`),
      `upstreams[${i}].baseUrl`,
    );

    if (isSelfLoopUrl(normalizedBaseUrl, host, port)) {
      throw new Error(
        `上游 "${id}" 的 baseUrl (${normalizedBaseUrl}) 指向网关自身 (${host}:${port})，会导致死循环 (self-loop)`,
      );
    }

    if (typeof item.defaultModel !== 'string' || !item.defaultModel.trim()) {
      throw new Error(`upstreams[${i}].defaultModel 必须是非空字符串`);
    }
    const defaultModel = expandEnvPlaceholders(
      item.defaultModel,
      env,
      `upstreams[${i}].defaultModel`,
    ).trim();
    if (!defaultModel) {
      throw new Error(`upstreams[${i}].defaultModel 展开后不能为空`);
    }

    let apiKey: string | undefined;
    if (item.apiKey !== undefined && item.apiKey !== null) {
      if (typeof item.apiKey !== 'string') {
        throw new Error(`upstreams[${i}].apiKey 必须是字符串`);
      }
      if (item.apiKey.trim() !== '') {
        apiKey = expandEnvPlaceholders(
          item.apiKey,
          env,
          `upstreams[${i}].apiKey`,
        ).trim();
      }
    }

    const timeoutMs =
      item.timeoutMs !== undefined
        ? parsePositiveInt(
            item.timeoutMs,
            requestTimeoutMs,
            `upstreams[${i}].timeoutMs`,
          )
        : undefined;

    upstreams.push({
      id,
      baseUrl: normalizedBaseUrl,
      apiKey,
      defaultModel,
      timeoutMs,
    });
  }

  // 校验 routes
  if (!Array.isArray(doc.routes) || doc.routes.length === 0) {
    throw new Error('配置项 routes 必须是非空数组');
  }

  const routes: RouteRule[] = [];
  const routeAliases = new Set<string>();

  for (let i = 0; i < doc.routes.length; i += 1) {
    const item = doc.routes[i];
    if (!isPlainObject(item)) {
      throw new Error(`routes[${i}] 必须是对象`);
    }
    const alias = typeof item.alias === 'string' ? item.alias.trim() : '';
    if (!alias) {
      throw new Error(`routes[${i}].alias 必须是非空字符串`);
    }
    if (routeAliases.has(alias)) {
      throw new Error(`routes 中存在重复的 alias: "${alias}"`);
    }
    routeAliases.add(alias);

    if (!Array.isArray(item.targets) || item.targets.length === 0) {
      throw new Error(`routes[${i}].targets ("${alias}") 必须是非空数组`);
    }

    const targets: RouteTargetRef[] = [];
    for (let j = 0; j < item.targets.length; j += 1) {
      const tItem = item.targets[j];
      if (!isPlainObject(tItem)) {
        throw new Error(`routes[${i}].targets[${j}] 必须是对象`);
      }
      const upstreamId =
        typeof tItem.upstreamId === 'string' ? tItem.upstreamId.trim() : '';
      if (!upstreamId || !upstreamIds.has(upstreamId)) {
        throw new Error(
          `routes[${i}].targets[${j}].upstreamId 引用了不存在的上游 "${upstreamId}"`,
        );
      }

      const priority = tItem.priority;
      if (
        typeof priority !== 'number' ||
        !Number.isInteger(priority) ||
        priority < 1
      ) {
        throw new Error(
          `routes[${i}].targets[${j}].priority 必须是 >= 1 的整数，实际收到: ${String(priority)}`,
        );
      }

      const weight = tItem.weight;
      if (
        typeof weight !== 'number' ||
        !Number.isInteger(weight) ||
        weight < 1
      ) {
        throw new Error(
          `routes[${i}].targets[${j}].weight 必须是 >= 1 的整数，实际收到: ${String(weight)}`,
        );
      }

      let model: string | undefined;
      if (tItem.model !== undefined && tItem.model !== null) {
        if (typeof tItem.model !== 'string') {
          throw new Error(`routes[${i}].targets[${j}].model 必须是字符串`);
        }
        const trimmedModel = tItem.model.trim();
        if (trimmedModel) {
          model = expandEnvPlaceholders(
            trimmedModel,
            env,
            `routes[${i}].targets[${j}].model`,
          ).trim();
        }
      }

      targets.push({ upstreamId, model, priority, weight });
    }

    routes.push({ alias, targets });
  }

  // 校验 defaultRoute
  const defaultRoute =
    typeof doc.defaultRoute === 'string' ? doc.defaultRoute.trim() : '';
  if (!defaultRoute) {
    throw new Error('配置项 defaultRoute 必须是非空字符串');
  }
  if (!routeAliases.has(defaultRoute)) {
    throw new Error(
      `配置项 defaultRoute ("${defaultRoute}") 未在 routes 中定义`,
    );
  }

  // 校验 pricing & defaultPricing
  const defaultPricing =
    doc.defaultPricing !== undefined
      ? parseModelPricing(doc.defaultPricing, 'defaultPricing')
      : { ...DEFAULT_CLOUD_PRICING };

  const pricing: Record<string, ModelPricing> = {};
  if (doc.pricing !== undefined) {
    if (!isPlainObject(doc.pricing)) {
      throw new Error('配置项 pricing 必须是对象');
    }
    for (const [upstreamId, rawPricing] of Object.entries(doc.pricing)) {
      pricing[upstreamId] = parseModelPricing(rawPricing, `pricing.${upstreamId}`);
    }
  }

  // 校验 initialKeys
  let initialKeys: CreateKeyInput[] | undefined;
  if (doc.initialKeys !== undefined) {
    if (!Array.isArray(doc.initialKeys)) {
      throw new Error('配置项 initialKeys 必须是数组');
    }
    initialKeys = doc.initialKeys.map((item, idx) =>
      parseInitialKey(item, idx, env),
    );
  }

  return {
    config: {
      host,
      port,
      adminKey,
      upstreams,
      routes,
      defaultRoute,
      retry,
      circuitBreaker,
      affinity,
      guardrails,
      pricing,
      defaultPricing,
      requestTimeoutMs,
      maxBodyBytes,
      logDir,
      ...(initialKeys !== undefined ? { initialKeys } : {}),
    },
    warnings: [],
    adminKeyGenerated,
  };
}
