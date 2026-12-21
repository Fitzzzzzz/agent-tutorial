# Stage 05：长期记忆与能力扩展 — 设计规格

- **日期**：2026-12-21
- **目标范围**：`stages/05-memory-skills/`（独立可运行最小闭环代码 + 示例 Skills + 单元测试）+ `docs/05-memory-and-extensions/index.md`（主线教程）+ `docs/.vitepress/grammars/agent-console.json`（语法高亮补充）+ `package.json`（脚本注册）
- **范围定位**：保持 `stages/05-memory-skills/` 单章自包含，不引入新 npm 依赖，聚焦讲透 **长期记忆（Memory）+ 渐进式能力加载（Skills）+ 外部工具协议（MCP）** 三大扩展机制；暂不重构提炼 `src/`（留待 Stage 06/07 统一收口）。

---

## 1. 目标与核心问题

前四个阶段解决了“单次会话内的循环推理、上下文压缩与安全工具执行”，但在长期真实使用中会遇到两堵新墙：

1. **跨会话失忆**：短期工作记忆（`messages[]`）和单次会话日志各自独立，用户偏好、项目规范、架构决策无法跨会话自动沉淀并在新会话按需召回。
2. **能力扩展撞上上下文上限**：如果把所有领域规范说明书（如代码审查清单、发布日志模板）和几十个外部系统工具从一开始就全量塞进 System Prompt，会立刻造成 Token 爆炸、注意力稀释与耦合僵化。

Stage 05 用一条统一的主线解决这两类问题：**「启动时仅注入轻量目录（护 Prompt Cache、控 Token）+ 运行时通过统一工具扩展面按需拉取（Progressive Disclosure + MCP 动态桥接）」**。

---

## 2. 架构与模块边界

```text
stages/05-memory-skills/
├── memory.ts            # FileMemoryStore：本地长期记忆存储 + MEMORY.md 视图 + 中英文关键词/标签检索
├── skills.ts            # SkillRegistry：扫描 SKILL.md Frontmatter + 渐进式披露（L1 目录 / L2 正文）
├── mcp.ts               # McpStdioClient：零依赖 JSON-RPC 2.0 over stdio 客户端
├── demo-mcp-server.ts   # 内置标准 stdio MCP Server（零外部安装，提供术语查询与成本估算工具）
├── index.ts             # 精简流式 Agent Loop + 统一动态工具分发（Memory / Skills / MCP）+ CLI 命令
├── demo-skills/
│   ├── code-review/SKILL.md
│   └── release-notes/SKILL.md
├── memory.test.ts       # 长期记忆持久化、幂等更新与中英文检索单元测试
├── skills.test.ts       # Frontmatter 解析、L1 目录与 L2 按需/防重加载单元测试
└── mcp.test.ts          # 真实拉起 demo-mcp-server.ts 的标准 MCP 协议集成测试
```

核心模块（`memory.ts`、`skills.ts`、`mcp.ts`）零 `readline` / `console` 交互耦合，均可独立单测。

---

## 3. 模块详细设计

### 3.1 `memory.ts` — 跨会话长期记忆（`FileMemoryStore`）

- **数据模型**：
  ```ts
  export type MemoryCategory = 'preference' | 'project' | 'decision' | 'fact';

  export interface MemoryEntry {
    id: string;              // 短随机/递增可读 ID，如 mem-001
    category: MemoryCategory;
    title: string;           // 唯一主题键（同类同标题覆盖更新，防重复堆积）
    content: string;         // 详细记忆正文
    tags: string[];          // 检索标签（小写规范化去重）
    createdAt: string;
    updatedAt: string;
  }
  ```
- **双文件落盘（默认目录 `.memory/`，支持 `--memory-dir` 指定）**：
  - `memories.json`：结构化真相源，写入时先写临时文件再 `fs.rename` 原子替换，防止中途异常写坏。
  - `MEMORY.md`：每次增/改/删后自动同步渲染出的人类可读 Markdown 视图（按分类分组展示标题、标签、正文与更新时间），便于用户直接查阅或审计。
- **启动期轻量索引（`buildIndexPrompt(maxEntries = 20)`）**：
  - 生成紧凑目录注入 System Prompt，每条仅占一行：`- [mem-001] (preference) 回复语言偏好 [style, language]`。
  - 告知模型：长期记忆正文未直接展开，需要细节时调用 `memory_search`，发现新的长期偏好/项目规范/关键决策时主动调用 `memory_save`。
  - 同会话内不修改 `messages[0]`，保持 Prompt Cache 前缀稳定。
- **零依赖中英文混合检索（`search(query, options?)`）**：
  - 英文/数字按 `\w+` 小写分词；中文/CJK 连续字符切分为 2-gram（单字查询保留单字）。
  - 加权打分：`title` 命中权重 `3.0`、`tags` 命中权重 `2.5`、`content` 命中权重 `1.0`；整串精确包含给予额外加分；按分数降序 + 更新时间倒序返回 Top-K（默认 5）。
  - 支持可选 `category` 过滤；当 `query` 为空且提供 `category` 时，按更新时间倒序返回该分类条目。
