import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface ToolContext {
  workspaceRoot: string;
  signal?: AbortSignal;
}

export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

const MAX_TOOL_OUTPUT_CHARS = 4000;
const MAX_READ_FILE_BYTES = 1024 * 1024;
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_GREP_FILES_SCANNED = 300;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '.cache', '.sessions', '.memory']);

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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('工具执行已取消（AbortSignal）');
    err.name = 'AbortError';
    throw err;
  }
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function assertNotSensitive(relativePath: string): void {
  const segments = relativePath.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') {
      throw new Error(`敏感路径拦截：禁止访问 .git 内部目录 ("${relativePath}")`);
    }
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) {
      throw new Error(`敏感路径拦截：禁止读取密钥文件 "${seg}"（仅允许 .env.example）`);
    }
  }
}

export async function resolveSafeReadPath(
  workspaceRoot: string,
  targetPath: string,
): Promise<{ absolutePath: string; relativePath: string }> {
  const realRoot = await fs.realpath(workspaceRoot);
  const lexicalTarget = path.resolve(realRoot, targetPath);

  if (!isWithinRoot(realRoot, lexicalTarget)) {
    throw new Error(`路径越界：拒绝访问工作区外的路径 "${targetPath}"`);
  }
  assertNotSensitive(path.relative(realRoot, lexicalTarget));

  const realTarget = await fs.realpath(lexicalTarget);
  if (!isWithinRoot(realRoot, realTarget)) {
    throw new Error(`符号链接越界：目标 "${targetPath}" 解析后指向工作区外`);
  }

  const relativePath = path.relative(realRoot, realTarget) || '.';
  assertNotSensitive(relativePath);
  return { absolutePath: realTarget, relativePath };
}

function compileSearchRegex(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
}

// #region readonly-tools
/**
 * 受限只读探索工具集（list_dir / read_file / grep_files）：
 * 所有工具均受 Workspace 路径沙箱与敏感路径约束，且响应 AbortSignal 取消信号，
 * 适合安全授予只读研究/审查类子 Agent。
 */
