import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import type OpenAI from 'openai';

const execAsync = promisify(exec);
const MAX_OUTPUT_CHARS = 8000;

function truncate(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [输出已截断，共 ${text.length} 字符]`;
}

// #region tool-schemas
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
      description: '读取本地文本文件的内容。',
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
// #endregion tool-schemas

// #region tool-executor
export async function executeTool(name: string, rawArgs: string): Promise<string> {
  // 1. 解析模型生成的 JSON 参数（失败时不崩溃，而是把错误回喂给模型修正）
  let args: Record<string, unknown>;
  try {
    args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    return `Error: 工具参数不是合法 JSON（${err instanceof Error ? err.message : String(err)}），原始参数：${rawArgs}`;
  }

  // 2. 分发到具体工具实现（同样捕获异常并返回给模型，形成自愈闭环）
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
        return truncate(content);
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
        return truncate(combined || '(命令执行成功，无输出)');
      }

      default:
        return `Error: 未知工具 "${name}"`;
    }
  } catch (err) {
    return `Error: 执行工具 ${name} 失败: ${err instanceof Error ? err.message : String(err)}`;
  }
}
// #endregion tool-executor