- **幂等保存与删除**：
  - `save({ title, content, category, tags })`：若已存在相同 `title`（忽略首尾空格与大小写），保留原 `id` 和 `createdAt` 原地更新并返回 `{ entry, updated: true }`；否则取现有最大数字编号 + 1 分配单调递增 `id`（`mem-001`, `mem-002` ...，防止删除后重号）并新增。
  - `delete(id)`：按 `id` 删除并同步刷新 `memories.json` 与 `MEMORY.md`，返回是否命中。

### 3.2 `skills.ts` — 渐进式能力加载（`SkillRegistry`）

- **标准目录约定**：扫描 `skillsDir/<subdir>/SKILL.md`（按目录名排序）。
- **零依赖 Frontmatter 解析**：
  - 解析文件顶部 `--- ... ---` 区块中的 `name` 与 `description` 字段（兼容单引号/双引号/无引号与 CRLF 换行），提取其后的完整 Markdown 正文作为 `body`。
  - 缺少 `name` 或 `description` 的无效技能文件跳过并记录诊断信息，不崩溃主流程。
- **两层渐进式披露（Progressive Disclosure）**：
  - **L1 目录层（`buildCatalogPrompt()`）**：启动时注入 System Prompt，仅包含每个 Skill 的 `name` 与一句 `description`，体量控制在几十 Token。
  - **L2 正文按需层（`loadSkill(name, force = false)`）**：
    - 仅允许从已扫描的 `Map<string, SkillMeta>` 按精确 `name` 查找（天然杜绝路径穿越）。
    - 首次加载从磁盘读取并剔除 Frontmatter 返回正文（带最大字符保护 8000 字符），标记 `loadedSkills.add(name)`。
    - 同一会话若重复调用且 `force !== true`，返回紧凑提示（`Skill "<name>" 已在当前会话加载过，请直接遵循上文已注入的操作手册；如需重载请传 force: true`），防止模型反复拉取同一长手册浪费上下文。
- **随仓附带的 2 个示例技能（`stages/05-memory-skills/demo-skills/`）**：
  - `code-review/SKILL.md`：明确 3 级问题分类（`Critical` / `Important` / `Minor`）+ 必须包含“安全边界检查”与“结论判定”的标准输出模板。
  - `release-notes/SKILL.md`：按 `Features` / `Fixes` / `Breaking Changes` / `Upgrade Notes` 分类撰写简洁发布说明的操作规范。

### 3.3 `mcp.ts` & `demo-mcp-server.ts` — 零依赖标准 MCP stdio Client 与本地 Demo Server

- **传输层与协议规范（`McpStdioClient`）**：
  - 基于 Node `child_process.spawn` 启动子进程，采用 MCP 标准 **换行分隔 JSON-RPC 2.0 over stdio**（写子进程 `stdin`，通过 `readline` 按行读 `stdout`；子进程 `stderr` 收集用于诊断，绝不混入协议解析）。
  - 子进程 `env` 显式剥离 `LLM_API_KEY`，延续 Stage 04 密钥隔离原则。
  - 完整实现 4 步协议生命周期：
    1. `connect()`：启动子进程 → 发 `initialize` 请求（`protocolVersion: '2024-11-05'`）→ 发 `notifications/initialized` 通知 → 缓存服务端 `serverInfo`。
    2. `listTools()`：发 `tools/list` 请求，返回 `McpToolDefinition[]`（`name`, `description`, `inputSchema`）。
    3. `callTool(name, args)`：发 `tools/call` 请求，将返回的 `content` 数组中 `type === 'text'` 的文本块拼接返回；若服务端返回 `isError: true` 或 JSON-RPC `error`，转换为清晰可读错误字符串返回给模型。
    4. `close()`：结束 `stdin` 并在短暂宽限（如 300ms）后终止子进程，避免残留僵尸进程。
  - **健壮性保障**：
    - 每个请求分配递增数字 `id` 与超时定时器（默认 `10000ms`），超时后清理 `pending` Map 并 reject。
    - 子进程提前退出或发生 `error` 事件时，立即 reject 所有挂起中的 `pending` 请求并清空定时器。
- **内置本地 Demo MCP Server（`demo-mcp-server.ts`）**：
  - 约 90 行标准 stdio JSON-RPC 2.0 服务端，零外部依赖，支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
  - 默认通过本地 `node_modules/.bin/tsx`（不可用时回退 `npx tsx`）拉起，零网络依赖、冷启快速。
  - 提供 2 个高区分度的外部确定性工具：
    - `lookup_glossary({ term })`：查询内置 Agent 工程术语库（覆盖 `MCP`、`Progressive Disclosure`、`Prompt Cache`、`Compaction`、`HITL`、`ReAct` 等），返回权威解释与本项目对应章节。
    - `estimate_cost({ model, inputTokens, outputTokens, callsPerDay? })`：按内置模型价格表精确计算单次、每日与每月费用（美元），展示外部确定性计算服务接入价值。

