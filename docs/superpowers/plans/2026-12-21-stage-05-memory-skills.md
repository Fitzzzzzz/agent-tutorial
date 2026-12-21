# Stage 05: 长期记忆与能力扩展 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建 Stage 05 独立可运行最小闭环（`stages/05-memory-skills/`），实现本地文件长期记忆（`FileMemoryStore`）、渐进式能力加载（`SkillRegistry`）与零依赖标准 MCP stdio 客户端及内置 Demo MCP Server（`McpStdioClient` + `demo-mcp-server.ts`），并完成第 5 章主线教程与终端语法高亮更新。

**Architecture:** 采用「统一工具扩展面 + 渐进式披露（Progressive Disclosure）」架构。三大核心模块（`memory.ts`、`skills.ts`、`mcp.ts`）零终端 I/O 耦合、各自独立可单测；启动时仅向 System Prompt 注入极简长期记忆索引与技能元数据目录（护 Prompt Cache、控 Token），运行时将 Memory 工具、`load_skill` 与动态发现的 MCP 远端工具统一注册进同一张工具路由表供 Agent Loop 调度。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:test`, `node:fs/promises`, `node:child_process`, `node:readline`), OpenAI SDK (`openai`), VitePress + Mermaid + `agent-console` Shiki grammar. Zero new npm dependencies.

---

## File Structure

- Modify: `package.json` — 注册 `stage:05` 与 `test:stage05` 脚本
- Create: `stages/05-memory-skills/demo-skills/code-review/SKILL.md` — 示例技能 1：分级代码审查手册
- Create: `stages/05-memory-skills/demo-skills/release-notes/SKILL.md` — 示例技能 2：结构化发布说明手册
- Create: `stages/05-memory-skills/memory.ts` — `FileMemoryStore`（原子写 `memories.json` + 自动同步 `MEMORY.md` + 中英文 2-gram/词元加权检索）
- Create: `stages/05-memory-skills/memory.test.ts` — 长期记忆持久化、幂等更新、防重号、中英文检索单元测试
- Create: `stages/05-memory-skills/skills.ts` — `SkillRegistry`（零依赖 Frontmatter 解析 + L1 目录 + L2 按需/防重加载）
- Create: `stages/05-memory-skills/skills.test.ts` — Skills 扫描、目录生成、按需加载、防重复与重载单元测试
- Create: `stages/05-memory-skills/demo-mcp-server.ts` — 零依赖标准 stdio JSON-RPC 2.0 MCP Server（`lookup_glossary`、`estimate_cost`）
- Create: `stages/05-memory-skills/mcp.ts` — `McpStdioClient`（`initialize` / `notifications/initialized` / `tools/list` / `tools/call` / 超时 / 优雅关闭）
- Create: `stages/05-memory-skills/mcp.test.ts` — 真实拉起 `demo-mcp-server.ts` 的端到端 MCP 协议测试
- Create: `stages/05-memory-skills/index.ts` — CLI 入口、动态工具桥接、流式 Agent Loop 与斜杠命令
- Modify: `docs/.vitepress/grammars/agent-console.json` — 补充 `[Skill]`、`[MCP]` 标签与 Stage 05 状态键高亮
- Modify: `docs/05-memory-and-extensions/index.md` — 第 5 章主线教程（遵循 `AGENTS.md` 7 段规范，库无关叙述）

---

### Task 1: 注册 Stage 05 脚本并创建示例 Skills

**Files:**
- Modify: `/Users/bytedance/Workspace/agent-tutorial/package.json`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/demo-skills/code-review/SKILL.md`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/demo-skills/release-notes/SKILL.md`

- [ ] **Step 1: 在 `package.json` 注册 `stage:05` 与 `test:stage05` 脚本**

在 `package.json` 的 `scripts` 中紧随 `test:stage04` 之后添加：
```json
    "stage:05": "tsx stages/05-memory-skills/index.ts",
    "test:stage05": "tsx --test stages/05-memory-skills/*.test.ts",
```

- [ ] **Step 2: 创建 `stages/05-memory-skills/demo-skills/code-review/SKILL.md`**

```markdown
---
name: code-review
description: 当用户要求对代码片段、PR 改动或模块设计做专业代码审查（Code Review）时加载此技能。
---

# 代码审查（Code Review）操作手册

执行代码审查时，请严格按以下清单与结构输出，避免泛泛而谈：

## 审查维度
1. **正确性与边界条件**：空值、越界、并发/竞态、错误传播与回滚。
2. **安全边界**：输入校验、路径/命令注入、敏感凭据泄露、默认拒绝（Fail-Closed）。
3. **可维护性**：职责是否单一、命名是否准确、是否过度设计。

## 强制输出结构
- **摘要判定**：`Approved` / `Changes Requested`（一句话结论）
- **Critical（必须阻塞修复）**：无则写“无”
- **Important（建议合并前修复）**：指出具体风险与可执行改法
- **Minor（可选打磨）**：简明列出
- **安全边界核查**：明确列出已检查的 1~2 项安全点
```

- [ ] **Step 3: 创建 `stages/05-memory-skills/demo-skills/release-notes/SKILL.md`**

```markdown
---
name: release-notes
description: 当用户要求基于改动清单、提交历史或版本说明撰写规范的 Release Notes（发布日志）时加载此技能。
---

# 发布说明（Release Notes）编写手册

编写面向开发者的版本发布说明时，请严格遵循以下结构与语气：

## 编写原则
- 面向使用者写**可感知的变化与价值**，而不是罗列内部文件名。
- 破坏性变更（Breaking Changes）必须放在最显眼的位置并附迁移步骤。

## 强制输出结构
### 版本亮点（Highlights）
用 2~3 句总结本次版本的核心价值。

### Breaking Changes
若无，明确写“无破坏性变更”。

