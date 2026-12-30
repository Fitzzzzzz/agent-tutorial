import fs from 'node:fs';
import type {
  CircuitBreakerConfig,
  ResilientGatewayConfig,
  RetryPolicy,
  RouteRule,
  RouteTargetRef,
  UpstreamTarget,
} from './types.js';

export interface ConfigOverrides {
  host?: string;
  port?: number;
  logDir?: string;
  cbThreshold?: number;
  cbCooldownMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
}

export interface LoadedGatewayConfig {
  config: ResilientGatewayConfig;
  warnings: string[];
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

// #region hybrid-config
/**
 * 判断上游地址是否指向网关自身的监听 host:port，防止 .env 中的
 * LLM_BASE_URL=http://127.0.0.1:3100/v1（给 Agent 连网关用的配置）被网关误当作云端上游而造成死循环。
 */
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

  if (targetHost === gwHost) {
    return true;
  }

  if (
    LOCAL_EQUIVALENT_HOSTS.has(gwHost) &&
    LOCAL_EQUIVALENT_HOSTS.has(targetHost)
  ) {
    return true;
  }

  return false;
}

/**
 * 零配置混合装配：直接从环境变量（.env）自动发现本地推理引擎 + 云端备源，
 * 生成 agent-auto / agent-local / agent-cloud 路由并内置自环防护。
 */
export function buildConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConfigOverrides = {},
): LoadedGatewayConfig {
  const warnings: string[] = [];

  const host = overrides.host?.trim() || env.GATEWAY_HOST?.trim() || DEFAULT_HOST;
  const port =
    overrides.port !== undefined
      ? parsePort(overrides.port, DEFAULT_PORT, 'overrides.port')
      : parsePort(env.GATEWAY_PORT, DEFAULT_PORT, 'GATEWAY_PORT');
  const logDir =
    overrides.logDir !== undefined
      ? overrides.logDir
      : env.GATEWAY_LOG_DIR?.trim() || DEFAULT_LOG_DIR;

  const retryBaseMs =
    overrides.retryBaseMs !== undefined
      ? parsePositiveInt(overrides.retryBaseMs, DEFAULT_RETRY_BASE_MS, 'overrides.retryBaseMs')
      : parsePositiveInt(env.GATEWAY_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS, 'GATEWAY_RETRY_BASE_MS');

  const retry: RetryPolicy = {
    maxRetriesPerTarget:
      overrides.maxRetries !== undefined
        ? parseNonNegativeInt(overrides.maxRetries, DEFAULT_MAX_RETRIES, 'overrides.maxRetries')
        : parseNonNegativeInt(env.GATEWAY_MAX_RETRIES, DEFAULT_MAX_RETRIES, 'GATEWAY_MAX_RETRIES'),
    baseDelayMs: retryBaseMs,
    maxDelayMs: Math.max(
      parsePositiveInt(env.GATEWAY_RETRY_MAX_MS, DEFAULT_RETRY_MAX_MS, 'GATEWAY_RETRY_MAX_MS'),
      retryBaseMs,
    ),
    jitterRatio: DEFAULT_RETRY_JITTER_RATIO,
  };

  const circuitBreaker: CircuitBreakerConfig = {
    failureThreshold:
      overrides.cbThreshold !== undefined
        ? parsePositiveInt(overrides.cbThreshold, DEFAULT_CB_THRESHOLD, 'overrides.cbThreshold')
        : parsePositiveInt(env.GATEWAY_CB_THRESHOLD, DEFAULT_CB_THRESHOLD, 'GATEWAY_CB_THRESHOLD'),
    cooldownMs:
      overrides.cbCooldownMs !== undefined
        ? parseNonNegativeInt(overrides.cbCooldownMs, DEFAULT_CB_COOLDOWN_MS, 'overrides.cbCooldownMs')
        : parseNonNegativeInt(env.GATEWAY_CB_COOLDOWN_MS, DEFAULT_CB_COOLDOWN_MS, 'GATEWAY_CB_COOLDOWN_MS'),
  };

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

  // 1. 本地推理引擎（支持 G1 的 GATEWAY_UPSTREAM_*，以及 mlx-lm 的 LOCAL_MODEL_PATH / LOCAL_ENGINE_*）
  const gatewayUpstreamUrl = env.GATEWAY_UPSTREAM_URL?.trim() || '';
  const gatewayUpstreamModel = env.GATEWAY_UPSTREAM_MODEL?.trim() || '';
  const gatewayUpstreamApiKey =
    env.GATEWAY_UPSTREAM_API_KEY?.trim() || undefined;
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
    let localBaseUrl: string;
    if (gatewayUpstreamUrl) {
      localBaseUrl = normalizeBaseUrl(
        gatewayUpstreamUrl,
        'GATEWAY_UPSTREAM_URL',
      );
    } else {
      const localHost = localHostEnv || DEFAULT_LOCAL_ENGINE_HOST;
      const localPort = parsePort(
        localPortEnv || undefined,
        DEFAULT_LOCAL_ENGINE_PORT,
        'LOCAL_ENGINE_PORT',
        1,
      );
      localBaseUrl = normalizeBaseUrl(
        `http://${formatHostForUrl(localHost)}:${localPort}/v1`,
        'LOCAL_ENGINE',
      );
    }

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

  // 2. 云端备源（优先使用 CLOUD_UPSTREAM_*，未设置时回落到 LLM_*）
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
      {
        alias: 'agent-local',
        targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }],
      },
      {
        alias: 'agent-cloud',
        targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }],
      },
    );
  } else if (hasLocal) {
    routes.push(
      {
        alias: 'agent-auto',
        targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }],
      },
      {
        alias: 'agent-local',
        targets: [{ upstreamId: 'local-qwen', priority: 1, weight: 1 }],
      },
    );
  } else if (hasCloud) {
    routes.push(
      {
        alias: 'agent-auto',
        targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }],
      },
      {
        alias: 'agent-cloud',
        targets: [{ upstreamId: 'cloud-primary', priority: 1, weight: 1 }],
      },
    );
  } else {
    warnings.push(
      '未检测到任何可用上游：请配置 LOCAL_MODEL_PATH 或 CLOUD_UPSTREAM_URL / LLM_BASE_URL，或使用 --config 指定 JSON 配置文件。',
    );
  }

  return {
    config: {
      host,
      port,
      upstreams,
      routes,
      defaultRoute: 'agent-auto',
      retry,
      circuitBreaker,
      requestTimeoutMs,
      maxBodyBytes,
      logDir,
    },
    warnings,
  };
}
// #endregion hybrid-config

