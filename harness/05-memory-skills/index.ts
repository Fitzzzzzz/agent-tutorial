import 'dotenv/config';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import {
  FileMemoryStore,
  MEMORY_CATEGORIES,
  type MemoryCategory,
} from './memory.js';
import {
  McpStdioClient,
  resolveDemoMcpServerCommand,
  type McpToolDefinition,
} from './mcp.js';
import { SkillRegistry } from './skills.js';

type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MEMORY_DIR = path.resolve(process.cwd(), '.memory');
const DEFAULT_SKILLS_DIR = path.join(__dirname, 'demo-skills');
const DEMO_MCP_SERVER_SCRIPT = path.join(__dirname, 'demo-mcp-server.ts');

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';
const MAX_STEPS = 10;

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });

interface CliOptions {
  memoryDir: string;
  skillsDir: string;
  noMcp: boolean;
  mcpCmd?: string;
}

function parseCliArgs(argv: string[]): CliOptions {
  let memoryDir = DEFAULT_MEMORY_DIR;
  let skillsDir = DEFAULT_SKILLS_DIR;
  let noMcp = false;
  let mcpCmd: string | undefined;

  const readValue = (flag: string, idx: number): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).trim();
      if (!value) throw new Error(`参数 ${flag}= 缺少值`);
      return { value, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (!next || !next.trim() || next.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return { value: next.trim(), nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-mcp') {
      noMcp = true;
    } else if (arg === '--memory-dir' || arg.startsWith('--memory-dir=')) {
      const res = readValue('--memory-dir', i);
      memoryDir = path.resolve(res.value);
      i = res.nextIdx;
    } else if (arg === '--skills-dir' || arg.startsWith('--skills-dir=')) {
      const res = readValue('--skills-dir', i);
      skillsDir = path.resolve(res.value);
      i = res.nextIdx;
    } else if (arg === '--mcp-cmd' || arg.startsWith('--mcp-cmd=')) {
      const res = readValue('--mcp-cmd', i);
      mcpCmd = res.value;
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return { memoryDir, skillsDir, noMcp, mcpCmd };
}

interface UnifiedTool {
  name: string;
  source: 'memory' | 'skill' | 'mcp';
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
}

function sanitizeJsonSchema(schema?: Record<string, unknown>): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const { $schema: _ignored, ...rest } = schema;
  return {
    ...rest,
    type: typeof rest.type === 'string' ? rest.type : 'object',
    properties:
      rest.properties && typeof rest.properties === 'object' && !Array.isArray(rest.properties)
        ? rest.properties
        : {},
  };
}

function isValidCategory(val: unknown): val is MemoryCategory {
  return typeof val === 'string' && (MEMORY_CATEGORIES as readonly string[]).includes(val);
}

// #region dynamic-tools
/**
 * 统一动态工具扩展面：
 * 将长期记忆工具、渐进式技能加载工具与启动期从 MCP Server 动态发现的外部工具
 * 注册到同一张路由表，对 LLM 与 Agent Loop 完全透明。
 */
function buildUnifiedTools(
  memoryStore: FileMemoryStore,
  skillRegistry: SkillRegistry,
  mcpClient: McpStdioClient | null,
  mcpTools: McpToolDefinition[],
): Map<string, UnifiedTool> {
  const tools = new Map<string, UnifiedTool>();

  // 1) 长期记忆工具
  tools.set('memory_save', {
    name: 'memory_save',
    source: 'memory',
    description:
      '保存或更新一条跨会话长期记忆（适用于用户偏好、项目规范、架构决策等需要下次会话记住的事实；同 title 会原地更新）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简洁明确的记忆标题（用作幂等更新键）' },
        content: { type: 'string', description: '需要长期记住的具体内容' },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: '记忆分类：preference / project / decision / fact',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '便于检索的关键词标签（可选）',
        },
      },
      required: ['title', 'content', 'category'],
    },
    execute: async (args) => {
      if (typeof args.title !== 'string' || !args.title.trim()) {
        return 'Error: 参数 title 必须为非空字符串';
      }
      if (typeof args.content !== 'string' || !args.content.trim()) {
        return 'Error: 参数 content 必须为非空字符串';
      }
      if (!isValidCategory(args.category)) {
        return `Error: 参数 category 必须是 ${MEMORY_CATEGORIES.join(' / ')} 之一`;
      }
      const tags = Array.isArray(args.tags)
        ? args.tags.filter((t): t is string => typeof t === 'string')
        : [];
      const { entry, updated } = await memoryStore.save({
        title: args.title,
        content: args.content,
        category: args.category,
        tags,
      });
      console.log(
        `  [Memory] ${updated ? '已更新' : '已保存'} ${entry.id} (${entry.category}) "${entry.title}"`,
      );
      return `${updated ? '已更新' : '已保存'}长期记忆 ${entry.id}：${entry.title}`;
    },
  });

  tools.set('memory_search', {
    name: 'memory_search',
    source: 'memory',
    description: '按关键词或分类检索跨会话长期记忆的完整正文内容。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词（中英文皆可；仅按分类列出可传空字符串）' },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: '按分类过滤（可选）',
        },
        limit: { type: 'number', description: '返回条数上限（默认 5）' },
      },
      required: ['query'],
    },
    execute: async (args) => {
      const query = typeof args.query === 'string' ? args.query : '';
      if (args.category !== undefined && !isValidCategory(args.category)) {
        return `Error: 参数 category 必须是 ${MEMORY_CATEGORIES.join(' / ')} 之一`;
      }
      const category = isValidCategory(args.category) ? args.category : undefined;
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 5;
      const hits = await memoryStore.search(query, { category, limit });
      console.log(`  [Memory] 检索 "${query || '*'}" 命中 ${hits.length} 条`);
      if (hits.length === 0) return '未检索到匹配的长期记忆。';
      return hits
        .map(
          ({ entry }) =>
            `[${entry.id}] (${entry.category}) ${entry.title}\n标签: ${entry.tags.join(', ') || '(无)'}\n内容: ${entry.content}`,
        )
        .join('\n\n');
    },
  });

  tools.set('memory_delete', {
    name: 'memory_delete',
    source: 'memory',
    description: '按记忆 ID 删除已过时或错误的长期记忆。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '要删除的记忆 ID，例如 "mem-001"' },
      },
      required: ['id'],
    },
    execute: async (args) => {
      if (typeof args.id !== 'string' || !args.id.trim()) {
        return 'Error: 参数 id 必须为非空字符串';
      }
      const deleted = await memoryStore.delete(args.id);
      console.log(`  [Memory] 删除 ${args.id}：${deleted ? '成功' : '未找到'}`);
      return deleted ? `已删除长期记忆 ${args.id}` : `未找到记忆 ID "${args.id}"`;
    },
  });

  // 2) 渐进式能力加载工具（Skills L2）
  tools.set('load_skill', {
    name: 'load_skill',
    source: 'skill',
    description: '按名称加载指定技能的完整操作手册（SKILL.md 正文）。仅在任务匹配技能目录时调用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '技能目录中的精确技能名称' },
        force: { type: 'boolean', description: '是否强制重新加载已加载过的技能（可选）' },
      },
      required: ['name'],
    },
    execute: async (args) => {
      if (typeof args.name !== 'string' || !args.name.trim()) {
        return 'Error: 参数 name 必须为非空字符串';
      }
      const res = await skillRegistry.loadSkill(args.name, args.force === true);
      if (res.loaded) {
        console.log(
          `  [Skill] ${res.alreadyLoaded ? '复用已加载技能' : `按需加载技能 "${res.name}"（${res.chars} 字符）`}`,
        );
      }
      return res.content;
    },
  });

  // 3) 动态桥接 MCP 远端工具（命名空间 mcp_<server>__<tool>，并清洗为 OpenAI 兼容函数名）
  if (mcpClient) {
    for (const remote of mcpTools) {
      const safeRemote = remote.name.replace(/[^a-zA-Z0-9_-]/g, '_');
      const namespaced = `mcp_${mcpClient.name}__${safeRemote}`.slice(0, 64);
      tools.set(namespaced, {
        name: namespaced,
        source: 'mcp',
        description: `[MCP:${mcpClient.name}] ${remote.description || remote.name}`,
        parameters: sanitizeJsonSchema(remote.inputSchema),
        execute: async (args) => {
          console.log(`  [MCP] 跨进程调用 ${mcpClient.name}.${remote.name}`);
          const res = await mcpClient.callTool(remote.name, args);
          return res.isError ? `Error (MCP): ${res.text}` : res.text;
        },
      });
    }
  }

  return tools;
}
// #endregion dynamic-tools

