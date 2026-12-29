# Stage 06: 子 Agent 调度与上下文隔离 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建 Stage 06 独立可运行最小闭环（`stages/06-subagents/`），实现同构无头递归循环 `runAgentLoop()`、单轮多 `tool_calls` 并发限流池、预设角色模板与 `maxDepth` 双重护栏、`AbortSignal.any` 级联超时/取消传播及上下文隔离统计，并完成第 6 章主线教程与终端语法高亮更新。

**Architecture:** 采用「同构递归内核 + 子 Agent 编排器」无头架构。`tools.ts` 提供沙箱化且响应 `AbortSignal` 的只读探索工具；`runner.ts` 提供主/子 Agent 复用的无头 `runAgentLoop()`（通过依赖注入 `llmCall` 实现 100% 确定性测试）与 `mapWithConcurrency()` 并发池；`orchestrator.ts` 将 `spawn_subagent` 封装为标准工具，按角色和递归深度裁剪工具集、隔离独立 `messages[]` 上下文并合成级联 `AbortSignal`；`index.ts` 提供 CLI 流式交互、Ctrl+C 级联取消及 `/roles` `/stats` 命令。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:test`, `node:fs/promises`, `AbortSignal.any`, `AbortSignal.timeout`), OpenAI SDK (`openai`), VitePress + Mermaid + `agent-console` Shiki grammar. Zero new npm dependencies.

---

## File Structure

- Modify: `package.json` — 注册 `stage:06` 与 `test:stage06` 脚本
- Create: `stages/06-subagents/tools.ts` — 路径沙箱 + 只读探索工具（`list_dir` / `read_file` / `grep_files`）
- Create: `stages/06-subagents/tools.test.ts` — 只读工具、沙箱防绕过、行号切片、正则降级与 `AbortSignal` 中断单元测试
- Create: `stages/06-subagents/runner.ts` — `mapWithConcurrency()` 与同构无头核心 `runAgentLoop()`
- Create: `stages/06-subagents/runner.test.ts` — 并发限流、严格保序、单分支错误隔离、步数熔断与 `AbortSignal` 单元测试
- Create: `stages/06-subagents/orchestrator.ts` — `SUBAGENT_ROLES` 与 `SubagentOrchestrator`（角色裁剪、深度双重护栏、`AbortSignal` 级联超时与上下文隔离统计）
- Create: `stages/06-subagents/orchestrator.test.ts` — 角色权限隔离、`maxDepth` 双重护栏、单子超时不拖垮兄弟、父取消级联中断两层子树与隔离统计单元测试
- Create: `stages/06-subagents/index.ts` — CLI 入口、OpenAI 流式/非流式适配、Ctrl+C 级联中断、`/roles` 与 `/stats` 命令
- Modify: `docs/.vitepress/grammars/agent-console.json` — 补充 `[Subagent #N]` 带编号标签与 Stage 06 状态键高亮
- Modify: `docs/06-subagents/index.md` — 第 6 章主线教程（遵循 `AGENTS.md` 7 段规范，正文保持库无关）

---

### Task 1: 注册 Stage 06 脚本

**Files:**
- Modify: `/Users/bytedance/Workspace/agent-tutorial/package.json`

- [ ] **Step 1: 在 `package.json` 注册 `stage:06` 与 `test:stage06`**

紧随 `test:stage05` 之后（`typecheck` 之前）添加：
```json
    "stage:06": "tsx stages/06-subagents/index.ts",
    "test:stage06": "tsx --test stages/06-subagents/*.test.ts",
```

- [ ] **Step 2: 验证 `npm run typecheck` 通过**

Run: `npm run typecheck`
Expected: 退出码 0，无任何错误。

- [ ] **Step 3: Commit**

```bash
git add package.json
git commit -m "feat(stage-06): register stage:06 and test:stage06 scripts"
```

---

### Task 2: 实现受沙箱与 `AbortSignal` 保护的只读探索工具集（`tools.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/tools.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/tools.ts`

- [ ] **Step 1: 编写失败单元测试 `stages/06-subagents/tools.test.ts`**

```ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createReadOnlyTools, resolveSafeReadPath, smartTruncate } from './tools.js';

describe('Stage 06 read-only tools', () => {
  let tmpBase: string;
  let workspace: string;
  let siblingDir: string;

  before(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'stage06-tools-'));
    workspace = path.join(tmpBase, 'app');
    siblingDir = path.join(tmpBase, 'app-secret');
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });

    await fs.writeFile(
      path.join(workspace, 'src', 'sample.ts'),
      ['line1: alpha', 'line2: beta(foo', 'line3: gamma', 'line4: delta'].join('\n'),
      'utf-8',
    );
    await fs.writeFile(path.join(workspace, '.env'), 'SECRET=123', 'utf-8');
    await fs.writeFile(path.join(workspace, '.env.example'), 'LLM_API_KEY=', 'utf-8');
    await fs.writeFile(path.join(workspace, '.git', 'config'), '[core]', 'utf-8');
    await fs.writeFile(path.join(siblingDir, 'leak.txt'), 'secret', 'utf-8');
    await fs.symlink(path.join(siblingDir, 'leak.txt'), path.join(workspace, 'escape-link.txt'));
    await fs.symlink(path.join(workspace, '.env'), path.join(workspace, 'env-alias.txt'));
  });

  after(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it('smartTruncate preserves head and tail and handles small inputs', () => {
    assert.equal(smartTruncate('abc', 10), 'abc');
    assert.equal(smartTruncate('abc', 0), '');
    const long = 'A'.repeat(80) + 'B'.repeat(80);
    const cut = smartTruncate(long, 40);
    assert.ok(cut.startsWith('A'.repeat(24)));
    assert.ok(cut.endsWith('B'.repeat(16)));
  });

  it('blocks path traversal, sibling prefix collision, symlink escape, and .env/.git', async () => {
    await assert.rejects(() => resolveSafeReadPath(workspace, '../app-secret/leak.txt'), /越界/);
    await assert.rejects(() => resolveSafeReadPath(workspace, path.join(siblingDir, 'leak.txt')), /越界/);
    await assert.rejects(() => resolveSafeReadPath(workspace, 'escape-link.txt'), /越界|符号链接/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.env'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.ENV'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, 'env-alias.txt'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.git/config'), /敏感路径/);

    const ok = await resolveSafeReadPath(workspace, '.env.example');
    assert.equal(ok.relativePath, '.env.example');
  });

  it('lists directory entries and reads line slices cleanly', async () => {
    const tools = createReadOnlyTools();
    const listOut = await tools.get('list_dir')!.execute({}, { workspaceRoot: workspace });
    assert.match(listOut, /src\//);
    assert.doesNotMatch(listOut, /\.git/);

    const slice = await tools
      .get('read_file')!
      .execute({ filePath: 'src/sample.ts', startLine: 2, endLine: 3 }, { workspaceRoot: workspace });
    assert.match(slice, /2: line2: beta\(foo/);
    assert.match(slice, /3: line3: gamma/);
    assert.doesNotMatch(slice, /line1: alpha/);

    const badRange = await tools
      .get('read_file')!
      .execute({ filePath: 'src/sample.ts', startLine: 4, endLine: 2 }, { workspaceRoot: workspace });
    assert.match(badRange, /Error:/);
  });

  it('greps files with regex fallback for invalid regex and respects AbortSignal', async () => {
    const tools = createReadOnlyTools();
    const grepTool = tools.get('grep_files')!;

    // 非法正则 "beta(" 自动降级为字面字符串搜索
    const hit = await grepTool.execute({ pattern: 'beta(' }, { workspaceRoot: workspace });
    assert.match(hit, /src\/sample\.ts:2:.*beta\(foo/);
    assert.doesNotMatch(hit, /SECRET=123/);

    // 预取消信号应立刻中止
    const controller = new AbortController();
    controller.abort('stop');
    await assert.rejects(
      () => grepTool.execute({ pattern: 'alpha' }, { workspaceRoot: workspace, signal: controller.signal }),
      /Abort|取消/i,
    );
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/06-subagents/tools.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./tools.js`）。

- [ ] **Step 3: 实现 `stages/06-subagents/tools.ts`**

保留 `#region readonly-tools` 供 VitePress 引用：

```ts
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
      const start = args.startLine === undefined ? 1 : Number(args.startLine);
      const end = args.endLine === undefined ? lines.length : Number(args.endLine);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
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
```

- [ ] **Step 4: 运行测试与类型检查**

Run: `npx tsx --test stages/06-subagents/tools.test.ts && npm run typecheck`
Expected: 全部 PASS，0 failures，`tsc --noEmit` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add stages/06-subagents/tools.ts stages/06-subagents/tools.test.ts
git commit -m "feat(stage-06): implement sandboxed read-only tools with AbortSignal support"
```

---

### Task 3: 实现无头同构核心 `runAgentLoop()` 与并发池 `mapWithConcurrency()`（`runner.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/runner.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/runner.ts`

- [ ] **Step 1: 编写失败单元测试 `stages/06-subagents/runner.test.ts`**

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapWithConcurrency, runAgentLoop, type LlmCallFn, type Message } from './runner.js';
import type { AgentTool } from './tools.js';

describe('mapWithConcurrency', () => {
  it('enforces maxConcurrency bound and preserves input order', async () => {
    let active = 0;
    let peak = 0;
    const delays = [60, 10, 40, 20, 5];

    const results = await mapWithConcurrency(delays, 2, async (ms, idx) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return `item-${idx}`;
    });

    assert.equal(peak, 2);
    assert.deepEqual(results, ['item-0', 'item-1', 'item-2', 'item-3', 'item-4']);
  });
});

describe('runAgentLoop', () => {
  it('executes multiple tool_calls concurrently and isolates single-tool failure', async () => {
    let activeTools = 0;
    let peakTools = 0;

    const tools = new Map<string, AgentTool>([
      [
        'slow_ok',
        {
          name: 'slow_ok',
          description: 'ok',
          parameters: { type: 'object', properties: {} },
          execute: async (args) => {
            activeTools++;
            peakTools = Math.max(peakTools, activeTools);
            await new Promise((r) => setTimeout(r, 40));
            activeTools--;
            return `ok:${String(args.id)}`;
          },
        },
      ],
      [
        'boom',
        {
          name: 'boom',
          description: 'fails',
          parameters: { type: 'object', properties: {} },
          execute: async () => {
            throw new Error('simulated failure');
          },
        },
      ],
    ]);

    let turn = 0;
    const llmCall: LlmCallFn = async (messages) => {
      turn++;
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'c1', type: 'function', function: { name: 'slow_ok', arguments: '{"id":1}' } },
            { id: 'c2', type: 'function', function: { name: 'boom', arguments: '{}' } },
            { id: 'c3', type: 'function', function: { name: 'slow_ok', arguments: '{"id":3}' } },
          ],
        };
      }
      // 验证 3 条 tool 消息按原序完整写回，失败项转为可读 Error 而不拖垮 c1/c3
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 3);
      assert.equal(toolMsgs[0].content, 'ok:1');
      assert.match(String(toolMsgs[1].content), /simulated failure/);
      assert.equal(toolMsgs[2].content, 'ok:3');
      return { content: 'all aggregated', toolCalls: [] };
    };

    const messages: Message[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'run parallel' },
    ];
    const res = await runAgentLoop({
      messages,
      tools,
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 5,
      maxConcurrency: 3,
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.content, 'all aggregated');
    assert.equal(res.steps, 2);
    assert.equal(res.toolCallCount, 3);
    assert.equal(peakTools, 2);
    assert.ok(res.internalToolOutputChars > 0);
  });

  it('stops cleanly with status aborted when AbortSignal triggers mid-run', async () => {
    const controller = new AbortController();
    const llmCall: LlmCallFn = async (_msgs, _tools, signal) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    setTimeout(() => controller.abort('cancel'), 30);
    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'wait' }],
      tools: new Map(),
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 5,
      signal: controller.signal,
    });

    assert.equal(res.status, 'aborted');
  });

  it('triggers max_steps circuit breaker when tool loop never terminates', async () => {
    const tools = new Map<string, AgentTool>([
      [
        'noop',
        {
          name: 'noop',
          description: 'noop',
          parameters: { type: 'object', properties: {} },
          execute: async () => 'done',
        },
      ],
    ]);

    const llmCall: LlmCallFn = async () => ({
      content: '',
      toolCalls: [{ id: 'loop', type: 'function', function: { name: 'noop', arguments: '{}' } }],
    });

    const res = await runAgentLoop({
      messages: [{ role: 'user', content: 'loop forever' }],
      tools,
      workspaceRoot: process.cwd(),
      llmCall,
      maxSteps: 2,
    });

    assert.equal(res.status, 'max_steps');
    assert.equal(res.steps, 2);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/06-subagents/runner.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./runner.js`）。

- [ ] **Step 3: 实现 `stages/06-subagents/runner.ts`**

保留 `#region concurrency-pool` 与 `#region agent-loop` 供 VitePress 引用：

```ts
import type OpenAI from 'openai';
import type { AgentTool } from './tools.js';

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;
export type ToolCall = OpenAI.Chat.Completions.ChatCompletionMessageToolCall;

export interface LlmCallResult {
  content: string;
  toolCalls: ToolCall[];
}

export type LlmCallFn = (
  messages: Message[],
  tools: OpenAI.Chat.Completions.ChatCompletionTool[],
  signal?: AbortSignal,
) => Promise<LlmCallResult>;

export type RunnerEvent =
  | { type: 'tool_start'; step: number; name: string; rawArgs: string }
  | { type: 'tool_end'; step: number; name: string; result: string };

export interface RunAgentLoopOptions {
  messages: Message[];
  tools: Map<string, AgentTool>;
  workspaceRoot: string;
  llmCall: LlmCallFn;
  maxSteps: number;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onEvent?: (event: RunnerEvent) => void;
}

export interface RunAgentLoopResult {
  status: 'completed' | 'max_steps' | 'aborted';
  content: string;
  steps: number;
  toolCallCount: number;
  internalToolOutputChars: number;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return (
    e.name === 'AbortError' ||
    e.name === 'APIUserAbortError' ||
    e.name === 'TimeoutError' ||
    e.code === 'ABORT_ERR'
  );
}

// #region concurrency-pool
/**
 * 轻量并发限流器：
 * 保证同时在途的异步任务数不超过 maxConcurrency，且严格按输入下标顺序返回结果数组。
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(maxConcurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
// #endregion concurrency-pool

function toOpenAITools(tools: Map<string, AgentTool>): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return Array.from(tools.values()).map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

async function executeOneTool(
  tools: Map<string, AgentTool>,
  name: string,
  rawArgs: string,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return 'Error: 当前任务已取消';
  const tool = tools.get(name);
  if (!tool) return `Error: 未知或当前角色无权访问的工具 "${name}"`;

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
    return await tool.execute(parsedArgs, { workspaceRoot, signal });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      return 'Error: 工具执行已取消';
    }
    const msg = err instanceof Error ? err.message : String(err);
    return `Error: 执行工具 ${name} 失败: ${msg}`;
  }
}

// #region agent-loop
/**
 * 同构无头 Agent 核心循环：
 * 主 Agent 与所有子 Agent 复用同一套引擎，区别仅在于注入的 messages[]、tools 白名单与 AbortSignal。
 */
export async function runAgentLoop(options: RunAgentLoopOptions): Promise<RunAgentLoopResult> {
  const {
    messages,
    tools,
    workspaceRoot,
    llmCall,
    maxSteps,
    maxConcurrency = 3,
    signal,
    onEvent,
  } = options;

  const openAITools = toOpenAITools(tools);
  let steps = 0;
  let toolCallCount = 0;
  let internalToolOutputChars = 0;
  let lastContent = '';

  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) {
      return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
    }

    steps = step;
    let llmRes: LlmCallResult;
    try {
      llmRes = await llmCall(messages, openAITools, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
      }
      throw err;
    }

    lastContent = llmRes.content;
    if (llmRes.toolCalls.length === 0) {
      messages.push({ role: 'assistant', content: llmRes.content });
      return { status: 'completed', content: llmRes.content, steps, toolCallCount, internalToolOutputChars };
    }

    messages.push({
      role: 'assistant',
      content: llmRes.content || null,
      tool_calls: llmRes.toolCalls,
    });

    // 单轮多个 tool_calls 使用并发限流池并行执行，并按原顺序回填 role:"tool"
    const outputs = await mapWithConcurrency(llmRes.toolCalls, maxConcurrency, async (tc) => {
      const { name, arguments: rawArgs } = tc.function;
      onEvent?.({ type: 'tool_start', step, name, rawArgs });
      const result = await executeOneTool(tools, name, rawArgs, workspaceRoot, signal);
      onEvent?.({ type: 'tool_end', step, name, result });
      return result;
    });

    if (signal?.aborted) {
      return { status: 'aborted', content: lastContent, steps, toolCallCount, internalToolOutputChars };
    }

    for (let i = 0; i < llmRes.toolCalls.length; i++) {
      const tc = llmRes.toolCalls[i];
      const output = outputs[i];
      toolCallCount++;
      internalToolOutputChars += output.length;
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: output,
      });
    }
  }

  return { status: 'max_steps', content: lastContent, steps, toolCallCount, internalToolOutputChars };
}
// #endregion agent-loop
```

- [ ] **Step 4: 运行测试与类型检查**

Run: `npm run test:stage06 && npm run typecheck`
Expected: `tools.test.ts` 与 `runner.test.ts` 全部 PASS，0 errors。

- [ ] **Step 5: Commit**

```bash
git add stages/06-subagents/runner.ts stages/06-subagents/runner.test.ts
git commit -m "feat(stage-06): implement headless recursive runAgentLoop and concurrency pool"
```

---

### Task 4: 实现 `SubagentOrchestrator`（`orchestrator.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/orchestrator.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/orchestrator.ts`

- [ ] **Step 1: 编写失败单元测试 `stages/06-subagents/orchestrator.test.ts`**

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SubagentOrchestrator } from './orchestrator.js';
import { runAgentLoop, type LlmCallFn, type Message } from './runner.js';