/**
 * 从自定义 JSON 配置文件加载多上游与权重路由表，支持 ${ENV_VAR} 占位符展开与全量合法性校验。
 */
export function loadConfigFromFile(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConfigOverrides = {},
): LoadedGatewayConfig {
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

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`网关配置文件 "${filePath}" 顶层必须是 JSON 对象`);
  }

  const doc = parsed as Record<string, unknown>;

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

  const logDir =
    overrides.logDir !== undefined
      ? overrides.logDir
      : typeof doc.logDir === 'string'
        ? doc.logDir.trim()
        : env.GATEWAY_LOG_DIR?.trim() || DEFAULT_LOG_DIR;

  if (
    doc.retry !== undefined &&
    (!doc.retry || typeof doc.retry !== 'object' || Array.isArray(doc.retry))
  ) {
    throw new Error('配置项 retry 必须是对象');
  }
  const rawRetry = (
    doc.retry && typeof doc.retry === 'object' && !Array.isArray(doc.retry)
      ? doc.retry
      : {}
  ) as Record<string, unknown>;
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

  if (
    doc.circuitBreaker !== undefined &&
    (!doc.circuitBreaker ||
      typeof doc.circuitBreaker !== 'object' ||
      Array.isArray(doc.circuitBreaker))
  ) {
    throw new Error('配置项 circuitBreaker 必须是对象');
  }
  const rawCb = (
    doc.circuitBreaker &&
    typeof doc.circuitBreaker === 'object' &&
    !Array.isArray(doc.circuitBreaker)
      ? doc.circuitBreaker
      : {}
  ) as Record<string, unknown>;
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
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`upstreams[${i}] 必须是对象`);
    }
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!id) {
      throw new Error(`upstreams[${i}].id 必须是非空字符串`);
    }
    if (upstreamIds.has(id)) {
      throw new Error(`upstreams 中存在重复的 id: "${id}"`);
    }
    upstreamIds.add(id);

    if (typeof obj.baseUrl !== 'string' || !obj.baseUrl.trim()) {
      throw new Error(`upstreams[${i}].baseUrl 必须是非空字符串`);
    }
    const expandedBaseUrl = expandEnvPlaceholders(
      obj.baseUrl,
      env,
      `upstreams[${i}].baseUrl`,
    );
    const normalizedBaseUrl = normalizeBaseUrl(
      expandedBaseUrl,
      `upstreams[${i}].baseUrl`,
    );

    if (isSelfLoopUrl(normalizedBaseUrl, host, port)) {
      throw new Error(
        `上游 "${id}" 的 baseUrl (${normalizedBaseUrl}) 指向网关自身 (${host}:${port})，会导致死循环 (self-loop)`,
      );
    }

    if (typeof obj.defaultModel !== 'string' || !obj.defaultModel.trim()) {
      throw new Error(`upstreams[${i}].defaultModel 必须是非空字符串`);
    }
    const defaultModel = expandEnvPlaceholders(
      obj.defaultModel,
      env,
      `upstreams[${i}].defaultModel`,
    ).trim();
    if (!defaultModel) {
      throw new Error(`upstreams[${i}].defaultModel 展开后不能为空`);
    }

    let apiKey: string | undefined;
    if (obj.apiKey !== undefined && obj.apiKey !== null) {
      if (typeof obj.apiKey !== 'string') {
        throw new Error(`upstreams[${i}].apiKey 必须是字符串`);
      }
      if (obj.apiKey.trim() !== '') {
        apiKey = expandEnvPlaceholders(
          obj.apiKey,
          env,
          `upstreams[${i}].apiKey`,
        ).trim();
      }
    }

    const timeoutMs =
      obj.timeoutMs !== undefined
        ? parsePositiveInt(
            obj.timeoutMs,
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
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`routes[${i}] 必须是对象`);
    }
    const obj = item as Record<string, unknown>;
    const alias = typeof obj.alias === 'string' ? obj.alias.trim() : '';
    if (!alias) {
      throw new Error(`routes[${i}].alias 必须是非空字符串`);
    }
    if (routeAliases.has(alias)) {
      throw new Error(`routes 中存在重复的 alias: "${alias}"`);
    }
    routeAliases.add(alias);

    if (!Array.isArray(obj.targets) || obj.targets.length === 0) {
      throw new Error(`routes[${i}].targets ("${alias}") 必须是非空数组`);
    }

    const targets: RouteTargetRef[] = [];
    for (let j = 0; j < obj.targets.length; j += 1) {
      const tItem = obj.targets[j];
      if (!tItem || typeof tItem !== 'object' || Array.isArray(tItem)) {
        throw new Error(`routes[${i}].targets[${j}] 必须是对象`);
      }
      const tObj = tItem as Record<string, unknown>;
      const upstreamId =
        typeof tObj.upstreamId === 'string' ? tObj.upstreamId.trim() : '';
      if (!upstreamId || !upstreamIds.has(upstreamId)) {
        throw new Error(
          `routes[${i}].targets[${j}].upstreamId 引用了不存在的上游 "${upstreamId}"`,
        );
      }

      const priority = tObj.priority;
      if (
        typeof priority !== 'number' ||
        !Number.isInteger(priority) ||
        priority < 1
      ) {
        throw new Error(
          `routes[${i}].targets[${j}].priority 必须是 >= 1 的整数，实际收到: ${String(priority)}`,
        );
      }

      const weight = tObj.weight;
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
      if (tObj.model !== undefined && tObj.model !== null) {
        if (typeof tObj.model !== 'string') {
          throw new Error(`routes[${i}].targets[${j}].model 必须是字符串`);
        }
        const trimmedModel = tObj.model.trim();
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

  return {
    config: {
      host,
      port,
      upstreams,
      routes,
      defaultRoute,
      retry,
      circuitBreaker,
      requestTimeoutMs,
      maxBodyBytes,
      logDir,
    },
    warnings: [],
  };
}