### Features
按用户能力列出新增特性。

### Fixes
列出修复的缺陷及影响范围。

### Upgrade Notes
给出升级命令或配置核对项。
```

- [ ] **Step 4: 验证 `npm run typecheck` 通过**

Run: `npm run typecheck`
Expected: 退出码 0，无任何错误。

- [ ] **Step 5: Commit**

```bash
git add package.json stages/05-memory-skills/demo-skills/
git commit -m "chore(stage-05): register stage:05 scripts and add demo skills"
```

---

### Task 2: 实现跨会话长期记忆存储与混合检索（`memory.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/memory.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/memory.ts`

- [ ] **Step 1: 编写失败单元测试 `stages/05-memory-skills/memory.test.ts`**

```ts
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileMemoryStore } from './memory.js';

describe('FileMemoryStore', () => {
  let memoryDir: string;

  beforeEach(async () => {
    memoryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage05-mem-'));
  });

  afterEach(async () => {
    await fs.rm(memoryDir, { recursive: true, force: true });
  });

  it('persists entries across instances and syncs human-readable MEMORY.md', async () => {
    const store1 = new FileMemoryStore(memoryDir);
    const saved = await store1.save({
      title: '回复风格偏好',
      content: '回答保持简洁，优先给可执行代码和命令，避免长篇寒暄。',
      category: 'preference',
      tags: ['Style', 'style', 'concise'],
    });
    assert.equal(saved.updated, false);
    assert.equal(saved.entry.id, 'mem-001');
    assert.deepEqual(saved.entry.tags, ['style', 'concise']);

    // 验证 MEMORY.md 自动同步渲染
    const md = await fs.readFile(path.join(memoryDir, 'MEMORY.md'), 'utf-8');
    assert.match(md, /回复风格偏好/);
    assert.match(md, /mem-001/);

    // 模拟重启进程后的全新实例加载
    const store2 = new FileMemoryStore(memoryDir);
    const list = await store2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].content, '回答保持简洁，优先给可执行代码和命令，避免长篇寒暄。');
  });

  it('updates idempotently by title and keeps monotonic IDs after delete', async () => {
    const store = new FileMemoryStore(memoryDir);
    const first = await store.save({
      title: 'Project Stack',
      content: 'TypeScript + VitePress',
      category: 'project',
      tags: ['ts'],
    });
    const second = await store.save({
      title: 'Deploy Target',
      content: 'GitHub Pages',
      category: 'project',
      tags: ['ci'],
    });
    assert.equal(first.entry.id, 'mem-001');
    assert.equal(second.entry.id, 'mem-002');

    // 同标题（忽略大小写和前后空格）原地更新，不新增条目
    const updated = await store.save({
      title: '  project stack ',
      content: 'TypeScript ESM + VitePress + Node 22',
      category: 'project',
      tags: ['ts', 'node22'],
    });
    assert.equal(updated.updated, true);
    assert.equal(updated.entry.id, 'mem-001');
    assert.equal((await store.list()).length, 2);

    // 删除 mem-001 后再新增，应分配 mem-003 而不与 mem-002 重号
    assert.equal(await store.delete('mem-001'), true);
    assert.equal(await store.delete('mem-999'), false);

    const third = await store.save({
      title: 'Error Handling Rule',
      content: 'Tool errors return strings instead of throwing',
      category: 'decision',
      tags: ['safety'],
    });
    assert.equal(third.entry.id, 'mem-003');
  });

  it('searches bilingual Chinese and English memories with weighted ranking', async () => {
    const store = new FileMemoryStore(memoryDir);
    await store.save({
      title: '数据库连接超时配置',
      content: '生产环境 PostgreSQL 连接池默认 timeout 为 5000ms。',
      category: 'project',
      tags: ['postgres', 'timeout'],
    });
    await store.save({
      title: '代码注释规范',
      content: '复杂算法需要补充中文注释，提及 timeout 场景要说明单位。',
      category: 'preference',
      tags: ['style'],
    });
    await store.save({
      title: 'MCP 传输协议决策',
      content: '本地工具统一采用 stdio JSON-RPC 2.0 传输。',
      category: 'decision',
      tags: ['mcp', 'protocol'],
    });

    // 中文查询命中数据库配置
    const zhHits = await store.search('数据库超时');
    assert.ok(zhHits.length >= 1);
    assert.equal(zhHits[0].entry.title, '数据库连接超时配置');

    // 英文标签/标题权重高于正文
    const enHits = await store.search('timeout');
    assert.equal(enHits.length, 2);
    assert.equal(enHits[0].entry.title, '数据库连接超时配置');

    // 仅按 category 过滤（空 query）
    const decisions = await store.search('', { category: 'decision' });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].entry.title, 'MCP 传输协议决策');
  });

  it('builds compact index prompt without dumping full content bodies', async () => {
    const store = new FileMemoryStore(memoryDir);
    await store.save({
      title: '安全审批原则',
      content: 'VERY_LONG_SECRET_BODY_SHOULD_NOT_BE_IN_INDEX',
      category: 'decision',
      tags: ['hitl', 'safety'],
    });

    const prompt = await store.buildIndexPrompt();
    assert.match(prompt, /\[mem-001\] \(decision\) 安全审批原则 \[hitl, safety\]/);
    assert.doesNotMatch(prompt, /VERY_LONG_SECRET_BODY_SHOULD_NOT_BE_IN_INDEX/);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/05-memory-skills/memory.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./memory.js`）。

- [ ] **Step 3: 实现 `stages/05-memory-skills/memory.ts`**

保留 `#region memory-store` 与 `#region memory-search` 供 VitePress 引用：

```ts
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type MemoryCategory = 'preference' | 'project' | 'decision' | 'fact';

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'preference',
  'project',
  'decision',
  'fact',
] as const;

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveMemoryInput {
  title: string;
  content: string;
  category: MemoryCategory;
  tags?: string[];
}

export interface MemorySearchResult {
  entry: MemoryEntry;
  score: number;
}

// #region memory-search
/**
 * 零依赖中英文混合分词器：
 * - 英文/数字按连续词元切分（小写）
 * - 中文（CJK）无空格分隔，切分为连续 2-gram（单字查询保留单字）
 */
export function tokenizeQuery(text: string): string[] {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return [];

  const tokens = new Set<string>();

  for (const match of normalized.matchAll(/[a-z0-9_-]+/g)) {
    tokens.add(match[0]);
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = match[0];
    if (seq.length === 1) {
      tokens.add(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i++) {
        tokens.add(seq.slice(i, i + 2));
      }
    }
  }

  return Array.from(tokens);
}

function scoreEntry(entry: MemoryEntry, rawQuery: string, tokens: string[]): number {
  const queryLower = rawQuery.trim().toLowerCase();
  const titleLower = entry.title.toLowerCase();
  const tagsLower = entry.tags.map((t) => t.toLowerCase());
  const contentLower = entry.content.toLowerCase();

  let score = 0;

  if (queryLower.length >= 2) {
    if (titleLower.includes(queryLower)) score += 6;
    if (tagsLower.some((t) => t === queryLower || t.includes(queryLower))) score += 5;
    if (contentLower.includes(queryLower)) score += 2;
  }

  for (const tok of tokens) {
    if (titleLower.includes(tok)) score += 3;
    if (tagsLower.some((t) => t.includes(tok))) score += 2.5;
    if (contentLower.includes(tok)) score += 1;
  }

  return score;
}
// #endregion memory-search

// #region memory-store
function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned) seen.add(cleaned);
  }
  return Array.from(seen);
}

function nextMemoryId(entries: MemoryEntry[]): string {
  let maxNum = 0;
  for (const e of entries) {
    const m = /^mem-(\d+)$/.exec(e.id);
    if (m) {
      const n = Number(m[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `mem-${String(maxNum + 1).padStart(3, '0')}`;
}

function renderMarkdownView(entries: MemoryEntry[]): string {
  const lines: string[] = [
    '# Agent Long-Term Memory',
    '',
    '> 由 FileMemoryStore 自动同步生成的只读可读视图（真相源为同目录 `memories.json`）。',
    '',
  ];

  if (entries.length === 0) {
    lines.push('_暂无长期记忆条目。_', '');
    return lines.join('\n');
  }

  for (const category of MEMORY_CATEGORIES) {
    const group = entries.filter((e) => e.category === category);
    if (group.length === 0) continue;
    lines.push(`## ${category}`, '');
    for (const e of group) {
      const tagText = e.tags.length > 0 ? ` \`${e.tags.join('`, `')}\`` : '';
      lines.push(`- **${e.title}** (${e.id})${tagText}`);
      lines.push(`  - ${e.content.replace(/\n+/g, '\n  - ')}`);
      lines.push(`  - _updated: ${e.updatedAt}_`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export class FileMemoryStore {
  private readonly jsonPath: string;
  private readonly mdPath: string;

  constructor(public readonly memoryDir: string) {
    this.jsonPath = path.join(memoryDir, 'memories.json');
    this.mdPath = path.join(memoryDir, 'MEMORY.md');
  }

  private async readAll(): Promise<MemoryEntry[]> {
    try {
      const raw = await fs.readFile(this.jsonPath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as MemoryEntry[]) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  private async writeAll(entries: MemoryEntry[]): Promise<void> {
    await fs.mkdir(this.memoryDir, { recursive: true });
    // 原子写入 JSON 真相源，避免进程异常写坏记忆文件
    const tmpJson = `${this.jsonPath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpJson, `${JSON.stringify(entries, null, 2)}\n`, 'utf-8');
    await fs.rename(tmpJson, this.jsonPath);

    // 同步渲染人类可读的 MEMORY.md 视图
    const tmpMd = `${this.mdPath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpMd, renderMarkdownView(entries), 'utf-8');
    await fs.rename(tmpMd, this.mdPath);
  }

  async list(): Promise<MemoryEntry[]> {
    const entries = await this.readAll();
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(input: SaveMemoryInput): Promise<{ entry: MemoryEntry; updated: boolean }> {
    const entries = await this.readAll();
    const title = input.title.trim();
    const content = input.content.trim();
    const tags = normalizeTags(input.tags);
    const now = new Date().toISOString();

    const existing = entries.find((e) => e.title.toLowerCase() === title.toLowerCase());
    if (existing) {
      existing.title = title;
      existing.content = content;
      existing.category = input.category;
      existing.tags = tags;
      existing.updatedAt = now;
      await this.writeAll(entries);
      return { entry: existing, updated: true };
    }

    const entry: MemoryEntry = {
      id: nextMemoryId(entries),
      category: input.category,
      title,
      content,
      tags,
      createdAt: now,
      updatedAt: now,
    };
    entries.push(entry);
    await this.writeAll(entries);
    return { entry, updated: false };
  }

  async delete(id: string): Promise<boolean> {
    const entries = await this.readAll();
    const filtered = entries.filter((e) => e.id !== id.trim());
    if (filtered.length === entries.length) return false;
    await this.writeAll(filtered);
    return true;
  }

  async search(
    query: string,
    options?: { category?: MemoryCategory; limit?: number },
  ): Promise<MemorySearchResult[]> {
    const limit = Math.max(1, Math.min(options?.limit ?? 5, 20));
    let entries = await this.readAll();
    if (options?.category) {
      entries = entries.filter((e) => e.category === options.category);
    }

    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) {
      return entries
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((entry) => ({ entry, score: 1 }));
    }

    return entries
      .map((entry) => ({ entry, score: scoreEntry(entry, query, tokens) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt),
      )
      .slice(0, limit);
  }

  /**
   * 构建启动期注入 System Prompt 的紧凑长期记忆目录（不展开正文，护 Prompt Cache、省 Token）。
   */
  async buildIndexPrompt(maxEntries = 20): Promise<string> {
    const entries = (await this.list()).slice(0, maxEntries);
    if (entries.length === 0) {
      return '## 长期记忆目录\n（当前暂无已保存的长期记忆。当用户透露跨会话偏好、项目规范或重要决策时，请主动调用 memory_save 沉淀。）';
    }

    const lines = entries.map((e) => {
      const tagPart = e.tags.length > 0 ? ` [${e.tags.join(', ')}]` : '';
      return `- [${e.id}] (${e.category}) ${e.title}${tagPart}`;
    });

    return [
      '## 长期记忆目录（仅索引，不含正文）',
      '以下为跨会话沉淀的长期记忆标题；当回答需要其中的具体细节时，请调用 `memory_search` 按需读取：',
      ...lines,
    ].join('\n');
  }
}
// #endregion memory-store
```

- [ ] **Step 4: 运行测试并验证类型检查**

Run: `npx tsx --test stages/05-memory-skills/memory.test.ts && npm run typecheck`
Expected: 所有用例 PASS，0 failures，`tsc --noEmit` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add stages/05-memory-skills/memory.ts stages/05-memory-skills/memory.test.ts
git commit -m "feat(stage-05): implement FileMemoryStore with MEMORY.md view and bilingual search"
```

---

### Task 3: 实现渐进式能力加载器（`skills.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/skills.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/skills.ts`

- [ ] **Step 1: 编写失败单元测试 `stages/05-memory-skills/skills.test.ts`**

```ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseSkillFrontmatter, SkillRegistry } from './skills.js';

describe('SkillRegistry', () => {
  let skillsDir: string;

  before(async () => {
    skillsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage05-skills-'));

    await fs.mkdir(path.join(skillsDir, 'alpha-review'), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, 'alpha-review', 'SKILL.md'),
      [
        '---',
        'name: alpha-review',
        'description: "代码审查专家手册"',
        '---',
        '',
        '# Alpha Review Manual',
        'BODY_SECRET_TOKEN_ALPHA',
      ].join('\n'),
      'utf-8',
    );

    // 缺少 description 的无效技能文件应被优雅跳过
    await fs.mkdir(path.join(skillsDir, 'broken-skill'), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, 'broken-skill', 'SKILL.md'),
      '---\nname: broken-skill\n---\nmissing description',
      'utf-8',
    );
  });

  after(async () => {
    await fs.rm(skillsDir, { recursive: true, force: true });
  });

  it('parses frontmatter with quotes and CRLF cleanly', () => {
    const parsed = parseSkillFrontmatter(
      '---\r\nname: demo\r\ndescription: \'hello: world\'\r\n---\r\n\r\n# Body\r\nLine 2',
    );
    assert.equal(parsed.name, 'demo');
    assert.equal(parsed.description, 'hello: world');
    assert.equal(parsed.body, '# Body\r\nLine 2');
  });

  it('discovers valid skills and exposes L1 catalog without leaking body', async () => {
    const registry = new SkillRegistry(skillsDir);
    const count = await registry.discover();
    assert.equal(count, 1);

    const catalog = registry.buildCatalogPrompt();
    assert.match(catalog, /alpha-review/);
    assert.match(catalog, /代码审查专家手册/);
    assert.doesNotMatch(catalog, /BODY_SECRET_TOKEN_ALPHA/);
  });

  it('loads skill body on demand (L2), deduplicates repeated loads, and supports force reload', async () => {
    const registry = new SkillRegistry(skillsDir);
    await registry.discover();

    const first = await registry.loadSkill('alpha-review');
    assert.equal(first.loaded, true);
    assert.equal(first.alreadyLoaded, false);
    assert.match(first.content, /BODY_SECRET_TOKEN_ALPHA/);
    assert.equal(registry.isLoaded('alpha-review'), true);

    // 同一会话重复加载返回紧凑提示，避免重复消耗上下文
    const second = await registry.loadSkill('alpha-review');
    assert.equal(second.loaded, true);
    assert.equal(second.alreadyLoaded, true);
    assert.doesNotMatch(second.content, /BODY_SECRET_TOKEN_ALPHA/);

    // force: true 允许强制重载
    const forced = await registry.loadSkill('alpha-review', true);
    assert.equal(forced.loaded, true);
    assert.equal(forced.alreadyLoaded, false);
    assert.match(forced.content, /BODY_SECRET_TOKEN_ALPHA/);
  });

  it('rejects unknown or traversal skill names safely', async () => {
    const registry = new SkillRegistry(skillsDir);
    await registry.discover();

    const unknown = await registry.loadSkill('../etc/passwd');
    assert.equal(unknown.loaded, false);
    assert.match(unknown.content, /未找到技能/);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/05-memory-skills/skills.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./skills.js`）。

- [ ] **Step 3: 实现 `stages/05-memory-skills/skills.ts`**

保留 `#region skill-loader` 供 VitePress 引用：

```ts
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface SkillMeta {
  name: string;
  description: string;
  filePath: string;
}

export interface LoadSkillResult {
  loaded: boolean;
  alreadyLoaded: boolean;
  name: string;
  content: string;
  chars: number;
}

const MAX_SKILL_BODY_CHARS = 8000;

// #region skill-loader
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) {
    return { body: raw.trim() };
  }

  const header = match[1];
  const body = match[2].trim();
  const fields: Record<string, string> = {};

  for (const line of header.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }

  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    body,
  };
}

/**
 * 渐进式能力加载器（Progressive Disclosure）：
 * - L1（启动期）：只扫描 SKILL.md 顶部元数据，注入极简目录到 System Prompt
 * - L2（运行时）：任务命中时由模型按需调用 load_skill 读取完整操作手册，避免上下文膨胀
 */
export class SkillRegistry {
  private readonly skills = new Map<string, SkillMeta>();
  private readonly loadedSkills = new Set<string>();

  constructor(public readonly skillsDir: string) {}

  async discover(): Promise<number> {
    this.skills.clear();
    let entries;
    try {
      entries = await fs.readdir(this.skillsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }

    const dirs = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    for (const dir of dirs) {
      const filePath = path.join(this.skillsDir, dir, 'SKILL.md');
      try {
        const raw = await fs.readFile(filePath, 'utf-8');
        const parsed = parseSkillFrontmatter(raw);
        if (!parsed.name || !parsed.description) continue;
        this.skills.set(parsed.name, {
          name: parsed.name,
          description: parsed.description,
          filePath,
        });
      } catch {
        // 忽略不含 SKILL.md 的子目录
      }
    }

    return this.skills.size;
  }

  list(): Array<SkillMeta & { loaded: boolean }> {
    return Array.from(this.skills.values()).map((meta) => ({
      ...meta,
      loaded: this.loadedSkills.has(meta.name),
    }));
  }

  isLoaded(name: string): boolean {
    return this.loadedSkills.has(name);
  }

  /**
   * L1 元数据目录：仅暴露 name + description，供启动时注入 System Prompt。
   */
  buildCatalogPrompt(): string {
    const items = Array.from(this.skills.values());
    if (items.length === 0) {
      return '## 可用技能目录\n（当前未发现任何本地技能。）';
    }

    const lines = items.map((s) => `- **${s.name}**：${s.description}`);
    return [
      '## 可用技能目录（渐进式加载）',
      '当用户请求明确命中下列某项技能的适用场景时，请先调用 `load_skill` 加载该技能的完整操作手册，再严格按照手册执行；未命中时不要加载：',
      ...lines,
    ].join('\n');
  }

  /**
   * L2 按需正文加载：只允许按已注册精确名称查找，天然防止路径穿越。
   */
  async loadSkill(name: string, force = false): Promise<LoadSkillResult> {
    const key = name.trim();
    const meta = this.skills.get(key);
    if (!meta) {
      const available = Array.from(this.skills.keys()).join(', ') || '(无)';
      return {
        loaded: false,
        alreadyLoaded: false,
        name: key,
        content: `Error: 未找到技能 "${key}"。当前可用技能：${available}`,
        chars: 0,
      };
    }

    if (this.loadedSkills.has(key) && !force) {
      const tip = `Skill "${key}" 已在当前会话加载过，请直接遵循上文已注入的操作手册执行；如需重新加载请传入 force: true。`;
      return {
        loaded: true,
        alreadyLoaded: true,
        name: key,
        content: tip,
        chars: tip.length,
      };
    }

    const raw = await fs.readFile(meta.filePath, 'utf-8');
    const { body } = parseSkillFrontmatter(raw);
    const truncated =
      body.length > MAX_SKILL_BODY_CHARS
        ? `${body.slice(0, MAX_SKILL_BODY_CHARS)}\n\n... [技能手册超出 ${MAX_SKILL_BODY_CHARS} 字符上限已截断]`
        : body;

    this.loadedSkills.add(key);
    return {
      loaded: true,
      alreadyLoaded: false,
      name: key,
      content: `# Skill: ${meta.name}\n\n${truncated}`,
      chars: truncated.length,
    };
  }
}
// #endregion skill-loader
```

- [ ] **Step 4: 运行测试并验证类型检查**

Run: `npx tsx --test stages/05-memory-skills/skills.test.ts && npm run typecheck`
Expected: 所有用例 PASS，`tsc --noEmit` 退出码 0。

- [ ] **Step 5: Commit**

```bash
git add stages/05-memory-skills/skills.ts stages/05-memory-skills/skills.test.ts
git commit -m "feat(stage-05): implement SkillRegistry with progressive L1/L2 loading"
```

---

### Task 4: 实现零依赖标准 MCP stdio Client 与本地 Demo MCP Server（`mcp.ts` + `demo-mcp-server.ts`）

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/mcp.test.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/demo-mcp-server.ts`
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/mcp.ts`

- [ ] **Step 1: 编写失败集成测试 `stages/05-memory-skills/mcp.test.ts`**

```ts
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpStdioClient, resolveDemoMcpServerCommand } from './mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoServerScript = path.join(__dirname, 'demo-mcp-server.ts');

describe('McpStdioClient + demo-mcp-server', () => {
  const activeClients: McpStdioClient[] = [];

  afterEach(async () => {
    while (activeClients.length > 0) {
      const c = activeClients.pop();
      await c?.close();
    }
  });

  it('completes initialize handshake, lists tools, and executes tools/call over stdio JSON-RPC', async () => {
    const spec = resolveDemoMcpServerCommand(demoServerScript);
    const client = new McpStdioClient({
      name: 'demo',
      command: spec.command,
      args: spec.args,
      timeoutMs: 8000,
    });
    activeClients.push(client);

    const info = await client.connect();
    assert.equal(info.name, 'stage05-demo-mcp');

    const tools = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['estimate_cost', 'lookup_glossary']);

    const glossary = await client.callTool('lookup_glossary', { term: 'MCP' });
    assert.equal(glossary.isError, false);
    assert.match(glossary.text, /Model Context Protocol/);

    const cost = await client.callTool('estimate_cost', {
      model: 'gpt-4o-mini',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      callsPerDay: 10,
    });
    assert.equal(cost.isError, false);
    assert.match(cost.text, /\$0\.7500/);
    assert.match(cost.text, /\$7\.5000/);

    // 未知工具返回可读错误而非崩溃连接
    const unknown = await client.callTool('non_existent_tool', {});
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /未知工具|Unknown tool/);
  });

  it('rejects pending calls promptly when child process exits unexpectedly', async () => {
    const client = new McpStdioClient({
      name: 'crash-server',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      timeoutMs: 5000,
    });
    activeClients.push(client);

    await assert.rejects(() => client.connect(), /退出|关闭|exited|closed/);
  });

  it('enforces per-request timeout on unresponsive server', async () => {
    const client = new McpStdioClient({
      name: 'hang-server',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 400,
    });
    activeClients.push(client);

    await assert.rejects(() => client.connect(), /超时|timeout/i);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx tsx --test stages/05-memory-skills/mcp.test.ts`
Expected: FAIL（`ERR_MODULE_NOT_FOUND` for `./mcp.js`）。

- [ ] **Step 3: 实现内置本地 Demo MCP Server `stages/05-memory-skills/demo-mcp-server.ts`**

保留 `#region mcp-demo-server` 供 VitePress 引用：

```ts
import * as readline from 'node:readline';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const GLOSSARY: Record<string, { fullName: string; definition: string; chapter: string }> = {
  mcp: {
    fullName: 'Model Context Protocol',
    definition:
      '由 Anthropic 提出的开放协议，通过 JSON-RPC 2.0（stdio / HTTP）标准化 Agent 与外部工具、数据源的发现与调用。',
    chapter: 'Stage 05（长期记忆与能力扩展）',
  },
  'progressive disclosure': {
    fullName: 'Progressive Disclosure（渐进式披露）',
    definition:
      '启动时仅注入轻量元数据目录（name + description），任务命中时再按需加载完整操作手册（SKILL.md），以节省 Token 并保护 Prompt Cache。',
    chapter: 'Stage 05（长期记忆与能力扩展）',
  },
  'prompt cache': {
    fullName: 'Prompt Caching（前缀 KV 缓存）',
    definition:
      '模型服务端缓存完全一致的提示词前缀，保持 System Prompt 静态稳定可显著降低首字延迟与输入费用。',
    chapter: 'Stage 03（上下文工程与会话持久化）',
  },
  compaction: {
    fullName: 'Context Compaction（上下文压缩）',
    definition:
      '当对话接近预算阈值时，按安全轮次边界切分早期历史并提炼结构化交接摘要，同时保留近期完整热区对话。',
    chapter: 'Stage 03（上下文工程与会话持久化）',
  },
  hitl: {
    fullName: 'Human-in-the-Loop（人工介入审批）',
    definition:
      '对具备写文件、执行命令等副作用的工具暂停执行并交由人类确认，支持将拒绝理由反馈给模型以调整方案。',
    chapter: 'Stage 04（工具系统与安全边界）',
  },
};

// 每百万 Token 单价（美元，教学示例价目表）
const MODEL_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'claude-sonnet': { input: 3.0, output: 15.0 },
};

const TOOLS = [
  {
    name: 'lookup_glossary',
    description: '查询本地 Agent 架构术语库，返回精确定义及对应教程章节（支持 MCP、HITL、Compaction 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        term: {
          type: 'string',
          description: '要查询的术语名称，例如 "MCP"、"HITL" 或 "Progressive Disclosure"',
        },
      },
      required: ['term'],
    },
  },
  {
    name: 'estimate_cost',
    description: '按内置模型价格表精确计算单次、每日与每月（30天）Token 费用（美元）。',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: '模型名称：gpt-4o-mini / gpt-4o / deepseek-chat / claude-sonnet',
        },
        inputTokens: {
          type: 'number',
          description: '单次请求的输入 Token 数',
        },
        outputTokens: {
          type: 'number',
          description: '单次请求的输出 Token 数',
        },
        callsPerDay: {
          type: 'number',
          description: '每日请求次数（可选，默认 1）',
        },
      },
      required: ['model', 'inputTokens', 'outputTokens'],
    },
  },
];

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  if (name === 'lookup_glossary') {
    const rawTerm = typeof args.term === 'string' ? args.term.trim() : '';
    if (!rawTerm) {
      return { content: [{ type: 'text', text: 'Error: 缺少参数 term' }], isError: true };
    }
    const key = rawTerm.toLowerCase();
    const hit =
      GLOSSARY[key] ??
      Object.entries(GLOSSARY).find(([k]) => k.includes(key) || key.includes(k))?.[1];
    if (!hit) {
      return {
        content: [
          {
            type: 'text',
            text: `未在术语库中找到 "${rawTerm}"。当前收录：${Object.keys(GLOSSARY).join(', ')}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `${hit.fullName}\n定义：${hit.definition}\n关联章节：${hit.chapter}`,
        },
      ],
    };
  }

  if (name === 'estimate_cost') {
    const modelName = typeof args.model === 'string' ? args.model.trim().toLowerCase() : '';
    const inputTokens = Number(args.inputTokens);
    const outputTokens = Number(args.outputTokens);
    const callsPerDay = args.callsPerDay === undefined ? 1 : Number(args.callsPerDay);

    const pricing = MODEL_PRICING_PER_1M[modelName];
    if (!pricing) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: 未知模型 "${modelName}"，可选：${Object.keys(MODEL_PRICING_PER_1M).join(', ')}`,
          },
        ],
        isError: true,
      };
    }
    if (!Number.isFinite(inputTokens) || inputTokens < 0 || !Number.isFinite(outputTokens) || outputTokens < 0) {
      return {
        content: [{ type: 'text', text: 'Error: inputTokens 与 outputTokens 必须为非负数字' }],
        isError: true,
      };
    }
    if (!Number.isFinite(callsPerDay) || callsPerDay <= 0) {
      return {
        content: [{ type: 'text', text: 'Error: callsPerDay 必须为正数' }],
        isError: true,
      };
    }

    const perCall = (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
    const perDay = perCall * callsPerDay;
    const perMonth = perDay * 30;
    return {
      content: [
        {
          type: 'text',
          text: [
            `模型：${modelName}（输入 $${pricing.input}/1M，输出 $${pricing.output}/1M）`,
            `单次成本：$${perCall.toFixed(4)}（${inputTokens} in / ${outputTokens} out）`,
            `每日成本（${callsPerDay} 次/天）：$${perDay.toFixed(4)}`,
            `月度估算（30 天）：$${perMonth.toFixed(4)}`,
          ].join('\n'),
        },
      ],
    };
  }

  return {
    content: [{ type: 'text', text: `Error: 未知工具 "${name}"` }],
    isError: true,
  };
}

// #region mcp-demo-server
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }

  // Notification（无 id）无需响应
  if (req.id === undefined) return;

  switch (req.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'stage05-demo-mcp', version: '0.1.0' },
        },
      });
      break;

    case 'ping':
      send({ jsonrpc: '2.0', id: req.id, result: {} });
      break;

    case 'tools/list':
      send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
      break;

    case 'tools/call': {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: handleToolCall(toolName, toolArgs),
      });
      break;
    }

    default:
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
  }
});
// #endregion mcp-demo-server
```

- [ ] **Step 4: 实现零依赖标准 MCP stdio Client `stages/05-memory-skills/mcp.ts`**

保留 `#region mcp-client` 供 VitePress 引用：

```ts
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

    // 延续 Stage 04 密钥隔离原则：不向外部 MCP 子进程暴露 LLM_API_KEY
    const { LLM_API_KEY: _secret, ...safeEnv } = process.env;
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd ?? process.cwd(),
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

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
          .map((item) => (item.type === 'text' && typeof item.text === 'string' ? item.text : JSON.stringify(item)))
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
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 300);
      killTimer.unref();

      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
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
          reject(new Error(`写入 MCP stdin 失败: ${err.message}`));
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

    let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // 忽略非 JSON 噪声行
      return;
    }

    if (typeof msg.id !== 'number') return;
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
  }
}
// #endregion mcp-client
```

- [ ] **Step 5: 运行全量 Stage 05 单元测试与类型检查**

Run: `npm run test:stage05 && npm run typecheck`
Expected: `memory.test.ts`、`skills.test.ts`、`mcp.test.ts` 全部 PASS，0 failures，`tsc --noEmit` 退出码 0。

- [ ] **Step 6: Commit**

```bash
git add stages/05-memory-skills/mcp.ts stages/05-memory-skills/demo-mcp-server.ts stages/05-memory-skills/mcp.test.ts
git commit -m "feat(stage-05): implement zero-dependency MCP stdio client and demo MCP server"
```

---

### Task 5: 实现 CLI 入口、统一动态工具扩展面（`index.ts`）并跑通真实端到端实测

**Files:**
- Create: `/Users/bytedance/Workspace/agent-tutorial/stages/05-memory-skills/index.ts`

- [ ] **Step 1: 编写 `stages/05-memory-skills/index.ts`**

保留 `#region system-context`、`#region dynamic-tools` 与 `#region agent-turn` 供 VitePress 引用：

```ts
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
    if (!next || next.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return { value: next, nextIdx: idx + 1 };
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
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const { $schema: _ignored, ...rest } = schema;
  return {
    type: 'object',
    properties: {},
    ...rest,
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
      const category = isValidCategory(args.category) ? args.category : undefined;
      const limit = typeof args.limit === 'number' ? args.limit : 5;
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

  // 3) 动态桥接 MCP 远端工具（命名空间 mcp_<server>__<tool>）
  if (mcpClient) {
    for (const remote of mcpTools) {
      const namespaced = `mcp_${mcpClient.name}__${remote.name}`;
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
    tools,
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

  const rl = readline.createInterface({ input, output });
  let closed = false;
  rl.on('close', () => {
    closed = true;
  });

  console.log(`Stage 05 Agent 已启动（model: ${model}）`);
  console.log(
    `长期记忆：${existingMemories.length} 条 (${opts.memoryDir}) | 技能目录：${skillCount} 个 | 工具总数：${tools.size} 个`,
  );
  console.log('内置命令：/memory 查看记忆 | /skills 查看技能 | /mcp 查看 MCP | exit 退出\n');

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
          for (const t of mcpTools) {
            console.log(`  - mcp_${mcpClient.name}__${t.name}: ${t.description ?? ''}`);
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
    rl.close();
    await mcpClient?.close();
  }
}

main().catch((err) => {
  console.error('运行失败:', err instanceof Error ? err.message : err);
  process.exit(1);
});
```

- [ ] **Step 2: 运行 `npm run typecheck && npm run test:stage05`**

Run: `npm run typecheck && npm run test:stage05`
Expected: 0 TypeScript 错误，所有单元测试全部 PASS。

- [ ] **Step 3: 真实 LLM 端到端实测（隔离临时 `--memory-dir /tmp/stage05-e2e-mem`）**

验证两段跨进程实测并采集脱敏终端输出（供 Task 6 写进 `agent-console`）：
1. **进程 1**：
   - 运行 `npm run stage:05 -- --memory-dir /tmp/stage05-e2e-mem`
   - 发送：`请记住我的长期偏好：回答优先用表格或要点呈现，我的项目代号叫 Orion。` → 观察模型调用 `memory_save`
   - 发送：`/memory` → 验证已落盘
   - 发送：`exit`
2. **进程 2（全新进程重启）**：
   - 再次运行 `npm run stage:05 -- --memory-dir /tmp/stage05-e2e-mem`（验证启动时打印 `长期记忆：1 条`）
   - 发送：`帮我回忆一下我之前存的长期偏好和项目代号` → 验证模型根据启动目录索引按需调用 `memory_search` 并答出 Orion + 表格/要点偏好
   - 发送：`帮我对这段代码做个 Code Review：function getUser(id) { return db.query("SELECT * FROM users WHERE id=" + id); }` → 验证模型按需调用 `load_skill({"name": "code-review"})` 并按手册输出 `Critical` / `Important` / `Minor` + `安全边界核查`
   - 发送：`/skills` → 验证 `code-review` 状态已变为 `[已加载]`，而 `release-notes` 仍为 `[目录]`
   - 发送：`用 MCP 工具帮我查一下 Progressive Disclosure 的定义，并算一下 gpt-4o-mini 每次 5000 输入 + 1000 输出、每天 100 次的月度成本` → 验证调用 `mcp_demo__lookup_glossary` 与 `mcp_demo__estimate_cost` 并返回精确结果
   - 发送：`exit`
3. 清理 `/tmp/stage05-e2e-mem` 并确认无僵尸进程、工作区干净。

- [ ] **Step 4: Commit**

```bash
git add stages/05-memory-skills/index.ts
git commit -m "feat(stage-05): add CLI runner integrating Memory, Skills, and MCP tools"
```

---

### Task 6: 更新 `agent-console` 语法高亮并撰写 `docs/05-memory-and-extensions/index.md`

**Files:**
- Modify: `/Users/bytedance/Workspace/agent-tutorial/docs/.vitepress/grammars/agent-console.json`
- Modify: `/Users/bytedance/Workspace/agent-tutorial/docs/05-memory-and-extensions/index.md`

- [ ] **Step 1: 更新 `docs/.vitepress/grammars/agent-console.json`**

保留 Ch01~Ch04 所有规则，补充：
- 运行时事件标签加入 `Skill`、`MCP`：`^(\\s*)(\\[(?:Compaction|熔断|Approval|Policy|Sandbox|Error|Memory|Skill|MCP|Subagent)\\])(.*)$`
- 状态键值加入 `Memory 目录`、`MCP 服务`
- 横幅匹配加入 `长期记忆：.*`
- 工具/技能列表徽章支持 `[已加载]`、`[目录]`

- [ ] **Step 2: 撰写 `docs/05-memory-and-extensions/index.md`**

严格遵循 `AGENTS.md` 7 段结构，正文保持原理导向、不提及无关第三方校验库：
1. 标题与源码索引：`> 对应源码：stages/05-memory-skills/memory.ts、skills.ts、mcp.ts、demo-mcp-server.ts、index.ts`
2. `## 在这章你会看到什么`：基于 Task 5 真实端到端两进程实录编写 `agent-console`（展示跨进程记忆召回、按需加载 `code-review` Skill 及 `/skills` 状态对比、跨进程 MCP 术语查询与精确成本计算），附 `.memory/` 与 `stages/05-memory-skills/` 简洁 ASCII 文件树。
3. `## 上一章的瓶颈是什么？`：讲清“跨会话失忆”与“能力扩展撑爆上下文”两大痛点。
4. `## 核心架构与数据流`：
   - Mermaid `flowchart TD` 展示「静态轻量目录（护 Prompt Cache）+ 动态工具按需拉取（Memory / Skills / MCP）」统一扩展架构；
   - Mermaid `sequenceDiagram` 展示标准 MCP stdio（JSON-RPC 2.0）4 步协议生命周期（`initialize` → `notifications/initialized` → `tools/list` → `tools/call`）。
5. `## 核心实现`（全部使用 VitePress `#region` 引用）：
   - **1. 短期工作记忆 vs 跨会话长期记忆**：`memory.ts#memory-store` + `memory.ts#memory-search`（原子写 + 自动 `MEMORY.md` 视图 + 同标题幂等更新 + 中英文 2-gram 混合检索 + 启动仅注索引不破缓存）。
   - **2. 渐进式能力加载（Progressive Disclosure / Skills）**：`skills.ts#skill-loader`（L1 元数据目录 vs L2 按需正文加载 + 同会话防重加载 + 精确名称查表防穿越）。
   - **3. 零依赖标准 MCP stdio 协议接入**：`mcp.ts#mcp-client` + `demo-mcp-server.ts#mcp-demo-server`（JSON-RPC 2.0 换行分帧、子进程剥离 `LLM_API_KEY`、超时与进程退出清理）。
   - **4. 统一动态工具扩展面与启动上下文装配**：`index.ts#dynamic-tools` + `index.ts#system-context` + `index.ts#agent-turn`（透明命名空间桥接 `mcp_<server>__<tool>`）。
6. `## 动手运行与实验`：给出 `npm run test:stage05` 与 3 组可复制演练命令（跨进程记忆恢复、渐进式技能对比、MCP 外部工具及 `--no-mcp` 对比）。
7. `## 本节暴露的新问题（通往 Stage 06）`：自然引出 [06. 子 Agent 调度与上下文隔离](/06-subagents/)。

- [ ] **Step 3: 全面验证**

Run:
```bash
npm run test:stage05 && npm run typecheck && npm run docs:build
```
Expected:
- 所有单元测试 PASS（0 failures）
- `tsc --noEmit` 退出码 0
- `vitepress build docs` 退出码 0，无死链接、无缺失 `#region`。

- [ ] **Step 4: Commit**

```bash
git add docs/.vitepress/grammars/agent-console.json docs/05-memory-and-extensions/index.md
git commit -m "docs(ch05): add Stage 05 memory, skills, and MCP tutorial and update grammar"
```