describe('SubagentOrchestrator', () => {
  it('isolates subagent context, strips spawn_subagent for researcher, and tracks compression stats', async () => {
    const bigRawPayload = 'RAW_NOISE_'.repeat(300); // 3000 chars
    const seenToolSets: string[][] = [];

    const llmCall: LlmCallFn = async (messages, tools) => {
      seenToolSets.push(tools.map((t) => t.function.name).sort());
      const system = String(messages[0]?.content ?? '');

      // 子 Agent 第 1 步调用只读工具模拟大段噪声输出，第 2 步提炼极简结论
      if (system.includes('只读研究')) {
        const hasToolMsg = messages.some((m) => m.role === 'tool');
        if (!hasToolMsg) {
          return {
            content: '',
            toolCalls: [{ id: 'r1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
          };
        }
        return { content: '精炼结论：仅包含 1 个核心模块。', toolCalls: [] };
      }
      return { content: 'fallback', toolCalls: [] };
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 3,
      createBaseTools: () =>
        new Map([
          [
            'list_dir',
            {
              name: 'list_dir',
              description: 'mock list',
              parameters: { type: 'object', properties: {} },
              execute: async () => bigRawPayload,
            },
          ],
        ]),
    });

    const out = await orchestrator.spawn({
      role: 'researcher',
      task: '调研目录结构',
      depth: 1,
    });

    // researcher 工具白名单中绝对不包含 spawn_subagent
    assert.deepEqual(seenToolSets[0], ['list_dir']);
    assert.match(out, /精炼结论/);
    assert.doesNotMatch(out, /RAW_NOISE_/);

    const stats = orchestrator.getStats();
    assert.equal(stats.totalRuns, 1);
    assert.equal(stats.completedRuns, 1);
    assert.equal(stats.totalInternalChars, bigRawPayload.length);
    assert.ok(stats.totalReturnedChars < stats.totalInternalChars);
  });

  it('enforces maxDepth double guard: strips spawn_subagent at maxDepth and blocks direct overflow', async () => {
    const depth2ToolsSeen: string[] = [];

    const llmCall: LlmCallFn = async (messages, tools) => {
      const sys = String(messages[0]?.content ?? '');
      if (sys.includes('协调员')) {
        const hasTool = messages.some((m) => m.role === 'tool');
        if (!hasTool) {
          return {
            content: '',
            toolCalls: [
              {
                id: 'sub2',
                type: 'function',
                function: {
                  name: 'spawn_subagent',
                  arguments: JSON.stringify({ role: 'coordinator', task: 'leaf task' }),
                },
              },
            ],
          };
        }
        return { content: 'coordinator done', toolCalls: [] };
      }
      return { content: 'done', toolCalls: [] };
    };

    let calls = 0;
    const wrappedLlm: LlmCallFn = async (messages, tools, signal) => {
      calls++;
      if (calls === 2) {
        // depth=2 的 coordinator 孙子 Agent 不应看到 spawn_subagent
        depth2ToolsSeen.push(...tools.map((t) => t.function.name));
        return { content: 'leaf coordinator finished', toolCalls: [] };
      }
      return llmCall(messages, tools, signal);
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall: wrappedLlm,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    const res = await orchestrator.spawn({
      role: 'coordinator',
      task: 'top task',
      depth: 1,
    });
    assert.match(res, /coordinator done/);
    assert.equal(depth2ToolsSeen.includes('spawn_subagent'), false);

    // 入口硬校验：直接请求 depth = 3 (> maxDepth=2) 必须被拒绝
    const overflow = await orchestrator.spawn({
      role: 'researcher',
      task: 'too deep',
      depth: 3,
    });
    assert.match(overflow, /最大递归深度/);
  });

  it('isolates single subagent timeout without breaking sibling subagents', async () => {
    const llmCall: LlmCallFn = async (messages, _tools, signal) => {
      const user = String(messages[1]?.content ?? '');
      if (user.includes('slow-branch')) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            const err = new Error('timed out');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      return { content: 'fast-branch-ok', toolCalls: [] };
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    const rootTools = orchestrator.buildToolsForRoot();
    let rootStep = 0;
    const rootLlm: LlmCallFn = async (messages) => {
      rootStep++;
      if (rootStep === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 's1',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'slow-branch', timeoutMs: 80 }),
              },
            },
            {
              id: 's2',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'fast-branch', timeoutMs: 2000 }),
              },
            },
          ],
        };
      }
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      assert.match(String(toolMsgs[0].content), /超时/);
      assert.match(String(toolMsgs[1].content), /fast-branch-ok/);
      return { content: 'partial success handled', toolCalls: [] };
    };

    const messages: Message[] = [{ role: 'user', content: 'run two' }];
    const loopRes = await runAgentLoop({
      messages,
      tools: rootTools,
      workspaceRoot: process.cwd(),
      llmCall: rootLlm,
      maxSteps: 4,
      maxConcurrency: 2,
    });

    assert.equal(loopRes.status, 'completed');
    const stats = orchestrator.getStats();
    assert.equal(stats.timedOutRuns, 1);
    assert.equal(stats.completedRuns, 1);
  });

  it('propagates parent AbortSignal across nested subagent tree', async () => {
    const parentController = new AbortController();
    let leafAborted = false;

    const llmCall: LlmCallFn = async (messages, _tools, signal) => {
      const user = String(messages[1]?.content ?? '');
      if (user.includes('parent-coord')) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'nested',
              type: 'function',
              function: {
                name: 'spawn_subagent',
                arguments: JSON.stringify({ role: 'researcher', task: 'leaf-wait' }),
              },
            },
          ],
        };
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          leafAborted = true;
          const err = new Error('parent cancelled');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };

    const orchestrator = new SubagentOrchestrator({
      workspaceRoot: process.cwd(),
      llmCall,
      maxDepth: 2,
      maxConcurrency: 2,
    });

    setTimeout(() => parentController.abort('user ctrl+c'), 50);
    const out = await orchestrator.spawn({
      role: 'coordinator',
      task: 'parent-coord',
      depth: 1,
      parentSignal: parentController.signal,
    });

    assert.equal(leafAborted, true);
    assert.match(out, /父任务|取消/);
    assert.ok(orchestrator.getStats().abortedRuns >= 1);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/06-subagents/orchestrator.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./orchestrator.js`）。

- [ ] **Step 3: 实现 `stages/06-subagents/orchestrator.ts`**

保留 `#region subagent-roles` 与 `#region subagent-orchestrator` 供 VitePress 引用：

