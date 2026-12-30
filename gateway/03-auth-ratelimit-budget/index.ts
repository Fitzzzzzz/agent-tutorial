import 'dotenv/config';
import type { AddressInfo } from 'node:net';
import {
  buildConfigFromEnv,
  loadConfigFromFile,
  type GovernedConfigOverrides,
} from './config.js';
import { CircuitBreakerRegistry } from './circuit-breaker.js';
import { AccessLogStore } from './logger.js';
import { createGovernedProxyServer } from './proxy.js';
import type { GatewayRequestLog, RouteRule } from './types.js';

interface ParsedCliArgs {
  help: boolean;
  configPath?: string;
  overrides: GovernedConfigOverrides;
}

function printUsage(): void {
  console.log(`用法: npm run gateway:03 -- [选项]

选项:
  --config <path>              JSON 治理配置文件路径（省略时自动从 .env 装配混合路由与演示虚拟 Key）
  --host <host>                监听地址（默认 GATEWAY_HOST 或 127.0.0.1）
  --port <port>                监听端口，0..65535（默认 GATEWAY_PORT 或 3100）
  --log-dir <dir>              JSONL 访问日志与账本目录（默认 GATEWAY_LOG_DIR 或 .gateway-logs）
  --admin-key <key>            管理面 API Key（默认 GATEWAY_ADMIN_KEY，未设时自动随机生成）
  --rpm <n>                    默认演示 Key 每分钟请求限流，正整数（默认 GATEWAY_DEFAULT_RPM 或 20）
  --tpm <n>                    默认演示 Key 每分钟 Token 限流，正整数（默认 GATEWAY_DEFAULT_TPM 或 40000）
  --budget-usd <num|unlimited> 默认演示 Key 预算上限，非负数字或 unlimited（默认 GATEWAY_DEFAULT_BUDGET_USD 或 1.0）
  --cb-threshold <n>           熔断连续失败阈值，正整数（默认 GATEWAY_CB_THRESHOLD 或 3）
  --cb-cooldown-ms <ms>        熔断冷却毫秒数，非负整数（默认 GATEWAY_CB_COOLDOWN_MS 或 15000）
  --max-retries <n>            单上游最大重试次数，非负整数（默认 GATEWAY_MAX_RETRIES 或 1）
  --retry-base-ms <ms>         指数退避基础延迟毫秒数，正整数（默认 GATEWAY_RETRY_BASE_MS 或 250）
  -h, --help                   显示此帮助信息`);
}

function parseStrictInt(
  raw: string,
  flagName: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`参数 ${flagName} 必须是整数，实际收到: ${raw}`);
  }
  const value = Number(trimmed);
  if (
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    const rangeDesc =
      max === Number.MAX_SAFE_INTEGER ? `>= ${min}` : `${min}..${max}`;
    throw new Error(
      `参数 ${flagName} 必须是 ${rangeDesc} 的整数，实际收到: ${raw}`,
    );
  }
  return value;
}