function toOpenAITools(
  tools: Map<string, UnifiedTool>,
): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return Array.from(tools.values()).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

// #region system-context
/**
 * 组装启动期静态 System Prompt：
 * 仅注入紧凑的「长期记忆索引」与「技能 L1 元数据目录」，
 * 不把长篇记忆正文与完整技能说明书提前塞进上下文，兼顾 Token 预算与 Prompt Cache 稳定。
 */
async function buildSystemPrompt(
  memoryStore: FileMemoryStore,
  skillRegistry: SkillRegistry,
  mcpTools: McpToolDefinition[],
): Promise<string> {
  const memoryIndex = await memoryStore.buildIndexPrompt();
  const skillCatalog = skillRegistry.buildCatalogPrompt();
  const mcpHint =
    mcpTools.length > 0
      ? `## 外部 MCP 工具\n已动态挂载 ${mcpTools.length} 个外部 MCP 工具（前缀 mcp_），涉及专业术语查询或精确成本计算时请直接调用对应工具，不要凭记忆估算。`
      : '## 外部 MCP 工具\n（本次未启用 MCP Server。）';

  return [
    '你是一个具备跨会话长期记忆、渐进式技能加载与 MCP 外部工具扩展能力的工程 Agent（Stage 05）。',
    '请主动善用工具获取准确信息；当用户明确要求记住偏好/规范/决策时，调用 memory_save 落盘。',
    '回答保持清晰简洁。',
    '',
    memoryIndex,
    '',
    skillCatalog,
    '',
    mcpHint,
  ].join('\n');
}
// #endregion system-context

