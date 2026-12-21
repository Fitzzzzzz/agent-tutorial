import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod/v4';
import { defineTool, ToolRegistry } from './registry.js';
import { checkSensitivePath, PolicyEngine, resolveSafePath } from './security.js';

const execAsync = promisify(exec);
const MAX_TOOL_OUTPUT_CHARS = 4000;
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 10_000;
const MAX_CMD_TIMEOUT_MS = 30_000;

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

// #region builtin-tools
async function resolveAllowedPath(workspaceRoot: string, targetPath: string) {
  const safe = await resolveSafePath(workspaceRoot, targetPath);
  const denied = checkSensitivePath(workspaceRoot, safe.relativePath);
  if (denied) {
    throw new Error(denied.reason);
  }
  return safe;
}

export function createDefaultRegistry(policy: PolicyEngine, workspaceRoot: string): ToolRegistry {
  const registry = new ToolRegistry(policy, { workspaceRoot });

  registry.register(
    defineTool({
      name: 'list_dir',
      description: '列出工作区内指定目录下的文件和子目录（默认为工作区根目录）。',
      defaultPermission: 'auto',
      parameters: z.object({
        dirPath: z.string().optional().describe('相对或绝对目录路径，必须在工作区内，默认 "."'),
      }),
      execute: async ({ dirPath = '.' }, ctx) => {
        const { absolutePath } = await resolveAllowedPath(ctx.workspaceRoot, dirPath);
        const entries = await fs.readdir(absolutePath, { withFileTypes: true });
        const lines = entries
          .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        return smartTruncate(lines.length > 0 ? lines.join('\n') : '(空目录)');
      },
    }),
  );

  registry.register(
    defineTool({
      name: 'read_file',
      description: '读取工作区内文本文件的内容（超长输出自动首尾截断）。',
      defaultPermission: 'auto',
      parameters: z.object({
        filePath: z.string().min(1).describe('要读取的文件路径，必须在工作区内'),
      }),
      execute: async ({ filePath }, ctx) => {
        const { absolutePath } = await resolveAllowedPath(ctx.workspaceRoot, filePath);
        const stat = await fs.stat(absolutePath);
        if (stat.isDirectory()) {
          throw new Error(`"${filePath}" 是一个目录，请改用 list_dir 查看目录内容`);
        }
        if (stat.size > MAX_READ_FILE_BYTES) {
          throw new Error(
            `文件 "${filePath}" 过大（${stat.size} bytes，超过单次读取上限 ${MAX_READ_FILE_BYTES} bytes）`,
          );
        }
        const content = await fs.readFile(absolutePath, 'utf-8');
        return smartTruncate(content);
      },
    }),
  );

  registry.register(
    defineTool({
      name: 'write_file',
      description: '在工作区内创建或覆写文本文件（自动创建缺失父目录；需经人工审批）。',
      defaultPermission: 'ask',
      parameters: z.object({
        filePath: z.string().min(1).describe('目标文件路径，必须在工作区内'),
        content: z.string().describe('要写入的完整文本内容'),
      }),
      execute: async ({ filePath, content }, ctx) => {
        const { absolutePath, relativePath } = await resolveAllowedPath(
          ctx.workspaceRoot,
          filePath,
        );
        await fs.mkdir(path.dirname(absolutePath), { recursive: true });
        await fs.writeFile(absolutePath, content, 'utf-8');
        return `已写入 ${relativePath}（${Buffer.byteLength(content, 'utf-8')} bytes）`;
      },
    }),
  );

  registry.register(
    defineTool({
      name: 'run_command',
      description: '在工作区根目录执行 Shell 命令并返回输出（受高危策略拦截、人工审批与超时保护）。',
      defaultPermission: 'ask',
      parameters: z.object({
        command: z.string().min(1).describe('要执行的 Shell 命令'),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(MAX_CMD_TIMEOUT_MS)
          .optional()
          .describe(`命令超时时间（毫秒），默认 ${DEFAULT_CMD_TIMEOUT_MS}，上限 ${MAX_CMD_TIMEOUT_MS}`),
      }),
      execute: async ({ command, timeoutMs = DEFAULT_CMD_TIMEOUT_MS }, ctx) => {
        const { LLM_API_KEY: _secret, ...safeEnv } = process.env;
        try {
          const { stdout, stderr } = await execAsync(command, {
            cwd: ctx.workspaceRoot,
            timeout: timeoutMs,
            maxBuffer: 1024 * 1024,
            env: safeEnv,
          });
          const combined = [stdout, stderr ? `[stderr]\n${stderr}` : '']
            .filter(Boolean)
            .join('\n')
            .trim();
          return smartTruncate(combined || '(命令执行成功，无输出)');
        } catch (err) {
          const e = err as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string;
            stdout?: string;
            stderr?: string;
          };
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
    }),
  );

  return registry;
}
// #endregion builtin-tools
