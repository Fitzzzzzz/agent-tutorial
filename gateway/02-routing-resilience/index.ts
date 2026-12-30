import 'dotenv/config';
import type { AddressInfo } from 'node:net';
import {
  buildConfigFromEnv,
  loadConfigFromFile,
  type ConfigOverrides,
} from './config.js';
import { CircuitBreakerRegistry } from './circuit-breaker.js';
import { AccessLogStore } from './logger.js';
import { createResilientProxyServer } from './proxy.js';
import type { GatewayRequestLog, RouteRule } from './types.js';

interface ParsedCliArgs {
  help: boolean;
  configPath?: string;
  overrides: ConfigOverrides;
}

function printUsage(): void {
  console.log(`用法: npm run gateway:02 -- [选项]

选项:
  --config <path>         JSON 路由配置文件路径（省略时自动从 .env 装配本地 + 云端混合路由）
  --host <host>           监听地址（默认 GATEWAY_HOST 或 127.0.0.1）
  --port <port>           监听端口，0..65535（默认 GATEWAY_PORT 或 3100）
  --log-dir <dir>         JSONL 访问日志目录（默认 GATEWAY_LOG_DIR 或 .gateway-logs）
  --cb-threshold <n>      熔断连续失败阈值，正整数（默认 GATEWAY_CB_THRESHOLD 或 3）
  --cb-cooldown-ms <ms>   熔断冷却毫秒数，非负整数（默认 GATEWAY_CB_COOLDOWN_MS 或 15000）
  --max-retries <n>       单上游最大重试次数，非负整数（默认 GATEWAY_MAX_RETRIES 或 1）
  --retry-base-ms <ms>    指数退避基础延迟毫秒数，正整数（默认 GATEWAY_RETRY_BASE_MS 或 250）
  -h, --help              显示此帮助信息`);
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

function parseCliArgs(argv: string[]): ParsedCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    return { help: true, overrides: {} };
  }

  let configPath: string | undefined;
  const overrides: ConfigOverrides = {};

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

// #region gateway02-cli
function formatAccessLog(entry: GatewayRequestLog): string {
  const mode = entry.stream ? 'stream' : 'sync';
  const routeAlias = entry.routeAlias || '-';
  const upstreamId = entry.upstreamId || 'none';
  const fallbackPart = entry.fallbackUsed ? ', FALLBACK' : '';
  const ttft = entry.ttftMs !== null ? `${entry.ttftMs}ms` : '-';
  const speed =
    entry.tokensPerSec !== null ? `${entry.tokensPerSec} tok/s` : '- tok/s';
  const promptTok = entry.promptTokens ?? '-';
  const completionTok = entry.completionTokens ?? '-';
  const cachedPart =
    entry.cachedTokens !== null && entry.cachedTokens > 0
      ? ` cached=${entry.cachedTokens}`
      : '';

  return (
    `[Gateway] ${entry.requestId} ${entry.statusCode} ${entry.outcome} (${mode})` +
    ` | route=${routeAlias} -> ${upstreamId} (attempts=${entry.attempts}${fallbackPart})` +
    ` | TTFT=${ttft} | total=${entry.totalMs}ms | ${speed}` +
    ` | in=${promptTok} out=${completionTok}${cachedPart}`
  );
}

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    printUsage();
    process.exit(0);
  }

  const { config, warnings } = parsed.configPath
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
        console.log(`[CircuitBreaker] ${upstreamId}: ${from} -> ${to}${suffix}`);
      },
    },
  );

  const { server } = createResilientProxyServer(config, {
    logStore,
    breakers,
    onFallback: ({ requestId, fromUpstream, toUpstream, reason }) => {
      console.log(
        `[Fallback] ${requestId}: ${fromUpstream} -> ${toUpstream ?? 'none'} (${reason})`,
      );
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
      `Gateway 02 多上游容灾代理已启动：http://${formatHostForUrl(config.host)}:${boundPort}`,
    );
    if (config.routes.length === 0) {
      console.log('  路由表: (无可用路由)');
    } else {
      console.log('  路由表:');
      for (const rule of config.routes) {
        console.log(`    ${rule.alias}: ${formatRouteRule(rule)}`);
      }
    }
    console.log(
      `  熔断: failureThreshold=${config.circuitBreaker.failureThreshold}, cooldownMs=${config.circuitBreaker.cooldownMs}ms` +
        ` | 重试: maxRetries=${config.retry.maxRetriesPerTarget}, baseDelay=${config.retry.baseDelayMs}ms`,
    );
    console.log(`  日志目录: ${config.logDir?.trim() || '(disabled)'}`);
    console.log(
      '  观测端点: GET /health | GET /v1/models | GET /gateway/upstreams | GET /gateway/routes | GET /gateway/metrics | GET /gateway/logs',
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Gateway] 收到 ${signal}，正在关闭多上游容灾代理...`);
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
// #endregion gateway02-cli