```ts
import { runAgentLoop, type LlmCallFn, type Message, type RunnerEvent } from './runner.js';
import { createReadOnlyTools, smartTruncate, type AgentTool } from './tools.js';

export type SubagentRoleName = 'researcher' | 'reviewer' | 'coordinator';

export interface SubagentRoleSpec {
  name: SubagentRoleName;
  description: string;
  allowedTools: readonly string[];
  allowDelegate: boolean;
  defaultMaxSteps: number;
  systemPrompt: string;
}

// #region subagent-roles
export const SUBAGENT_ROLES: Record<SubagentRoleName, SubagentRoleSpec> = {
  researcher: {
    name: 'researcher',
    description: '只读研究子 Agent：检索目录、定位代码与关键事实，提炼精炼要点返回主 Agent',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: false,
    defaultMaxSteps: 6,
    systemPrompt: [
      '你是只读研究子 Agent（researcher），运行在完全隔离的子上下文中。',
      '请使用只读工具高效定位关键文件与核心实现，不要粘贴整份文件源码。',
      '最终回复只返回精炼的结构化事实结论（附关键文件路径与核心机制），控制在 300~500 字以内。',
    ].join('\n'),
  },
  reviewer: {
    name: 'reviewer',
    description: '只读审查子 Agent：聚焦代码/设计风险与边界漏洞，按严重度输出精炼审查结论',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: false,
    defaultMaxSteps: 5,
    systemPrompt: [
      '你是只读代码审查子 Agent（reviewer），运行在独立子上下文中。',
      '请快速核对目标代码的正确性、边界条件与安全隐患。',
      '最终回复仅输出精炼审查结论（Critical / Important / Minor 摘要与文件依据），不要回传大段原文。',
    ].join('\n'),
  },
  coordinator: {
    name: 'coordinator',
    description: '子任务协调员：在未达最大深度前可将宽泛子课题进一步拆解委派给只读子 Agent 并汇总',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: true,
    defaultMaxSteps: 6,
    systemPrompt: [
      '你是子任务协调员子 Agent（coordinator），运行在独立子上下文中。',
      '若工具列表包含 spawn_subagent，可将复杂子课题拆给只读 researcher/reviewer 并行调研再综合；若无此工具，则直接使用只读工具收口。',
      '最终只向父 Agent 汇报精炼综合结论。',
    ].join('\n'),
  },
};
// #endregion subagent-roles

export type SubagentLifecycleEvent =
  | { type: 'start'; id: number; role: SubagentRoleName; depth: number; task: string }
  | { type: 'tool'; id: number; role: SubagentRoleName; depth: number; name: string; rawArgs: string }
  | {
      type: 'end';
      id: number;
      role: SubagentRoleName;
      depth: number;
      status: 'completed' | 'max_steps' | 'timed_out' | 'aborted';
      steps: number;
      durationMs: number;
      internalChars: number;
      returnedChars: number;
    };

export interface SubagentStats {
  totalRuns: number;
  completedRuns: number;
  timedOutRuns: number;
  abortedRuns: number;
  maxStepsRuns: number;
  byRole: Record<SubagentRoleName, number>;
  totalInternalChars: number;
  totalReturnedChars: number;
}

export interface SubagentOrchestratorOptions {
  workspaceRoot: string;
  llmCall: LlmCallFn;
  maxDepth?: number;
  maxConcurrency?: number;
  defaultTimeoutMs?: number;
  createBaseTools?: () => Map<string, AgentTool>;
  onLifecycle?: (event: SubagentLifecycleEvent) => void;
}

export interface SpawnSubagentParams {
  role: SubagentRoleName;
  task: string;
  focusPaths?: string[];
  timeoutMs?: number;
  depth: number;
  parentSignal?: AbortSignal;
}

const MAX_SUBAGENT_RETURN_CHARS = 3000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 120_000;

function isValidRole(val: unknown): val is SubagentRoleName {
  return val === 'researcher' || val === 'reviewer' || val === 'coordinator';
}

// #region subagent-orchestrator
/**
 * 子 Agent 编排器（SubagentOrchestrator）：
 * 1. 将“创建子 Agent”封装为标准工具 spawn_subagent
 * 2. 按角色白名单与 depth < maxDepth 裁剪工具集（双重深度护栏）
 * 3. 为每个子 Agent 分配全新隔离的 messages[] 上下文，只向父级返回精炼结论
 * 4. 通过 AbortSignal.any 合并父级取消信号与子 Agent 自身超时信号
 */
export class SubagentOrchestrator {
  private readonly workspaceRoot: string;
  private readonly llmCall: LlmCallFn;
  private readonly maxDepth: number;
  private readonly maxConcurrency: number;
  private readonly defaultTimeoutMs: number;
  private readonly createBaseTools: () => Map<string, AgentTool>;
  private readonly onLifecycle?: (event: SubagentLifecycleEvent) => void;

  private nextSubagentId = 1;
  private readonly stats: SubagentStats = {
    totalRuns: 0,
    completedRuns: 0,
    timedOutRuns: 0,
    abortedRuns: 0,
    maxStepsRuns: 0,
    byRole: { researcher: 0, reviewer: 0, coordinator: 0 },
    totalInternalChars: 0,
    totalReturnedChars: 0,
  };

  constructor(options: SubagentOrchestratorOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.llmCall = options.llmCall;
    this.maxDepth = Math.max(1, Math.min(Math.floor(options.maxDepth ?? 2), 3));
    this.maxConcurrency = Math.max(1, Math.min(Math.floor(options.maxConcurrency ?? 3), 6));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 45_000;
    this.createBaseTools = options.createBaseTools ?? createReadOnlyTools;
    this.onLifecycle = options.onLifecycle;
  }

  getStats(): SubagentStats {
    return { ...this.stats, byRole: { ...this.stats.byRole } };
  }

  /**
   * 为主 Agent（depth = 0）组装工具集：只读工具 + spawn_subagent 委派工具。
   */
  buildToolsForRoot(): Map<string, AgentTool> {
    const tools = this.createBaseTools();
    tools.set('spawn_subagent', this.createSpawnTool(0));
    return tools;
  }

  /**
   * 为指定角色与深度的子 Agent 裁剪最小权限工具集：
   * - 仅保留角色白名单中的工具
   * - 仅当角色允许委派且 currentDepth < maxDepth 时才暴露 spawn_subagent
   */
  private buildToolsForSubagent(role: SubagentRoleSpec, currentDepth: number): Map<string, AgentTool> {
    const baseTools = this.createBaseTools();
    const scoped = new Map<string, AgentTool>();
    for (const toolName of role.allowedTools) {
      const tool = baseTools.get(toolName);
      if (tool) scoped.set(toolName, tool);
    }
    if (role.allowDelegate && currentDepth < this.maxDepth) {
      scoped.set('spawn_subagent', this.createSpawnTool(currentDepth));
    }
    return scoped;
  }

  private createSpawnTool(callerDepth: number): AgentTool {
    const nextDepth = callerDepth + 1;
    const roleHint = Object.values(SUBAGENT_ROLES)
      .map((r) => `${r.name}(${r.allowDelegate && nextDepth < this.maxDepth ? '可再委派' : '只读'})`)
      .join(' / ');

    return {
      name: 'spawn_subagent',
      description:
        `派发一个上下文完全隔离的子 Agent 执行独立调研或审查任务（当前将创建 depth=${nextDepth}/${this.maxDepth}）。` +
        '同一轮可并发发出多个 spawn_subagent 调用以并行探索不同模块，仅精炼结论会返回主上下文。' +
        `可选角色：${roleHint}。`,
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: ['researcher', 'reviewer', 'coordinator'],
            description: '子 Agent 角色模板',
          },
          task: {
            type: 'string',
            description: '清晰、自包含的子任务说明（子 Agent 看不到主对话历史，请提供完整目标）',
          },
          focusPaths: {
            type: 'array',
            items: { type: 'string' },
            description: '建议优先关注的相对文件或目录路径（可选）',
          },
          timeoutMs: {
            type: 'number',
            description: `单个子 Agent 超时毫秒数（可选，默认 ${this.defaultTimeoutMs}，上限 ${MAX_TIMEOUT_MS}）`,
          },
        },
        required: ['role', 'task'],
      },
      execute: async (args, ctx) => {
        if (!isValidRole(args.role)) {
          return 'Error: role 必须是 researcher / reviewer / coordinator 之一';
        }
        if (typeof args.task !== 'string' || !args.task.trim()) {
          return 'Error: task 必须为非空字符串';
        }
        const focusPaths = Array.isArray(args.focusPaths)
          ? args.focusPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined;
        const timeoutMs =
          typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.max(MIN_TIMEOUT_MS, Math.min(Math.floor(args.timeoutMs), MAX_TIMEOUT_MS))
            : this.defaultTimeoutMs;

        return this.spawn({
          role: args.role,
          task: args.task.trim(),
          focusPaths,
          timeoutMs,
          depth: nextDepth,
          parentSignal: ctx.signal,
        });
      },
    };
  }

  async spawn(params: SpawnSubagentParams): Promise<string> {
    // 双重深度护栏：即使绕过工具裁剪直接调用，也强制拦截越界递归
    if (params.depth > this.maxDepth) {
      return `Error: 已超过子 Agent 最大递归深度限制（depth=${params.depth} > maxDepth=${this.maxDepth}），请直接收口总结。`;
    }
    if (params.parentSignal?.aborted) {
      return 'Cancelled: 父任务已取消，跳过派发子 Agent。';
    }

    const roleSpec = SUBAGENT_ROLES[params.role];
    const id = this.nextSubagentId++;
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = Date.now();

    this.stats.totalRuns++;
    this.stats.byRole[params.role]++;
    this.onLifecycle?.({ type: 'start', id, role: params.role, depth: params.depth, task: params.task });

    // 合成级联 AbortSignal：父取消 OR 子超时任一触发均立刻终止本子 Agent 及其子树
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const childSignal = params.parentSignal
      ? AbortSignal.any([params.parentSignal, timeoutSignal])
      : timeoutSignal;

    // 分配全新隔离的 messages[] 上下文（不继承主对话历史）
    const focusBlock =
      params.focusPaths && params.focusPaths.length > 0
        ? `\n\n建议优先关注路径：\n${params.focusPaths.map((p) => `- ${p}`).join('\n')}`
        : '';
    const subMessages: Message[] = [
      { role: 'system', content: roleSpec.systemPrompt },
      { role: 'user', content: `${params.task}${focusBlock}` },
    ];

    const scopedTools = this.buildToolsForSubagent(roleSpec, params.depth);
    const onEvent = (ev: RunnerEvent) => {
      if (ev.type === 'tool_start') {
        this.onLifecycle?.({
          type: 'tool',
          id,
          role: params.role,
          depth: params.depth,
          name: ev.name,
          rawArgs: ev.rawArgs,
        });
      }
    };

    try {
      const result = await runAgentLoop({
        messages: subMessages,
        tools: scopedTools,
        workspaceRoot: this.workspaceRoot,
        llmCall: this.llmCall,
        maxSteps: roleSpec.defaultMaxSteps,
        maxConcurrency: this.maxConcurrency,
        signal: childSignal,
        onEvent,
      });

      const durationMs = Date.now() - startedAt;
      this.stats.totalInternalChars += result.internalToolOutputChars;

      if (result.status === 'aborted') {
        if (params.parentSignal?.aborted) {
          this.stats.abortedRuns++;
          this.onLifecycle?.({
            type: 'end',
            id,
            role: params.role,
            depth: params.depth,
            status: 'aborted',
            steps: result.steps,
            durationMs,
            internalChars: result.internalToolOutputChars,
            returnedChars: 0,
          });
          return `[Subagent #${id} | ${params.role}] 已随父任务级联取消。`;
        }
        this.stats.timedOutRuns++;
        const msg = `[Subagent #${id} | ${params.role}] 执行超时（超过 ${timeoutMs}ms 已自动中止，不影响其他兄弟子 Agent）。`;
        this.stats.totalReturnedChars += msg.length;
        this.onLifecycle?.({
          type: 'end',
          id,
          role: params.role,
          depth: params.depth,
          status: 'timed_out',
          steps: result.steps,
          durationMs,
          internalChars: result.internalToolOutputChars,
          returnedChars: msg.length,
        });
        return msg;
      }

      if (result.status === 'max_steps') {
        this.stats.maxStepsRuns++;
      } else {
        this.stats.completedRuns++;
      }

      const body = smartTruncate(
        result.content.trim() || '(子 Agent 已达到步数上限，未生成最终总结)',
        MAX_SUBAGENT_RETURN_CHARS,
      );
      const sec = (durationMs / 1000).toFixed(1);
      const header = `[Subagent #${id} | role=${params.role} | depth=${params.depth} | ${result.steps} steps | ${sec}s | 内部消化 ${result.internalToolOutputChars} 字符 -> 回传 ${body.length} 字符]`;
      const summary = `${header}\n${body}`;

      this.stats.totalReturnedChars += summary.length;
      this.onLifecycle?.({
        type: 'end',
        id,
        role: params.role,
        depth: params.depth,
        status: result.status,
        steps: result.steps,
        durationMs,
        internalChars: result.internalToolOutputChars,
        returnedChars: summary.length,
      });
      return summary;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      this.stats.abortedRuns++;
      this.onLifecycle?.({
        type: 'end',
        id,
        role: params.role,
        depth: params.depth,
        status: 'aborted',
        steps: 0,
        durationMs,
        internalChars: 0,
        returnedChars: 0,
      });
      return `[Subagent #${id} | ${params.role}] 执行失败：${msg}`;
    }
  }
}
// #endregion subagent-orchestrator
```

- [ ] **Step 4: 运行全量 Stage 06 单元测试与类型检查**

Run: `npm run test:stage06 && npm run typecheck`
Expected: `tools.test.ts`、`runner.test.ts`、`orchestrator.test.ts` 全部 PASS，0 errors。

- [ ] **Step 5: Commit**

```bash
git add stages/06-subagents/orchestrator.ts stages/06-subagents/orchestrator.test.ts
git commit -m "feat(stage-06): implement SubagentOrchestrator with depth guard and AbortSignal cascade"
```

---

### Task 5: 实现 CLI 入口（`index.ts`）并跑通真实 LLM 并发端到端实测

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/06-subagents/index.ts`

