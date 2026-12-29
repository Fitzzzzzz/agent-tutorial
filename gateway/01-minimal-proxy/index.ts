import 'dotenv/config';
import type { AddressInfo } from 'node:net';
import { createMinimalProxyServer } from './proxy.js';
import { AccessLogStore } from './logger.js';
import type { GatewayConfig, GatewayRequestLog } from './types.js';

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

function printUsage(): void {
  console.log(`用法: npm run gateway:01 -- [选项]

选项:
  --host <host>           监听地址（默认 GATEWAY_HOST 或 127.0.0.1）
  --port <port>           监听端口，0..65535（默认 GATEWAY_PORT 或 3100）
  --upstream <url>        上游 OpenAI 兼容服务 Base URL（默认 GATEWAY_UPSTREAM_URL 或 http://127.0.0.1:8080/v1）
  --model <name>          默认上游模型名（默认 GATEWAY_UPSTREAM_MODEL）
  --force-model [bool]    是否强制改写上游模型名，默认 GATEWAY_FORCE_MODEL 或 false
  --log-dir <dir>         JSONL 访问日志目录（默认 GATEWAY_LOG_DIR 或 .gateway-logs）
  --timeout <ms>          单次上游推理超时毫秒数（默认 GATEWAY_TIMEOUT_MS 或 120000）
  -h, --help              显示此帮助信息`);
}

function parseBool(value: string, flagName: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  throw new Error(`参数 ${flagName} 需要布尔值 (true/false)，实际收到: ${value}`);
}

function parsePort(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${source} 必须是 0..65535 的整数，实际收到: ${raw}`);
  }
  const port = Number(trimmed);
  if (!Number.isFinite(port) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${source} 必须是 0..65535 的整数，实际收到: ${raw}`);
  }
  return port;
}

function parseTimeout(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${source} 必须是正整数毫秒值，实际收到: ${raw}`);
  }
  const ms = Number(trimmed);
  if (!Number.isFinite(ms) || !Number.isInteger(ms) || ms <= 0) {
    throw new Error(`${source} 必须是正整数毫秒值，实际收到: ${raw}`);
  }
  return ms;
}

function parseCliConfig(argv: string[]): GatewayConfig | null {
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return null;
  }

  let host = process.env.GATEWAY_HOST?.trim() || '127.0.0.1';
  let port = parsePort(process.env.GATEWAY_PORT?.trim() || '3100', 'GATEWAY_PORT');
  let upstreamUrl =
    process.env.GATEWAY_UPSTREAM_URL?.trim() || 'http://127.0.0.1:8080/v1';
  const upstreamApiKey = process.env.GATEWAY_UPSTREAM_API_KEY?.trim() || undefined;
  let defaultUpstreamModel = process.env.GATEWAY_UPSTREAM_MODEL?.trim() || undefined;
  let forceUpstreamModel =
    process.env.GATEWAY_FORCE_MODEL !== undefined &&
    process.env.GATEWAY_FORCE_MODEL.trim() !== ''
      ? parseBool(process.env.GATEWAY_FORCE_MODEL, 'GATEWAY_FORCE_MODEL')
      : false;
  let requestTimeoutMs = parseTimeout(
    process.env.GATEWAY_TIMEOUT_MS?.trim() || '120000',
    'GATEWAY_TIMEOUT_MS',
  );
  let logDir = process.env.GATEWAY_LOG_DIR?.trim() || '.gateway-logs';

  const readValue = (flag: string, idx: number): { val: string; nextIdx: number } => {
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

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' || arg.startsWith('--host=')) {
      const res = readValue('--host', i);
      host = res.val;
      i = res.nextIdx;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const res = readValue('--port', i);
      port = parsePort(res.val, '--port');
      i = res.nextIdx;
    } else if (arg === '--upstream' || arg.startsWith('--upstream=')) {
      const res = readValue('--upstream', i);
      upstreamUrl = res.val;
      i = res.nextIdx;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const res = readValue('--model', i);
      defaultUpstreamModel = res.val;
      i = res.nextIdx;
    } else if (arg === '--force-model') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        forceUpstreamModel = parseBool(next, '--force-model');
        i += 1;
      } else {
        forceUpstreamModel = true;
      }
    } else if (arg.startsWith('--force-model=')) {
      forceUpstreamModel = parseBool(arg.slice('--force-model='.length), '--force-model');
    } else if (arg === '--no-force-model') {
      forceUpstreamModel = false;
    } else if (arg === '--log-dir' || arg.startsWith('--log-dir=')) {
      const res = readValue('--log-dir', i);
      logDir = res.val;
      i = res.nextIdx;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const res = readValue('--timeout', i);
      requestTimeoutMs = parseTimeout(res.val, '--timeout');
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}（使用 --help 查看帮助）`);
    }
  }

  return {
    host,
    port,
    upstreamUrl: upstreamUrl.replace(/\/+$/, ''),
    upstreamApiKey,
    defaultUpstreamModel,
    forceUpstreamModel,
    requestTimeoutMs,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    logDir,
  };
}

// #region gateway-cli-entry
function formatAccessLog(entry: GatewayRequestLog): string {
  const mode = entry.stream ? 'stream' : 'sync';
  const model = entry.upstreamModel || entry.clientModel || '-';
  const ttft = entry.ttftMs !== null ? `${entry.ttftMs}ms` : '-';
  const speed = entry.tokensPerSec !== null ? `${entry.tokensPerSec} tok/s` : '- tok/s';
  const promptTok = entry.promptTokens ?? '-';
  const completionTok = entry.completionTokens ?? '-';
  const cachedPart =
    entry.cachedTokens !== null && entry.cachedTokens > 0
      ? ` cached=${entry.cachedTokens}`
      : '';

  return (
    `[Gateway] ${entry.requestId} ${entry.statusCode} ${entry.outcome} (${mode})` +
    ` | model=${model} | TTFT=${ttft} | total=${entry.totalMs}ms | ${speed}` +
    ` | in=${promptTok} out=${completionTok}${cachedPart}`
  );
}

function main(): void {
  const config = parseCliConfig(process.argv.slice(2));
  if (!config) process.exit(0);

  const logStore = new AccessLogStore({
    logDir: config.logDir,
    onLog: (entry) => {
      console.log(formatAccessLog(entry));
    },
  });

  const server = createMinimalProxyServer(config, { logStore });

  server.on('error', (err) => {
    console.error(`[Gateway] 启动失败: ${err.message}`);
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const addr = server.address() as AddressInfo | null;
    const boundPort = addr?.port ?? config.port;
    console.log(`Gateway 01 最小透明代理已启动：http://${config.host}:${boundPort}`);
    console.log(`  Upstream: ${config.upstreamUrl}`);
    console.log(`  日志目录: ${config.logDir ?? '(disabled)'}`);
    console.log(
      '  观测端点: GET /health | GET /v1/models | GET /gateway/metrics | GET /gateway/logs',
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Gateway] 收到 ${signal}，正在关闭最小透明代理...`);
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
  console.error(`[Gateway] 参数错误: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
// #endregion gateway-cli-entry
