import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';

export interface McpServerInfo {
  name: string;
  version: string;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  text: string;
  isError: boolean;
}

export interface McpStdioClientOptions {
  name: string;
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export function resolveDemoMcpServerCommand(serverScriptPath: string): {
  command: string;
  args: string[];
} {
  const localTsx = path.resolve(
    process.cwd(),
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  );
  if (existsSync(localTsx)) {
    return { command: localTsx, args: [serverScriptPath] };
  }
  return { command: 'npx', args: ['tsx', serverScriptPath] };
}

// #region mcp-client
/**
 * 零依赖标准 MCP stdio 客户端（JSON-RPC 2.0 over stdin/stdout）：
 * 完整实现 initialize -> notifications/initialized -> tools/list -> tools/call 生命周期，
 * 可直连任意标准 stdio MCP Server。
 */
export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stderrLines: string[] = [];
  private serverInfo: McpServerInfo | null = null;
  private readonly timeoutMs: number;

  constructor(private readonly options: McpStdioClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  get name(): string {
    return this.options.name;
  }

  get info(): McpServerInfo | null {
    return this.serverInfo;
  }

  async connect(): Promise<McpServerInfo> {
    if (this.child) {
      throw new Error(`MCP 客户端 "${this.options.name}" 已连接`);
    }

    this.stderrLines.length = 0;
    this.serverInfo = null;

    // 延续 Stage 04 密钥隔离原则：不向外部 MCP 子进程暴露 LLM_API_KEY 及常见敏感密钥环境变量
    const safeEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key === 'LLM_API_KEY' || /(?:API_KEY|SECRET|TOKEN|PASSWORD)$/i.test(key)) {
        continue;
      }
      safeEnv[key] = value;
    }

    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? process.cwd(),
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    // 防止子进程提前退出导致 stdin EPIPE 触发未捕获流错误
    child.stdin.on('error', () => {});

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8').trim();
      if (text) {
        this.stderrLines.push(text);
        if (this.stderrLines.length > 20) this.stderrLines.shift();
      }
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', (line) => this.handleLine(line));

    child.on('error', (err) => {
      this.rejectAllPending(new Error(`MCP 子进程启动失败 (${this.options.name}): ${err.message}`));
      this.cleanupHandles();
    });

    child.on('exit', (code, signal) => {
      const stderrHint =
        this.stderrLines.length > 0 ? ` | stderr: ${this.stderrLines.slice(-2).join(' ; ')}` : '';
      this.rejectAllPending(
        new Error(
          `MCP 子进程已退出 (${this.options.name}, code=${code}, signal=${signal})${stderrHint}`,
        ),
      );
      this.cleanupHandles();
    });

    try {
      // Step 1: 发送标准 initialize 握手请求
      const initRes = (await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'mini-agent-stage05', version: '0.1.0' },
      })) as { serverInfo?: McpServerInfo };

      this.serverInfo = initRes?.serverInfo ?? { name: this.options.name, version: 'unknown' };

      // Step 2: 发送 notifications/initialized 通知（无 id）
      this.notify('notifications/initialized', {});
      return this.serverInfo;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async listTools(): Promise<McpToolDefinition[]> {
    const res = (await this.request('tools/list', {})) as { tools?: McpToolDefinition[] };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const res = (await this.request('tools/call', { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const parts = Array.isArray(res?.content)
      ? res.content
          .map((item) =>
            item && item.type === 'text' && typeof item.text === 'string'
              ? item.text
              : JSON.stringify(item),
          )
          .filter(Boolean)
      : [];
    return {
      text: parts.join('\n') || '(MCP 工具执行成功，无文本输出)',
      isError: Boolean(res?.isError),
    };
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;

    this.rejectAllPending(new Error(`MCP 客户端 "${this.options.name}" 已主动关闭`));
    this.cleanupHandles();

    await new Promise<void>((resolve) => {
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        child.killed
      ) {
        resolve();
        return;
      }

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(fallbackTimer);
        resolve();
      };

      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }, 300);
      killTimer.unref();

      const fallbackTimer = setTimeout(finish, 800);
      fallbackTimer.unref();

      child.once('exit', finish);
      child.stdin.end();
      child.kill('SIGTERM');
    });
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error(`MCP 客户端 "${this.options.name}" 未连接或已关闭`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时 (${method}, >${this.timeoutMs}ms)`));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error(`写入 MCP stdin 失败（连接已关闭）: ${err.message}`));
        }
      });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.child.stdin.write(`${payload}\n`);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // 忽略非 JSON 噪声行
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as {
      id?: unknown;
      method?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };

    // 忽略服务端主动发起的请求或通知（含 method 字段），避免误匹配客户端请求 id
    if (typeof msg.method === 'string') return;
    if (typeof msg.id !== 'number') return;
    if (!('result' in msg) && !('error' in msg)) return;

    const entry = this.pending.get(msg.id);
    if (!entry) return;

    clearTimeout(entry.timer);
    this.pending.delete(msg.id);

    if (msg.error) {
      entry.reject(
        new Error(`MCP RPC Error (${msg.error.code ?? -1}): ${msg.error.message ?? 'unknown'}`),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private cleanupHandles(): void {
    this.rl?.close();
    this.rl = null;
    this.child = null;
    this.serverInfo = null;
  }
}
// #endregion mcp-client