export function createReadOnlyTools(): Map<string, AgentTool> {
  const tools = new Map<string, AgentTool>();

  tools.set('list_dir', {
    name: 'list_dir',
    description: '列出工作区内指定目录的文件与子目录（默认 "."）。',
    parameters: {
      type: 'object',
      properties: {
        dirPath: { type: 'string', description: '相对目录路径，默认 "."' },
      },
      required: [],
    },
    execute: async (args, ctx) => {
      throwIfAborted(ctx.signal);
      const dirPath = typeof args.dirPath === 'string' && args.dirPath.trim() ? args.dirPath : '.';
      const { absolutePath } = await resolveSafeReadPath(ctx.workspaceRoot, dirPath);
      const entries = await fs.readdir(absolutePath, { withFileTypes: true });
      const lines = entries
        .filter((e) => !IGNORED_DIRS.has(e.name))
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return smartTruncate(lines.length > 0 ? lines.join('\n') : '(空目录)');
    },
  });

  tools.set('read_file', {
    name: 'read_file',
    description: '只读读取工作区内文本文件，支持可选 1-indexed 起止行号切片以节省上下文。',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '工作区内的相对文件路径' },
        startLine: { type: 'number', description: '起始行号（1-indexed，可选）' },
        endLine: { type: 'number', description: '结束行号（1-indexed，含该行，可选）' },
      },
      required: ['filePath'],
    },
    execute: async (args, ctx) => {
      throwIfAborted(ctx.signal);
      if (typeof args.filePath !== 'string' || !args.filePath.trim()) {
        return 'Error: 参数 filePath 必须为非空字符串';
      }
      const { absolutePath } = await resolveSafeReadPath(ctx.workspaceRoot, args.filePath);
      const stat = await fs.stat(absolutePath);
      if (stat.isDirectory()) return `Error: "${args.filePath}" 是目录，请改用 list_dir`;
      if (stat.size > MAX_READ_FILE_BYTES) {
        return `Error: 文件超过 1MB 读取上限（实际 ${stat.size} bytes）`;
      }

      const content = await fs.readFile(absolutePath, { encoding: 'utf-8', signal: ctx.signal });
      if (args.startLine === undefined && args.endLine === undefined) {
        return smartTruncate(content);
      }

      const lines = content.split(/\r?\n/);
      const start = args.startLine === undefined ? 1 : args.startLine;
      const end = args.endLine === undefined ? lines.length : args.endLine;
      if (
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end < start
      ) {
        return 'Error: startLine / endLine 必须为正整数且满足 startLine <= endLine';
      }
      if (start > lines.length) {
        return `Error: startLine (${start}) 超出文件总行数 (${lines.length})`;
      }

      const clampedEnd = Math.min(end, lines.length);
      const sliced = lines
        .slice(start - 1, clampedEnd)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');
      return smartTruncate(sliced);
    },
  });

  tools.set('grep_files', {
    name: 'grep_files',
    description: '在工作区指定目录内递归检索包含关键词或正则的代码行，返回 "文件:行号: 内容"。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '要搜索的关键词或正则表达式（不区分大小写）' },
        dirPath: { type: 'string', description: '起始搜索目录，默认 "."' },
        maxMatches: { type: 'number', description: '最多返回匹配条数，默认 30，上限 60' },
      },
      required: ['pattern'],
    },
    execute: async (args, ctx) => {
      throwIfAborted(ctx.signal);
      if (typeof args.pattern !== 'string' || !args.pattern.trim()) {
        return 'Error: 参数 pattern 必须为非空字符串';
      }
      const dirPath = typeof args.dirPath === 'string' && args.dirPath.trim() ? args.dirPath : '.';
      const rawMax =
        typeof args.maxMatches === 'number' && Number.isFinite(args.maxMatches)
          ? Math.floor(args.maxMatches)
          : 30;
      const maxMatches = Math.max(1, Math.min(rawMax, 60));

      const realRoot = await fs.realpath(ctx.workspaceRoot);
      const { absolutePath: startDir } = await resolveSafeReadPath(ctx.workspaceRoot, dirPath);
      const startStat = await fs.stat(startDir);
      if (!startStat.isDirectory()) {
        return `Error: "${dirPath}" 不是目录，grep_files 仅支持在目录内检索`;
      }

      const regex = compileSearchRegex(args.pattern);
      const matches: string[] = [];
      let filesScanned = 0;

      const walk = async (dir: string): Promise<void> => {
        if (matches.length >= maxMatches || filesScanned >= MAX_GREP_FILES_SCANNED) return;
        throwIfAborted(ctx.signal);

        const entries = await fs.readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));

        for (const entry of entries) {
          if (matches.length >= maxMatches || filesScanned >= MAX_GREP_FILES_SCANNED) return;
          throwIfAborted(ctx.signal);

          const lower = entry.name.toLowerCase();
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) continue;
          if (entry.isSymbolicLink()) continue;

          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(fullPath);
            continue;
          }
          if (!entry.isFile()) continue;

          const stat = await fs.stat(fullPath).catch(() => null);
          if (!stat || stat.size > MAX_GREP_FILE_BYTES) continue;

          filesScanned++;
          const buf = await fs.readFile(fullPath, { signal: ctx.signal }).catch((err) => {
            if ((err as Error).name === 'AbortError') throw err;
            return null;
          });
          if (!buf || buf.includes(0)) continue; // 跳过包含空字节的二进制文件

          const relPath = path.relative(realRoot, fullPath);
          const lines = buf.toString('utf-8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              matches.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
              if (matches.length >= maxMatches) break;
            }
          }
        }
      };

      await walk(startDir);
      if (matches.length === 0) return `未在 "${dirPath}" 中找到匹配 "${args.pattern}" 的内容。`;
      return smartTruncate(matches.join('\n'));
    },
  });

  return tools;
}
// #endregion readonly-tools