- [ ] **Step 1: 实现 `stages/06-subagents/index.ts`**

保留 `#region subagent-cli` 供 VitePress 引用：

```ts
import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import OpenAI from 'openai';
import {
  SUBAGENT_ROLES,
  SubagentOrchestrator,
  type SubagentLifecycleEvent,
} from './orchestrator.js';
import { runAgentLoop, type LlmCallFn, type Message, type ToolCall } from './runner.js';

const apiKey = process.env.LLM_API_KEY;
const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
const model = process.env.LLM_MODEL || 'gpt-4o-mini';
const ROOT_MAX_STEPS = 10;

if (!apiKey) {
  console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
  process.exit(1);
}

const client = new OpenAI({ apiKey, baseURL });

const ROOT_SYSTEM_PROMPT = [
  '你是负责任务规划与汇总的主 Agent（Stage 06）。',
  '当用户提出跨多个目录/模块调研、对比分析或代码审查任务时，请主动在同一轮并发调用多个 spawn_subagent，把独立探索工作委派给只读子 Agent（researcher / reviewer），避免在主上下文中直接读取大量原始源码。',
  '等待所有子 Agent 返回精炼结论后，由你综合、对比并输出清晰准确的最终答案。',
  '回答保持简洁有条理。',
].join('\n');

interface CliOptions {
  workspace: string;
  maxDepth: number;
  maxConcurrency: number;
}

function parseIntInRange(flag: string, raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${flag} 必须为 ${min}..${max} 之间的整数，收到 "${raw}"`);
  }
  return n;
}

