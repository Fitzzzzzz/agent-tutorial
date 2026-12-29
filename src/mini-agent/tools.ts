import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type OpenAI from 'openai';
import type { PermissionAction } from './events.js';
import { checkSensitivePath, resolveSafePath } from './security.js';

const execAsync = promisify(exec);
const MAX_TOOL_OUTPUT_CHARS = 4000;
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 10_000;
const MAX_CMD_TIMEOUT_MS = 30_000;

export interface ToolContext {
  workspaceRoot: string;
  signal?: AbortSignal;
}

export interface ToolDefinition {
  name: string;
  description: string;
  defaultPermission: PermissionAction;
  parameters: Record<string, unknown>;
  /** 返回 null 表示参数合法；返回字符串表示可读字段级校验错误信息 */
  validate?: (args: Record<string, unknown>) => string | null;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

export function smartTruncate(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  const omitted = text.length - headChars - tailChars;
  return [
    text.slice(0, headChars),
    `\n... [中间省略 ${omitted} 字符，原始总长 ${text.length} 字符] ...\n`,
    text.slice(text.length - tailChars),
  ].join('');
}

async function resolveAllowedPath(workspaceRoot: string, targetPath: string) {
  const safe = await resolveSafePath(workspaceRoot, targetPath);
  const denied = checkSensitivePath(workspaceRoot, safe.relativePath);
  if (denied) throw new Error(denied.reason);
  return safe;
}

function buildSafeChildEnv(): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (key === 'LLM_API_KEY' || /(?:API_KEY|SECRET|TOKEN|PASSWORD)$/i.test(key)) continue;
    safeEnv[key] = val;
  }
  return safeEnv;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`重复注册工具: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  toOpenAITools(): OpenAI.Chat.Completions.ChatCompletionTool[] {
    return this.list().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
}

export function createBuiltinToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  registry.register({
    name: 'list_dir',
    description: '列出工作区内指定目录下的文件和子目录（默认 "."）。',
    defaultPermission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        dirPath: { type: 'string', description: '相对或绝对目录路径，必须在工作区内，默认 "."' },
      },
      required: [],
    },
    validate: (args) => {
      if (args.dirPath !== undefined && typeof args.dirPath !== 'string') {
        return 'dirPath 必须为字符串';
      }
      return null;
    },
    execute: async (args, ctx) => {
      const dirPath = typeof args.dirPath === 'string' && args.dirPath.trim() ? args.dirPath : '.';
      const { absolutePath } = await resolveAllowedPath(ctx.workspaceRoot, dirPath);
      const entries = await fs.readdir(absolutePath, { withFileTypes: true });
      const lines = entries
        .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return smartTruncate(lines.length > 0 ? lines.join('\n') : '(空目录)');
    },
  });

  registry.register({
    name: 'read_file',
    description: '读取工作区内文本文件的内容（超长输出自动首尾截断）。',
    defaultPermission: 'auto',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '要读取的文件路径，必须在工作区内' },
      },
      required: ['filePath'],
    },
    validate: (args) => {
      if (typeof args.filePath !== 'string' || !args.filePath.trim()) {
        return 'filePath 必须为非空字符串';
      }
      return null;
    },
    execute: async (args, ctx) => {
      const { absolutePath } = await resolveAllowedPath(ctx.workspaceRoot, String(args.filePath));
      const stat = await fs.stat(absolutePath);
      if (stat.isDirectory()) {
        throw new Error(`目标 "${String(args.filePath)}" 是目录，请改用 list_dir`);
      }
      if (stat.size > MAX_READ_FILE_BYTES) {
        throw new Error(`文件过大（${stat.size} bytes），超过 2MB 读取上限`);
      }
      const content = await fs.readFile(absolutePath, { encoding: 'utf-8', signal: ctx.signal });
      return smartTruncate(content);
    },
  });

  registry.register({
    name: 'write_file',
    description: '在工作区内创建或覆写文本文件（自动创建缺失父目录；需经人工审批）。',
    defaultPermission: 'ask',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '目标文件路径，必须在工作区内' },
        content: { type: 'string', description: '要写入的完整文本内容' },
      },
      required: ['filePath', 'content'],
    },
    validate: (args) => {
      if (typeof args.filePath !== 'string' || !args.filePath.trim()) {
        return 'filePath 必须为非空字符串';
      }
      if (typeof args.content !== 'string') {
        return 'content 必须为字符串';
      }
      return null;
    },
    execute: async (args, ctx) => {
      const filePath = String(args.filePath);
      const content = String(args.content);
      const { absolutePath, relativePath } = await resolveAllowedPath(ctx.workspaceRoot, filePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, { encoding: 'utf-8', signal: ctx.signal });
      return `已写入 ${relativePath}（${Buffer.byteLength(content, 'utf-8')} bytes）`;
    },
  });

  registry.register({
    name: 'run_command',
    description: '在工作区根目录执行 Shell 命令并返回输出（受高危策略拦截、人工审批与超时保护）。',
    defaultPermission: 'ask',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令' },
        timeoutMs: {
          type: 'number',
          description: `命令超时毫秒数，默认 ${DEFAULT_CMD_TIMEOUT_MS}，上限 ${MAX_CMD_TIMEOUT_MS}`,
        },
      },
      required: ['command'],
    },
    validate: (args) => {
      if (typeof args.command !== 'string' || !args.command.trim()) {
        return 'command 必须为非空字符串';
      }
      if (args.timeoutMs !== undefined) {
        if (
          typeof args.timeoutMs !== 'number' ||
          !Number.isInteger(args.timeoutMs) ||
          args.timeoutMs < 1000 ||
          args.timeoutMs > MAX_CMD_TIMEOUT_MS
        ) {
          return `timeoutMs 必须为 1000..${MAX_CMD_TIMEOUT_MS} 之间的整数`;
        }
      }
      return null;
    },
    execute: async (args, ctx) => {
      const command = String(args.command);
      const timeoutMs =
        typeof args.timeoutMs === 'number' ? args.timeoutMs : DEFAULT_CMD_TIMEOUT_MS;
      try {
        const { stdout, stderr } = await execAsync(command, {
          cwd: ctx.workspaceRoot,
          env: buildSafeChildEnv(),
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          signal: ctx.signal,
        });
        const combined = [stdout, stderr ? `[stderr]\n${stderr}` : '']
          .filter(Boolean)
          .join('\n')
          .trim();
        return smartTruncate(combined || '(命令执行成功，无输出)');
      } catch (err) {
        const e = err as Error & {
          code?: string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
        };
        if (e.name === 'AbortError' || ctx.signal?.aborted) {
          throw new Error('命令已被取消');
        }
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          throw new Error('命令输出超过 1MB 上限已终止');
        }
        if (e.killed && e.signal === 'SIGTERM') {
          throw new Error(`命令执行超时（超过 ${timeoutMs}ms 已强制终止）`);
        }
        const headline = e.message.split('\n')[0] || '命令执行失败';
        const detail = [e.stdout, e.stderr].filter(Boolean).join('\n').trim();
        throw new Error(detail ? `${headline}\n${smartTruncate(detail, 1200)}` : headline);
      }
    },
  });

  return registry;
}