function parseBudgetUsd(raw: string): number | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'unlimited' || lower === 'null') {
    return null;
  }
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new Error(
      `参数 --budget-usd 必须是非负数字或 unlimited，实际收到: ${raw}`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `参数 --budget-usd 必须是非负数字或 unlimited，实际收到: ${raw}`,
    );
  }
  return value;
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { help: true, overrides: {} };
  }

  let configPath: string | undefined;
  const overrides: GovernedConfigOverrides = {};

  const readValue = (
    flag: string,
    idx: number,
  ): { val: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1).trim();
      if (!val) throw new Error(`参数 ${flag}= 缺少值`);
      return { val, nextIdx: idx };
    }
    const val = argv[idx + 1]?.trim();
    if (!val || val.startsWith('-')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return { val, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' || arg.startsWith('--config=')) {
      const res = readValue('--config', i);
      configPath = res.val;
      i = res.nextIdx;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const res = readValue('--host', i);
      overrides.host = res.val;
      i = res.nextIdx;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const res = readValue('--port', i);
      overrides.port = parseStrictInt(res.val, '--port', 0, 65535);
      i = res.nextIdx;
    } else if (arg === '--log-dir' || arg.startsWith('--log-dir=')) {
      const res = readValue('--log-dir', i);
      overrides.logDir = res.val;
      i = res.nextIdx;
    } else if (arg === '--admin-key' || arg.startsWith('--admin-key=')) {
      const res = readValue('--admin-key', i);
      overrides.adminKey = res.val;
      i = res.nextIdx;
    } else if (arg === '--rpm' || arg.startsWith('--rpm=')) {
      const res = readValue('--rpm', i);
      overrides.defaultRpm = parseStrictInt(res.val, '--rpm', 1);
      i = res.nextIdx;
    } else if (arg === '--tpm' || arg.startsWith('--tpm=')) {
      const res = readValue('--tpm', i);
      overrides.defaultTpm = parseStrictInt(res.val, '--tpm', 1);
      i = res.nextIdx;
    } else if (arg === '--budget-usd' || arg.startsWith('--budget-usd=')) {
      const res = readValue('--budget-usd', i);
      overrides.defaultBudgetUsd = parseBudgetUsd(res.val);
      i = res.nextIdx;
    } else if (arg === '--cb-threshold' || arg.startsWith('--cb-threshold=')) {
      const res = readValue('--cb-threshold', i);
      overrides.cbThreshold = parseStrictInt(res.val, '--cb-threshold', 1);
      i = res.nextIdx;
    } else if (
      arg === '--cb-cooldown-ms' ||
      arg.startsWith('--cb-cooldown-ms=')
    ) {
      const res = readValue('--cb-cooldown-ms', i);
      overrides.cbCooldownMs = parseStrictInt(res.val, '--cb-cooldown-ms', 0);
      i = res.nextIdx;
    } else if (arg === '--max-retries' || arg.startsWith('--max-retries=')) {
      const res = readValue('--max-retries', i);
      overrides.maxRetries = parseStrictInt(res.val, '--max-retries', 0);
      i = res.nextIdx;
    } else if (
      arg === '--retry-base-ms' ||
      arg.startsWith('--retry-base-ms=')
    ) {
      const res = readValue('--retry-base-ms', i);
      overrides.retryBaseMs = parseStrictInt(res.val, '--retry-base-ms', 1);
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看帮助）`);
    }
  }

  return { help: false, configPath, overrides };
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function formatRouteRule(rule: RouteRule): string {
  const byPriority = new Map<number, string[]>();
  for (const target of rule.targets) {
    const label = `${target.upstreamId}(w=${target.weight})`;
    const list = byPriority.get(target.priority);
    if (list) {
      list.push(label);
    } else {
      byPriority.set(target.priority, [label]);
    }
  }
  const priorities = [...byPriority.keys()].sort((a, b) => a - b);
  return priorities
    .map((p) => `P${p}[${byPriority.get(p)!.join(', ')}]`)
    .join(' -> ');
}

function governanceTag(
  kind: 'auth' | 'acl' | 'ratelimit' | 'budget' | 'admin',
): string {
  switch (kind) {
    case 'auth':
    case 'acl':
      return '[Auth]';
    case 'ratelimit':
      return '[RateLimit]';
    case 'budget':
      return '[Budget]';
    case 'admin':
      return '[Admin]';
  }
}

// #region gateway03-cli
function formatAccessLog(entry: GatewayRequestLog): string {
  const mode = entry.stream ? 'stream' : 'sync';
  const tenantId = entry.tenantId || 'anonymous';
  const routeAlias = entry.routeAlias || '-';
  const upstreamId = entry.upstreamId || 'none';
  const cost = `$${entry.costUsd.toFixed(6)}`;
  const ttft = entry.ttftMs !== null ? `${entry.ttftMs}ms` : '-';
  const speed =
    entry.tokensPerSec !== null ? `${entry.tokensPerSec} tok/s` : '- tok/s';
  const promptTok = entry.promptTokens ?? '-';
  const completionTok = entry.completionTokens ?? '-';

  return (
    `[Gateway] ${entry.requestId} ${entry.statusCode} ${entry.outcome} (${mode})` +
    ` | tenant=${tenantId} | route=${routeAlias} -> ${upstreamId}` +
    ` | cost=${cost} | TTFT=${ttft} | total=${entry.totalMs}ms | ${speed}` +
    ` | in=${promptTok} out=${completionTok}`
  );
}

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printUsage();
    process.exit(0);
  }

  const { config, warnings, adminKeyGenerated } = parsed.configPath
    ? loadConfigFromFile(parsed.configPath, process.env, parsed.overrides)
    : buildConfigFromEnv(process.env, parsed.overrides);

  for (const warning of warnings) {
    console.warn(`[Router] 警告: ${warning}`);
  }

  const logStore = new AccessLogStore({
    logDir: config.logDir,
    onLog: (entry) => {
      console.log(formatAccessLog(entry));
    },
  });

  const breakers = new CircuitBreakerRegistry(
    config.upstreams,
    config.circuitBreaker,
    {
      onStateChange: (upstreamId, from, to, reason) => {
        const suffix = reason ? ` (${reason})` : '';
        console.log(
          `[CircuitBreaker] ${upstreamId}: ${from} -> ${to}${suffix}`,
        );
      },
    },
  );

  const { server, initialIssuedKeys } = createGovernedProxyServer(config, {
    logStore,
    breakers,
    onFallback: ({ requestId, fromUpstream, toUpstream, reason }) => {
      console.log(
        `[Fallback] ${requestId}: ${fromUpstream} -> ${toUpstream ?? 'none'} (${reason})`,
      );
    },
    onGovernanceEvent: ({ kind, requestId, detail }) => {
      console.log(`${governanceTag(kind)} ${requestId}: ${detail}`);
    },
  });

  server.on('error', (err) => {
    console.error(`[Gateway] 启动失败: ${err.message}`);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const addr = server.address() as AddressInfo | null;
    const boundPort = addr?.port ?? config.port;
    console.log(
      `Gateway 03 治理推理网关已启动：http://${formatHostForUrl(config.host)}:${boundPort}`,
    );
    const adminHint = adminKeyGenerated
      ? '（仅启动时展示，请勿提交到代码库）'
      : '';
    console.log(`  Admin: ${config.adminKey}${adminHint}`);
    if (initialIssuedKeys.length === 0) {
      console.log('  租户: (无预置虚拟 Key，请通过 POST /admin/keys 签发)');
    } else {
      console.log('  租户:');
      for (const { key, rawKey } of initialIssuedKeys) {
        const models = key.allowedModels?.length
          ? key.allowedModels.join(',')
          : '*';
        const budget =
          key.budgetUsd === null ? 'unlimited' : `$${key.budgetUsd}`;
        console.log(
          `    ${key.tenantId} (${key.id} / ${key.name}) | models=[${models}] | rpm=${key.rpmLimit} tpm=${key.tpmLimit} | budget=${budget}`,
        );
        console.log(`      key=${rawKey}`);
      }
    }
    if (config.routes.length === 0) {
      console.log('  路由表: (无可用路由)');
    } else {
      console.log('  路由表:');
      for (const rule of config.routes) {
        console.log(`    ${rule.alias}: ${formatRouteRule(rule)}`);
      }
    }
    console.log(`  日志目录: ${config.logDir?.trim() || '(disabled)'}`);
    console.log(
      '  观测端点: GET /health | GET /v1/models | POST /admin/keys | GET /admin/keys | POST /admin/keys/:id/revoke | GET /admin/usage | GET /gateway/metrics',
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Gateway] 收到 ${signal}，正在关闭治理推理网关...`);
    server.closeIdleConnections?.();
    server.close((err) => {
      if (err) {
        console.error(`[Gateway] 关闭失败: ${err.message}`);
        process.exit(1);
      }
      process.exit(0);
    });
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 3_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

try {
  main();
} catch (err) {
  console.error(
    `[Gateway] 启动错误: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
// #endregion gateway03-cli
