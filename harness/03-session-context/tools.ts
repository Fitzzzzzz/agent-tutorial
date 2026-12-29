import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type OpenAI from 'openai';

const execAsync = promisify(exec);
const MAX_TOOL_OUTPUT_CHARS = 4000;

// #region head-tail-truncate
/**
 * 首尾保留截断（Head + Tail Truncation）：
 * 相比只保留开头，首尾保留能同时留下文件的头部定义/命令提示，以及末尾最关键的报错栈或总结。
 */
export function smartTruncate(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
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
// #endregion head-tail-truncate

export const toolDefinitions: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出指定目录下的文件和子目录名称（默认为当前工作目录）。',
      parameters: {
        type: 'object',
        properties: {
          dirPath: {
            type: 'string',
            description: '相对或绝对目录路径，例如 "." 或 "docs"',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取本地文本文件的内容（超长内容会自动做首尾截断保护上下文预算）。',
      parameters: {
        type: 'object',
        properties: {
          filePath: {
            type: 'string',
            description: '要读取的文件路径，例如 "package.json"',
          },
        },
        required: ['filePath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在当前工作目录执行一条 Shell 命令并返回输出（适合查看 git 状态、运行测试等）。',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: '要执行的 Shell 命令，例如 "git log -n 3 --oneline"',
          },
        },
        required: ['command'],
      },
    },
  },
];

export async function executeTool(name: string, rawArgs: string): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    return `Error: 工具参数不是合法 JSON（${err instanceof Error ? err.message : String(err)}），原始参数：${rawArgs}`;
  }

  try {
    switch (name) {
      case 'list_dir': {
        const target = path.resolve(process.cwd(), String(args.dirPath || '.'));
        const entries = await fs.readdir(target, { withFileTypes: true });
        const lines = entries
          .filter((e) => e.name !== 'node_modules' && e.name !== '.git')
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return lines.length > 0 ? lines.join('\n') : '(空目录)';
      }

      case 'read_file': {
        if (!args.filePath || typeof args.filePath !== 'string') {
          return 'Error: 缺少必填参数 filePath';
        }
        const target = path.resolve(process.cwd(), args.filePath);
        const content = await fs.readFile(target, 'utf-8');
        return smartTruncate(content);
      }

      case 'run_command': {
        if (!args.command || typeof args.command !== 'string') {
          return 'Error: 缺少必填参数 command';
        }
        const { stdout, stderr } = await execAsync(args.command, {
          cwd: process.cwd(),
          timeout: 10_000,
          maxBuffer: 1024 * 1024,
        });
        const combined = [stdout, stderr ? `[stderr]\n${stderr}` : '']
          .filter(Boolean)
          .join('\n')
          .trim();
        return smartTruncate(combined || '(命令执行成功，无输出)');
      }

      default:
        return `Error: 未知工具 "${name}"`;
    }
  } catch (err) {
    return `Error: 执行工具 ${name} 失败: ${err instanceof Error ? err.message : String(err)}`;
  }
}