function parseCliArgs(argv: string[]): CliOptions {
  let workspace = process.cwd();
  let maxDepth = 2;
  let maxConcurrency = 3;

  const readValue = (flag: string, idx: number): { value: string; nextIdx: number } => {
    const arg = argv[idx];
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1).trim();
      if (!value) throw new Error(`参数 ${flag}= 缺少值`);
      return { value, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (!next || next.startsWith('--')) throw new Error(`参数 ${flag} 缺少值`);
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const res = readValue('--workspace', i);
      workspace = path.resolve(res.value);
      i = res.nextIdx;
    } else if (arg === '--max-depth' || arg.startsWith('--max-depth=')) {
      const res = readValue('--max-depth', i);
      maxDepth = parseIntInRange('--max-depth', res.value, 1, 3);
      i = res.nextIdx;
    } else if (arg === '--max-concurrency' || arg.startsWith('--max-concurrency=')) {
      const res = readValue('--max-concurrency', i);
      maxConcurrency = parseIntInRange('--max-concurrency', res.value, 1, 6);
      i = res.nextIdx;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  return { workspace, maxDepth, maxConcurrency };
}

async function resolveWorkspaceDir(rawDir: string): Promise<string> {
  const realDir = await fs.realpath(rawDir);
  const stat = await fs.stat(realDir);
  if (!stat.isDirectory()) {
    throw new Error(`工作区路径 "${rawDir}" 不是目录`);
  }
  return realDir;
}

/**
 * 主 Agent 流式模型适配器（支持 AbortSignal 实时中断流）。
 */
const rootStreamLlmCall: LlmCallFn = async (messages, tools, signal) => {
  const stream = await client.chat.completions.create(
    {
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      stream: true,
    },
    { signal },
  );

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
};

/**
 * 子 Agent 非流式模型适配器：
 * 避免多个并发子 Agent 的输出在终端交错刷屏，同时同样透传 AbortSignal。
 */
const subagentLlmCall: LlmCallFn = async (messages, tools, signal) => {
  const response = await client.chat.completions.create(
    {
      model,
      messages,
      tools: tools.length > 0 ? tools : undefined,
    },
    { signal },
  );

  const msg = response.choices[0]?.message;
  return {
    content: msg?.content ?? '',
    toolCalls: msg?.tool_calls ?? [],
  };
};

// #region subagent-cli
function printSubagentEvent(ev: SubagentLifecycleEvent): void {
  const indent = '  '.repeat(ev.depth);
  if (ev.type === 'start') {
    const preview = ev.task.replace(/\s+/g, ' ').slice(0, 80);
    console.log(
      `${indent}[Subagent #${ev.id}] 启动 role=${ev.role} depth=${ev.depth} task="${preview}${ev.task.length > 80 ? '...' : ''}"`,
    );
  } else if (ev.type === 'tool') {
    const argsPreview = ev.rawArgs.replace(/\s+/g, ' ').slice(0, 90);
    console.log(`${indent}[Subagent #${ev.id}] 调用 ${ev.name}(${argsPreview})`);
  } else {
    const sec = (ev.durationMs / 1000).toFixed(1);
    const label =
      ev.status === 'completed'
        ? '完成'
        : ev.status === 'timed_out'
          ? '超时中止'
          : ev.status === 'max_steps'
            ? '步数熔断'
            : '已取消';
    console.log(
      `${indent}[Subagent #${ev.id}] ${label} (${ev.steps} steps, ${sec}s, 内部消化 ${ev.internalChars} 字符 -> 回传 ${ev.returnedChars} 字符)`,
    );
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const workspaceRoot = await resolveWorkspaceDir(opts.workspace);

  const orchestrator = new SubagentOrchestrator({
    workspaceRoot,
    llmCall: subagentLlmCall,
    maxDepth: opts.maxDepth,
    maxConcurrency: opts.maxConcurrency,
    onLifecycle: printSubagentEvent,
  });

  const rootTools = orchestrator.buildToolsForRoot();
  const messages: Message[] = [{ role: 'system', content: ROOT_SYSTEM_PROMPT }];

  const rl = readline.createInterface({ input, output });
  let closed = false;
  let activeTurnController: AbortController | null = null;

  rl.on('close', () => {
    closed = true;
  });

  // 运行中按 Ctrl+C：广播取消信号级联终止所有在途子 Agent，而不是直接杀进程
  const onSigint = () => {
    if (activeTurnController && !activeTurnController.signal.aborted) {
      console.log('\n[Subagent] 收到中断信号，正在向所有在途子 Agent 广播取消...');
      activeTurnController.abort('用户手动取消');
      return;
    }
    rl.close();
  };
  process.on('SIGINT', onSigint);
  rl.on('SIGINT', onSigint);

  console.log(
    `Stage 06 Agent 已启动（model: ${model}，maxDepth: ${opts.maxDepth}，maxConcurrency: ${opts.maxConcurrency}）`,
  );
  console.log(`受限工作区：${workspaceRoot}`);
  console.log('内置命令：/roles 查看子 Agent 角色 | /stats 查看隔离统计 | exit 退出（运行中 Ctrl+C 级联取消）\n');

  try {
    while (!closed) {
      let userInput: string;
      try {
        userInput = (await rl.question('You > ')).trim();
      } catch {
        break;
      }
      if (!userInput) continue;
      if (userInput === 'exit' || userInput === 'quit') break;

      if (userInput === '/roles') {
        for (const r of Object.values(SUBAGENT_ROLES)) {
          const badge = r.allowDelegate ? '[可委派]' : '[只读]  ';
          console.log(`  - ${r.name.padEnd(12)} ${badge} ${r.description}`);
        }
        console.log();
        continue;
      }

      if (userInput === '/stats') {
        const s = orchestrator.getStats();
        const ratio =
          s.totalInternalChars > 0
            ? `${((1 - s.totalReturnedChars / s.totalInternalChars) * 100).toFixed(1)}% 噪声已隔离`
            : '(暂无数据)';
        console.log(
          [
            `  累计派发: ${s.totalRuns} 次（成功 ${s.completedRuns} / 超时 ${s.timedOutRuns} / 取消 ${s.abortedRuns} / 熔断 ${s.maxStepsRuns}）`,
            `  角色分布: researcher=${s.byRole.researcher}, reviewer=${s.byRole.reviewer}, coordinator=${s.byRole.coordinator}`,
            `  内部消化: ${s.totalInternalChars} 字符`,
            `  主上下文回传: ${s.totalReturnedChars} 字符`,
            `  上下文隔离收益: ${ratio}`,
          ].join('\n'),
        );
        console.log();
        continue;
      }

      const prevLen = messages.length;
      messages.push({ role: 'user', content: userInput });
      activeTurnController = new AbortController();

      try {
        const result = await runAgentLoop({
          messages,
          tools: rootTools,
          workspaceRoot,
          llmCall: rootStreamLlmCall,
          maxSteps: ROOT_MAX_STEPS,
          maxConcurrency: opts.maxConcurrency,
          signal: activeTurnController.signal,
          onEvent: (ev) => {
            if (ev.type === 'tool_start') {
              const argsPreview = ev.rawArgs.replace(/\s+/g, ' ').slice(0, 140);
              console.log(
                `  [Step ${ev.step} Tool] ${ev.name}(${argsPreview}${ev.rawArgs.length > 140 ? '...' : ''})`,
              );
            } else {
              const firstLine = ev.result.split('\n')[0].slice(0, 140);
              console.log(
                `  [Step ${ev.step} Result] ${firstLine}${ev.result.length > firstLine.length ? '...' : ''}`,
              );
            }
          },
        });

        if (result.status === 'aborted') {
          messages.length = prevLen;
          console.log('[Subagent] 本轮任务已取消并回滚上下文，可继续输入新问题。');
        } else if (result.status === 'max_steps') {
          console.log(`\n[熔断] 已达到主 Agent 单轮最大步数上限 (${ROOT_MAX_STEPS})。`);
        }
      } catch (err) {
        messages.length = prevLen;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`\n[Error] 本轮执行失败：${msg}（已回滚本轮消息，可重试）`);
      } finally {
        activeTurnController = null;
      }
      console.log();
    }
  } finally {
    process.off('SIGINT', onSigint);
    rl.close();
  }
}

main().catch((err) => {
  console.error('运行失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
// #endregion subagent-cli
```

- [ ] **Step 2: 运行 `npm run typecheck && npm run test:stage06`**

Run: `npm run typecheck && npm run test:stage06`
Expected: 0 TS 错误，所有单元测试通过。

- [ ] **Step 3: 真实 LLM 端到端实测（并发多子 Agent 调研本仓库）**

运行 `npm run --silent stage:06`：
1. 输入 `/roles` 验证角色列表输出。
2. 输入跨阶段并行调研任务：`请并发派发 3 个 researcher 子 Agent，分别调研 stages/03-session-context、stages/04-tools-safety、stages/05-memory-skills 的核心架构设计，最后用对比表格总结三章各自解决的瓶颈与关键模块。`
3. 观察同一 Step 并发启动 `#1`、`#2`、`#3` 三个 `researcher` 子 Agent，各自在独立上下文内调用 `list_dir`/`read_file` 并返回精炼结论，主 Agent 汇总出清晰表格。
4. 输入 `/stats` 验证累计派发 ≥ 3 次、`内部消化` 显著大于 `主上下文回传`（展示真实上下文隔离压缩比）。
5. 输入 `exit` 干净退出，采集完整脱敏终端实录供 Task 6 使用。

- [ ] **Step 4: Commit**

```bash
git add stages/06-subagents/index.ts
git commit -m "feat(stage-06): add CLI runner with concurrent subagents and SIGINT cascade"
```

---

### Task 6: 更新 `agent-console` 语法高亮并撰写 `docs/06-subagents/index.md`

**Files:**
- Modify: `/Users/bytedance/Workspace/agent-tutorial/docs/.vitepress/grammars/agent-console.json`
- Modify: `/Users/bytedance/Workspace/agent-tutorial/docs/06-subagents/index.md`

- [ ] **Step 1: 更新 `docs/.vitepress/grammars/agent-console.json`**

保留 Ch01~Ch05 所有规则，补充：
- 运行时标签支持带编号的 `[Subagent #1]`：`\\[(?:Compaction|熔断|Approval|Policy|Sandbox|Error|Memory|Skill|MCP|Subagent(?:\\s+#\\d+)?)\\]`
- 工具/角色列表徽章支持 `[可委派]`、`[只读]`（带可选尾随空格）
- 状态键值加入 `累计派发`、`角色分布`、`内部消化`、`主上下文回传`、`上下文隔离收益`

- [ ] **Step 2: 撰写 `docs/06-subagents/index.md`**

严格遵循 `AGENTS.md` 7 段结构，正文保持通用架构原理、零提及无关第三方校验库：
1. 标题与源码索引：`> 对应源码：stages/06-subagents/tools.ts、runner.ts、orchestrator.ts、index.ts`
2. `## 在这章你会看到什么`：基于 Task 5 真实并发多子 Agent 调研实录整理 `agent-console` + 简洁 ASCII 目录树。
3. `## 上一章的瓶颈是什么？`：讲清“单上下文探索噪声爆炸”、“串行等待耗时长”与“失控递归/僵尸子任务”三大痛点。
4. `## 核心架构与数据流`：
   - Mermaid `flowchart TD` 展示主 Agent 单轮并发扇出多个隔离上下文子 Agent、过滤噪声并只回传精炼结论；
   - Mermaid `flowchart LR`（或 `sequenceDiagram`）展示 `maxDepth` 双重深度护栏与 `AbortSignal.any` 父子级联取消 vs 单子 Agent 超时隔离。
5. `## 核心实现`（全部使用 VitePress `#region` 引用，引用全部 6 个 region）：
   - `tools.ts#readonly-tools`
   - `runner.ts#concurrency-pool` + `runner.ts#agent-loop`
   - `orchestrator.ts#subagent-roles` + `orchestrator.ts#subagent-orchestrator`
   - `index.ts#subagent-cli`
6. `## 动手运行与实验`：给出 `npm run test:stage06` 与 3 组可复制实验（并发多路调研 + `/stats` 看隔离压缩比、体验 `--max-depth` 深度护栏、运行中按 `Ctrl+C` 验证级联取消）。
7. `## 本节暴露的新问题（通往 Stage 07）`：自然过渡到 [07. 事件流、GUI 与可观测评测](/07-ui-and-observability/)（事件流 `AsyncGenerator`、提炼 `src/` SDK、Web GUI 与 `evals/` 回归评测）。

- [ ] **Step 3: 全面验证**

Run:
```bash
npm run test:stage04 && npm run test:stage05 && npm run test:stage06 && npm run typecheck && npm run docs:build
```
Expected: 所有测试 PASS、0 TS 错误、VitePress 构建 0 错误 0 死链。

- [ ] **Step 4: Commit**

```bash
git add docs/.vitepress/grammars/agent-console.json docs/06-subagents/index.md
git commit -m "docs(ch06): add Stage 06 subagents tutorial and update agent-console grammar"
```