async function callLLMWithStream(
  messages: Message[],
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
): Promise<{ content: string; toolCalls: ToolCall[] }> {
  const stream = await client.chat.completions.create({
    model,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    stream: true,
  });

  let content = '';
  let printedPrefix = false;
  const toolCallMap = new Map<
    number,
    { id: string; type: 'function'; function: { name: string; arguments: string } }
  >();

  for await (const chunk of stream) {
    const delta = chunk.choices[0]?.delta;
    if (!delta) continue;

    if (delta.content) {
      if (!printedPrefix) {
        process.stdout.write('Agent > ');
        printedPrefix = true;
      }
      process.stdout.write(delta.content);
      content += delta.content;
    }

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        let entry = toolCallMap.get(tc.index);
        if (!entry) {
          entry = {
            id: tc.id ?? '',
            type: 'function',
            function: { name: '', arguments: '' },
          };
          toolCallMap.set(tc.index, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) entry.function.name += tc.function.name;
        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
      }
    }
  }

  if (printedPrefix) process.stdout.write('\n');

  const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);

  return { content, toolCalls };
}

// #region agent-turn
async function executeUnifiedTool(
  tools: Map<string, UnifiedTool>,
  name: string,
  rawArgs: string,
): Promise<string> {
  const tool = tools.get(name);
  if (!tool) return `Error: 未知工具 "${name}"`;

  let parsedArgs: Record<string, unknown>;
  try {
    const raw = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return 'Error: 工具参数必须为 JSON 对象';
    }
    parsedArgs = raw as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: 工具参数不是合法 JSON（${msg}）`;
  }

  try {
    return await tool.execute(parsedArgs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: 执行工具 ${name} 失败: ${msg}`;
  }
}