### 3.4 `index.ts` — 统一工具扩展面与 CLI 入口

- **统一工具注册与路由**：
  - 将 3 类来源的工具统一封装为 `{ name, description, parameters, execute(rawArgs) }` 并导出给 OpenAI `tools` 参数：
    - Memory 工具：`memory_save`、`memory_search`、`memory_delete`
    - Skill 工具：`load_skill`
    - MCP 动态工具：按 `mcp_<serverAlias>__<toolName>` 命名空间自动注册（例如 `mcp_demo__lookup_glossary`、`mcp_demo__estimate_cost`），桥接参数 Schema 时剥离顶层 `$schema` 字段并确保包含默认 `{ type: 'object', properties: {} }`
  - 所有工具执行均经参数校验（JSON 解析 + 必填/类型检查）与 `try/catch` 兜底，错误以可读文本返回给模型，永不打崩循环；REPL 内对 `runAgentTurn` 做异常捕获与 `messages.length` 回滚。
- **启动参数**（支持 `--flag val` 与 `--flag=val`，缺值立即报清晰错误）：
  - `--memory-dir <dir>`（默认 `.memory`）
  - `--skills-dir <dir>`（默认 `stages/05-memory-skills/demo-skills`）
  - `--mcp-cmd <command>`（可选，覆盖默认内置 Demo MCP Server，按空白拆分为 `[cmd, ...args]` 直接启动外部标准 stdio MCP Server）
  - `--no-mcp`（禁用 MCP 连接，便于对比有无 MCP 的能力差异）
- **内置斜杠命令与事件标签**：
  - `/memory`：列出当前所有长期记忆条目与落盘目录
  - `/skills`：列出所有已发现技能及其加载状态（`[目录]` / `[已加载]`）
  - `/mcp`：展示当前 MCP 连接状态、服务端信息与已桥接工具列表
  - `exit` / `quit`：优雅关闭 MCP 子进程并退出
  - 控制台标签：`[Memory]`、`[Skill]`、`[MCP]`、`[Step N Tool]`、`[Step N Result]`、`[熔断]`、`[Error]`。

---

## 4. 文档与语法高亮规范

1. **`docs/.vitepress/grammars/agent-console.json`**：
   - 补充 `[Skill]`、`[MCP]` 事件标签（已有 `[Memory]`）与 Stage 05 状态键（`Memory 目录`、`已加载技能`、`MCP 服务` 等），保留 Ch01~Ch04 所有规则。
2. **`docs/05-memory-and-extensions/index.md`**：
   - 严格遵循 `AGENTS.md` 7 段式结构：开头源码索引 → `## 在这章你会看到什么`（真实运行 `agent-console` 实录 + 磁盘/目录文件树）→ `## 上一章的瓶颈是什么？` → `## 核心架构与数据流`（Mermaid 展示 Memory / Skills 渐进披露与 MCP stdio 协议交互）→ `## 核心实现`（全部通过 `<<< @/../stages/05-memory-skills/...#region` 引用）→ `## 动手运行与实验` → `## 本节暴露的新问题（通往 Stage 06）`。
   - 正文聚焦通用 Agent 工程原理（短期 vs 长期记忆分层、Progressive Disclosure 渐进式披露、JSON-RPC 2.0 over stdio 协议与动态工具桥接），不绑定或突出无关第三方校验库名词。

---

## 5. 验证与验收标准

1. `npm run test:stage05` 全部通过：
   - `memory.test.ts`：落盘与重新加载、自动生成 `MEMORY.md`、同标题幂等更新、删除、中英文混合检索打分排序。
   - `skills.test.ts`：目录扫描、Frontmatter 解析、L1 目录生成、L2 按需加载、防重复加载与 `force: true` 重载、未知技能拒绝。
   - `mcp.test.ts`：真实拉起 `demo-mcp-server.ts` 验证 `initialize` → `tools/list` → `tools/call`（`lookup_glossary` & `estimate_cost`）、未知工具错误处理、请求超时与 `close()` 进程干净退出。
2. `npm run typecheck` 通过（0 错误）。
3. `npm run docs:build` 通过（0 错误、0 死链、全部 `#region` 正常渲染）。
4. 真实 LLM 端到端实测（隔离临时 `--memory-dir`），验证：
   - 进程 1 保存跨会话偏好 → 退出 → 进程 2 全新启动，通过启动索引 + `memory_search` 准确召回；
   - 提出代码审查请求，验证模型自主调用 `load_skill("code-review")` 并严格按手册分级格式输出；
   - 提出成本估算与术语查询，验证经 MCP stdio 跨进程调用 `mcp_demo__estimate_cost` / `mcp_demo__lookup_glossary` 返回准确结果；
   - 验收完成后清理临时记忆目录，保持工作区干净。