async function runAgentTurn(
  messages: Message[],
  tools: Map<string, UnifiedTool>,
): Promise<void> {
  const openAITools = toOpenAITools(tools);

  for (let step = 1; step <= MAX_STEPS; step++) {
    const { content, toolCalls } = await callLLMWithStream(messages, openAITools);

    if (toolCalls.length === 0) {
      messages.push({ role: 'assistant', content });
      return;
    }

    messages.push({
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const { name, arguments: rawArgs } = tc.function;
      const compactArgs = rawArgs.replace(/\s+/g, ' ');
      const argsPreview =
        compactArgs.length > 200 ? `${compactArgs.slice(0, 200)}...` : compactArgs;
      console.log(`  [Step ${step} Tool] ${name}(${argsPreview})`);

      const result = await executeUnifiedTool(tools, name, rawArgs);
      const normalized = result.replace(/\s+/g, ' ');
      const preview = normalized.slice(0, 140);
      console.log(`  [Step ${step} Result] ${preview}${normalized.length > 140 ? '...' : ''}`);

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: result,
      });
    }
  }

  console.log(`\n[熔断] 已达到单轮最大步数上限 (${MAX_STEPS})，停止继续循环。\n`);
}
// #endregion agent-turn

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  const memoryStore = new FileMemoryStore(opts.memoryDir);
  const existingMemories = await memoryStore.list();

  const skillRegistry = new SkillRegistry(opts.skillsDir);
  const skillCount = await skillRegistry.discover();

  let mcpClient: McpStdioClient | null = null;
  let mcpTools: McpToolDefinition[] = [];
  let rl: readline.Interface | null = null;

  let shuttingDown = false;
  const handleSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    rl?.close();
    void mcpClient?.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    if (!opts.noMcp) {
      const cmdSpec = opts.mcpCmd
        ? (() => {
            const parts = opts.mcpCmd.trim().split(/\s+/);
            return { command: parts[0], args: parts.slice(1) };
          })()
        : resolveDemoMcpServerCommand(DEMO_MCP_SERVER_SCRIPT);

      mcpClient = new McpStdioClient({
        name: 'demo',
        command: cmdSpec.command,
        args: cmdSpec.args,
      });
      const info = await mcpClient.connect();
      mcpTools = await mcpClient.listTools();
      console.log(
        `[MCP] 已连接 ${info.name}@${info.version}，动态挂载 ${mcpTools.length} 个工具：${mcpTools.map((t) => t.name).join(', ')}`,
      );
    }

    const tools = buildUnifiedTools(memoryStore, skillRegistry, mcpClient, mcpTools);
    const systemPrompt = await buildSystemPrompt(memoryStore, skillRegistry, mcpTools);
    const messages: Message[] = [{ role: 'system', content: systemPrompt }];

    rl = readline.createInterface({ input, output });
    let closed = false;
    rl.on('close', () => {
      closed = true;
    });

    console.log(`Stage 05 Agent 已启动（model: ${model}）`);
    console.log(
      `长期记忆：${existingMemories.length} 条 (${opts.memoryDir}) | 技能目录：${skillCount} 个 | 工具总数：${tools.size} 个`,
    );
    console.log('内置命令：/memory 查看记忆 | /skills 查看技能 | /mcp 查看 MCP | exit 退出\n');

    while (!closed) {
      let userInput: string;
      try {
        userInput = (await rl.question('You > ')).trim();
      } catch {
        break;
      }
      if (!userInput) continue;
      if (userInput === 'exit' || userInput === 'quit') break;

      if (userInput === '/memory') {
        const list = await memoryStore.list();
        console.log(`  Memory 目录: ${opts.memoryDir}`);
        if (list.length === 0) {
          console.log('  (暂无长期记忆)\n');
        } else {
          for (const e of list) {
            console.log(`  - [${e.id}] (${e.category}) ${e.title}: ${e.content}`);
          }
          console.log();
        }
        continue;
      }

      if (userInput === '/skills') {
        const list = skillRegistry.list();
        if (list.length === 0) {
          console.log('  (未发现任何技能)\n');
        } else {
          for (const s of list) {
            const badge = s.loaded ? '[已加载]' : '[目录] ';
            console.log(`  - ${s.name.padEnd(14)} ${badge} ${s.description}`);
          }
          console.log();
        }
        continue;
      }

      if (userInput === '/mcp') {
        if (!mcpClient || !mcpClient.info) {
          console.log('  MCP 服务: (未启用)\n');
        } else {
          console.log(`  MCP 服务: ${mcpClient.info.name}@${mcpClient.info.version}`);
          for (const t of tools.values()) {
            if (t.source === 'mcp') {
              console.log(`  - ${t.name}: ${t.description}`);
            }
          }
          console.log();
        }
        continue;
      }

      const prevLen = messages.length;
      messages.push({ role: 'user', content: userInput });
      try {
        await runAgentTurn(messages, tools);
      } catch (err) {
        messages.length = prevLen;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n[Error] 本轮执行失败：${msg}（已回滚本轮消息，可重试）`);
      }
      console.log();
    }
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    rl?.close();
    await mcpClient?.close();
  }
}

main().catch((err) => {
  console.error('运行失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
