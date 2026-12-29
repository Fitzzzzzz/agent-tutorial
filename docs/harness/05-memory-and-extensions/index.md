# 05. 长期记忆与能力扩展

> 对应源码：`harness/05-memory-skills/memory.ts`、`skills.ts`、`mcp.ts`、`demo-mcp-server.ts`、`index.ts`

## 在这章你会看到什么

Agent 正式突破单次会话与内置代码的边界：它能把用户偏好和项目约定沉淀为可检索的跨会话长期记忆，在启动时只加载极简的技能元数据目录、命中任务时再按需读取完整操作手册（Progressive Disclosure），还能在启动期通过标准 MCP stdio 协议零依赖连接外部独立进程，动态挂载远端工具参与推理。

```agent-console
# ---------- 进程 1：沉淀跨会话长期记忆 ----------
$ npm run harness:05 -- --memory-dir /tmp/stage05-e2e-mem
[MCP] 已连接 stage05-demo-mcp@0.1.0，动态挂载 2 个工具：lookup_glossary, estimate_cost
Stage 05 Agent 已启动（model: deepseek-flash）
长期记忆：0 条 (/tmp/stage05-e2e-mem) | 技能目录：2 个 | 工具总数：6 个
内置命令：/memory 查看记忆 | /skills 查看技能 | /mcp 查看 MCP | exit 退出

You > 请记住我的长期偏好：回答优先用要点呈现，我的项目代号叫 Orion。
  [Step 1 Tool] memory_save({"title": "回答格式偏好：优先用要点呈现", "content": "用户要求回答优先使用要点形式呈现...", "category": "preference", "tags": ["格式偏好", "要点"]})
  [Memory] 已保存 mem-001 (preference) "回答格式偏好：优先用要点呈现"
  [Step 1 Result] 已保存长期记忆 mem-001：回答格式偏好：优先用要点呈现
  [Step 1 Tool] memory_save({"title": "项目代号：Orion", "content": "用户当前项目代号为 Orion。", "category": "project", "tags": ["Orion", "项目代号"]})
  [Memory] 已保存 mem-002 (project) "项目代号：Orion"
  [Step 1 Result] 已保存长期记忆 mem-002：项目代号：Orion
Agent > 已记住，后续会话会生效：
- mem-001（偏好）：回答优先用要点呈现
- mem-002（项目）：项目代号 Orion

You > exit

# ---------- 进程 2：全新启动，验证跨会话召回 + 渐进式 Skill + MCP 扩展 ----------
$ npm run harness:05 -- --memory-dir /tmp/stage05-e2e-mem
[MCP] 已连接 stage05-demo-mcp@0.1.0，动态挂载 2 个工具：lookup_glossary, estimate_cost
Stage 05 Agent 已启动（model: deepseek-flash）
长期记忆：2 条 (/tmp/stage05-e2e-mem) | 技能目录：2 个 | 工具总数：6 个

You > 帮我回忆一下我之前存的长期偏好和项目代号
  [Step 1 Tool] memory_search({"query": "偏好 回答格式", "category": "preference"})
  [Memory] 检索 "偏好 回答格式" 命中 1 条
  [Step 1 Tool] memory_search({"query": "项目代号 Orion", "category": "project"})
  [Memory] 检索 "项目代号 Orion" 命中 1 条
Agent > 已检索到 2 条相关长期记忆：
- 偏好（mem-001）：回答优先用要点呈现
- 项目（mem-002）：当前项目代号 Orion

You > 帮我对这段代码做个 Code Review：function getUser(id) { return db.query("SELECT * FROM users WHERE id=" + id); }
  [Step 1 Tool] load_skill({"name": "code-review"})
  [Skill] 按需加载技能 "code-review"（369 字符）
  [Step 1 Result] # Skill: code-review # 代码审查（Code Review）操作手册 ...
Agent > 摘要判定：Changes Requested（存在高危 SQL 注入漏洞）
- Critical：参数拼接存在 SQL 注入，需改为参数化查询
- Important：缺少 id 类型校验、避免 SELECT *、补全错误处理
- 安全边界核查：输入校验缺失，SQL 注入防护为 Fail-Open

You > /skills
  - code-review    [已加载] 当用户要求对代码片段、PR 改动或模块设计做专业代码审查（Code Review）时加载此技能。
  - release-notes  [目录]  当用户要求基于改动清单、提交历史或版本说明撰写规范的 Release Notes（发布日志）时加载此技能。

You > 用 MCP 工具帮我查一下 Progressive Disclosure 的定义，并算一下 gpt-4o-mini 每次 5000 输入 + 1000 输出、每天 100 次的月度成本
  [Step 1 Tool] mcp_demo__lookup_glossary({"term": "Progressive Disclosure"})
  [MCP] 跨进程调用 demo.lookup_glossary
  [Step 1 Result] Progressive Disclosure（渐进式披露） 定义：启动时仅注入轻量元数据目录...
  [Step 1 Tool] mcp_demo__estimate_cost({"model": "gpt-4o-mini", "inputTokens": 5000, "outputTokens": 1000, "callsPerDay": 100})
  [MCP] 跨进程调用 demo.estimate_cost
  [Step 1 Result] 模型：gpt-4o-mini 单次成本：$0.0014 每日成本（100 次/天）：$0.1350 月度估算（30 天）：$4.0500
Agent > 已通过 MCP 工具查得：
- Progressive Disclosure：启动仅注轻量元数据目录，命中时按需加载完整操作手册，节省 Token 并保护 Prompt Cache
- gpt-4o-mini 成本估算：单次 $0.0014 / 每日 $0.1350 / 月度（30 天）$4.0500

You > /mcp
  MCP 服务: stage05-demo-mcp@0.1.0
  - mcp_demo__lookup_glossary: 查询本地 Agent 架构术语库，返回精确定义及对应教程章节（支持 MCP、HITL、Compaction 等）。
  - mcp_demo__estimate_cost: 按内置模型价格表精确计算单次、每日与每月（30天）Token 费用（美元）。
```

磁盘记忆产物与本章源码目录结构：

```text
.memory/                                 # 跨会话长期记忆落盘目录（可用 --memory-dir 覆写）
├── memories.json                        # 结构化真相源（原子写入）
└── MEMORY.md                            # 自动同步的人类可读 Markdown 视图

harness/05-memory-skills/
├── memory.ts                            # 长期记忆存储（双文件投影、写锁与中英文检索）
├── skills.ts                            # 渐进式能力加载器（L1 元数据目录 + L2 按需正文）
├── mcp.ts                               # 零依赖标准 MCP stdio 客户端（JSON-RPC 2.0）
├── demo-mcp-server.ts                   # 教学用独立 MCP Server（术语查询与成本估算）
├── demo-skills/
│   ├── code-review/SKILL.md             # 代码审查操作手册技能
│   └── release-notes/SKILL.md           # 发布日志撰写操作手册技能
├── index.ts                             # 统一工具扩展面、静态上下文装配与 Agent 主循环
└── *.test.ts                            # 覆盖 Memory、Skills 与 MCP 协议边界的单元测试
```

## 上一章的瓶颈是什么？

经过前四个阶段，Agent 已经拥有了多步推理、会话续传与纵深安全防线。但把它当作日常长期协作的工程伙伴使用时，很快会撞上两堵本质不同的墙：

1. **跨会话失忆：会话恢复不等于长期记忆**
   Stage 03 的 `.sessions/*.jsonl` 解决的是“单条任务中断后接着做”，保存的是某一次对话的原始工作轨迹（Working Memory）。一旦开启新会话处理另一项任务，你在之前会话里反复交代的个人偏好（如“回答优先用要点呈现”）、项目背景（如“当前项目代号 Orion”）以及关键架构决策都会彻底消失。我们需要把“易逝的工作记忆”、“归档的会话日志”与“可跨会话复用的长期记忆”明确分层。
2. **能力扩展撞上上下文窗口与 Prompt Cache 天花板**
   当团队不断往 Agent 里加能力——代码审查规范、发布日志模板、数据库排查手册、十几个外部服务的工具定义——最直觉的做法是把所有说明书和工具 Schema 在启动时全部塞进 System Prompt。结果往往适得其反：首轮请求还没开始干活就烧掉上万 Token，大量无关规则稀释了模型注意力，而且只要有一份技能文档更新或临时增删记忆内容，就会击穿整个 System Prompt 的 Prompt Cache 前缀，导致成本和延迟双双飙升。

本章的核心设计思想，是用一条统一原则同时化解这两个矛盾：**启动期只注入极轻量的静态目录（Catalog / Index），运行期按需拉取正文与远端能力（On-Demand Pull）**。

## 核心架构与数据流

长期记忆、渐进式技能（Skills）与外部 MCP 工具看似是三块独立功能，在上下文工程视角下却遵循完全一致的「静态轻量目录 + 动态按需拉取」架构：

```mermaid
flowchart TD
  Start["启动 Agent 进程"] --> InitMem["扫描 .memory/memories.json (生成紧凑标题索引)"]
  Start --> InitSkill["扫描 demo-skills/*/SKILL.md (仅解析 Frontmatter L1 元数据)"]
  Start --> InitMcp["拉起 MCP Server 子进程 (initialize + tools/list)"]

  InitMem --> Sys["装配静态 System Prompt (仅含轻量索引与目录，保护 Prompt Cache)"]
  InitSkill --> Sys
  InitMcp --> Reg["构建统一工具路由表 (Memory + load_skill + mcp_server__tool)"]

  Sys --> Loop["Agent Loop: 携带 messages 与统一工具清单请求 LLM"]
  Reg --> Loop

  Loop --> Dispatch{"LLM 发起 tool_call"}
  Dispatch -- "memory_save / memory_search / memory_delete" --> MemOp["读写原子 JSON 真相源 + 同步 MEMORY.md"]
  Dispatch -- "load_skill(name)" --> SkillOp["L2 按需读取 SKILL.md 完整操作手册 (会话级去重)"]
  Dispatch -- "mcp_demo__*" --> McpOp["通过 stdio JSON-RPC 2.0 跨进程调用外部 MCP Server"]

  MemOp --> Result["封装 role: 'tool' 返回当前上下文"]
  SkillOp --> Result
  McpOp --> Result
  Result --> Loop
```

其中，Agent 进程与外部 MCP Server 之间通过标准 `stdin` / `stdout` 进行换行分隔的 JSON-RPC 2.0 通信，完整生命周期包含握手初始化、能力发现、工具调用与优雅退出四个阶段：

```mermaid
sequenceDiagram
  participant Host as Agent Host (McpStdioClient)
  participant Server as MCP Server 子进程 (stdio)

  Host->>Server: spawn 子进程 (剥离 LLM_API_KEY 等敏感环境变量)
  Host->>Server: Request #1 initialize (protocolVersion, clientInfo)
  Server-->>Host: Response #1 serverInfo, capabilities
  Host->>Server: Notification (无 id) notifications/initialized

  Host->>Server: Request #2 tools/list
  Server-->>Host: Response #2 tools[] (name, description, inputSchema)
  Note over Host: 动态注册为 mcp_server__tool

  loop 运行期按需调用
    Host->>Server: Request #N tools/call (name, arguments)
    Server-->>Host: Response #N content[] + isError
  end

  Host->>Server: close() 关闭 stdin + SIGTERM (超时 SIGKILL 兜底)
```

## 核心实现

### 1. 短期工作记忆 vs 跨会话长期记忆

在生产级 Agent 设计中，通常需要将记忆明确划分为三层：

| 记忆层次 | 存储载体 | 生命周期 | 典型内容 |
| :--- | :--- | :--- | :--- |
| **短期工作记忆** | 内存 `messages[]` | 单次运行 / 压缩窗口内 | 当前对话轮次、刚读取的工具结果 |
| **会话轨迹日志** | `.sessions/<id>.jsonl` | 单条会话（支持 `--resume`） | 某次任务的完整历史与压缩检查点 |
| **跨会话长期记忆** | `.memory/memories.json` + `MEMORY.md` | 跨会话、跨进程长期生效 | 用户偏好、项目代号与规范、架构决策 |

`FileMemoryStore` 在本地存储层重点解决了四个工程问题：

- **双文件投影与原子写入**：`memories.json` 是机器读写的唯一真相源，写入时先落盘到同目录临时文件再 `fs.rename` 原子替换，防止进程异常退出写坏文件；每次变更后自动同步渲染一份人类友好的 `MEMORY.md` 视图，方便开发者随时肉眼核查或纳入审计。
- **串行写锁（`withWriteLock`）**：当模型在单轮里并行发起多次 `memory_save`（例如开篇实录中同时保存 `mem-001` 与 `mem-002`）时，写队列把并发写操作串行化，避免“读-改-写”竞态互相覆盖。
- **按标题幂等更新 + 单调递增 ID**：相同 `title`（忽略大小写）再次保存时原地更新内容与时间戳，避免重复条目泛滥；新建条目通过扫描历史最大编号生成单调递增的 `mem-001`、`mem-002`，即使中间删除过旧条目也绝不复用旧 ID。
- **启动期轻量索引（`buildIndexPrompt`）**：启动时只把最近条目的 `[id] (category) title [tags]` 拼成紧凑目录放进 System Prompt，**不展开长正文**；需要细节时再由模型主动调用 `memory_search` 拉取，兼顾召回率与上下文预算。

长期记忆存储、双文件投影与紧凑索引构建实现：

<<< @/../harness/05-memory-skills/memory.ts#memory-store

为了在零外部向量库依赖的前提下获得可靠的中英文检索效果，`tokenizeQuery` 与 `scoreEntry` 采用了轻量的**中英文混合分词 + 字段加权打分**方案：

- **英文与数字**：按连续字母/数字词元切分并统一小写；
- **中文（CJK）**：由于中文没有空格边界，将连续汉字切分为重叠的 **2-gram**（例如 `"项目代号"` -> `["项目", "目代", "代号"]`，单字查询保留单字），无需引入重型分词词典即可稳定命中子串；
- **字段加权与时间决胜**：命中标题权重最高（完整短语 `+6` / 词元 `+3`），其次是标签（`+5` / `+2.5`），最后是正文（`+2` / `+1`）；同分时按 `updatedAt` 倒序排列，优先返回最新事实。

<<< @/../harness/05-memory-skills/memory.ts#memory-search

### 2. 渐进式能力加载（Progressive Disclosure / Skills）

面对不断增长的领域规范与 SOP，**Progressive Disclosure（渐进式披露）** 将技能拆分为两个加载层级：

- **L1（启动期元数据目录）**：`SkillRegistry.discover()` 扫描技能目录下的 `*/SKILL.md`，只解析顶部 YAML Frontmatter 中的 `name` 与 `description`，拼成几行极简目录注入 System Prompt。哪怕仓库里有几十项技能，启动开销也只有几百 Token。
- **L2（运行期按需正文加载）**：只有当用户请求明确命中某项技能的适用场景时，模型才调用 `load_skill({ name })` 读取该技能的完整操作手册并严格执行。

在 `SkillRegistry` 中还内建了三道实用的工程护栏：

1. **注册表精确名称查找防路径穿越**：`loadSkill` 只在启动期扫描注册的 `Map<string, SkillMeta>` 中按精确名称查找，绝不把模型传入的 `name` 直接拼接到文件路径里，天然杜绝 `../../etc/passwd` 类路径穿越攻击。
2. **会话级去重与显式重载**：记录当前会话已加载过的技能集合 `loadedSkills`，重复调用时直接返回轻量提示避免把同一份几千字手册反复塞进 `messages`；若确实在会话期间编辑了技能文件，可传入 `force: true` 强制重新读取。
3. **正文体积上限保护**：单份技能手册超过 `MAX_SKILL_BODY_CHARS`（8000 字符）自动截断并给出提示，防止误放入超长文档撑爆上下文。

<<< @/../harness/05-memory-skills/skills.ts#skill-loader

### 3. 零依赖标准 MCP stdio 协议接入

Model Context Protocol（MCP）听起来很宏大，但剥开框架外衣，它最常用的 **stdio 传输层** 本质上极其克制：**宿主进程 `spawn` 一个外部子进程，双方通过 `stdin` / `stdout` 按行收发 JSON-RPC 2.0 消息**（`stderr` 保留给诊断日志，绝不污染协议流）。

用原生 Node.js `child_process` + `readline` 手写一个标准 `McpStdioClient`，既能彻底看懂协议底层，又能直接对接生态里任意标准 stdio MCP Server。实现中需要重点处理四类边界问题：

- **子进程环境变量脱敏**：延续 Stage 04 的密钥隔离底线，拉起第三方 MCP 子进程前从继承环境中剥离 `LLM_API_KEY` 及匹配 `*(API_KEY|SECRET|TOKEN|PASSWORD)` 的敏感变量，避免外部进程意外泄露凭证。
- **逐请求超时与崩溃清理**：每个发出请求都在 `pending` 表中绑定独立定时器；一旦请求超时、子进程启动失败（如 `ENOENT`）或中途崩溃退出，立即清理句柄并统一 reject 所有挂起中的 Promise（附带末尾 `stderr` 线索），绝不让主循环永久卡死。
- **隔离服务端主动消息防止 `id` 碰撞**：JSON-RPC 2.0 允许服务端使用自己的递增编号向客户端发起请求。`handleLine` 明确忽略携带 `method` 字段的服务端请求/通知，只将纯响应（无 `method` 且含 `result`/`error`）匹配回客户端 `pending` 表，彻底消除编号碰撞隐患。
- **优雅关闭回收子进程**：`close()` 先关闭 `stdin` 并发送 `SIGTERM` 让子进程体面收尾；若 300ms 内未退出则升级 `SIGKILL` 兜底，并给定时器调用 `.unref()`，确保宿主进程正常退出时不会残留僵尸进程或阻塞事件循环。

<<< @/../harness/05-memory-skills/mcp.ts#mcp-client

为了做到离线可跑、零第三方服务依赖，本章同时附带了一个极简标准 MCP Server（`demo-mcp-server.ts`），提供 `lookup_glossary`（术语库查询）与 `estimate_cost`（按内置价目表精确算费）两个工具，完整响应 `initialize`、`ping`、`tools/list`、`tools/call`，并在收到无 `id` 的 Notification 时保持静默、遇到管道断开（`EPIPE`）时安静退出：

<<< @/../harness/05-memory-skills/demo-mcp-server.ts#mcp-demo-server

### 4. 统一动态工具扩展面与启动上下文装配

拿到本地记忆存储、技能注册表与 MCP 远端工具清单后，`buildUnifiedTools` 将三类来源不同的能力收敛到同一张 `Map<string, UnifiedTool>` 路由表里，对 LLM 和 Agent Loop 完全透明：

- **命名空间隔离防冲突**：外部 MCP 工具统一按 `mcp_<server>__<tool>` 格式重命名（如 `mcp_demo__estimate_cost`），即使未来同时挂载多个外部 MCP Server 且各自暴露了同名工具（如 `search`），也不会互相覆盖。
- **Schema 兼容清洗（`sanitizeJsonSchema`）**：不同 MCP Server 返回的 `inputSchema` 可能附带顶层 `$schema` 元字段或缺失 `properties`，在暴露给 OpenAI 兼容协议前统一剥离 `$schema` 并补齐 `type: "object"` 与 `properties`，提高跨模型网关兼容性。

<<< @/../harness/05-memory-skills/index.ts#dynamic-tools

启动期的 System Prompt 装配同样恪守 Prompt Cache 友好原则：`buildSystemPrompt` 只把轻量记忆标题索引、技能 L1 元数据目录和 MCP 简短使用指引写入 `messages[0]`，在整场会话过程中保持前缀稳定不变，把高频变动的检索结果、完整技能正文与 MCP 返回值全部留到对话流里的 `role: "tool"` 消息中按需追加。

<<< @/../harness/05-memory-skills/index.ts#system-context

最后在主循环 `runAgentTurn` 与 `executeUnifiedTool` 中，无论模型调用的是记忆工具、技能加载器还是跨进程 MCP 工具，都会经过同一套参数解析与异常捕获包装——任何非法 JSON 参数或远端执行失败都会转化为清晰可读的 `Error: ...` 文本写回 `role: "tool"`，严格保持 `tool_call_id` 配对完整，让模型能够自主纠偏或向用户如实说明。

<<< @/../harness/05-memory-skills/index.ts#agent-turn

## 动手运行与实验

先运行 Stage 05 的自动化单元测试，验证长期记忆的原子读写/并发锁/中英文打分、渐进式技能的 L1/L2 加载与去重，以及 MCP stdio 客户端与演示 Server 的完整协议交互：

```bash
npm run test:harness05
```

接下来使用隔离的 `--memory-dir /tmp/stage05-play` 目录，亲手跑通以下三个核心实验（避免污染仓库默认的 `.memory/` 目录）：

### 实验 1：跨进程长期记忆沉淀、召回与核对 `MEMORY.md`

启动进程 1：

```bash
npm run harness:05 -- --memory-dir /tmp/stage05-play
```

1. 输入：`请记住我的长期偏好：回答优先用要点呈现，我的项目代号叫 Orion。`
2. 观察终端依次调用 `memory_save` 保存两条记忆，再输入 `/memory` 核对当前记忆清单，输入 `exit` 退出。
3. 在终端直接查看自动生成的双文件落盘结果：

```bash
cat /tmp/stage05-play/MEMORY.md
```

4. 启动全新进程 2，观察启动横幅已显示 `长期记忆：2 条`，输入：`帮我回忆一下我之前存的长期偏好和项目代号` —— 验证 Agent 通过 `memory_search` 精准召回了上一进程沉淀的知识。

### 实验 2：渐进式 Skill 加载与 `/skills` 状态对比

继续在进程 2 中操作：

1. 先输入 `/skills`，确认 `code-review` 与 `release-notes` 此时都处于 `[目录]` 状态（完整手册尚未进入上下文）。
2. 输入：`帮我对这段代码做个 Code Review：function getUser(id) { return db.query("SELECT * FROM users WHERE id=" + id); }`
3. 观察模型自动触发 `load_skill({"name": "code-review"})`，加载完整手册后严格按手册结构输出严重级别与安全边界核查。
4. 再次输入 `/skills`，对比状态变化：`code-review` 变为 `[已加载]`，而未用到的 `release-notes` 依然保持 `[目录]`，真正做到按需消费 Token。

### 实验 3：MCP 外部工具动态调用、关闭与替换外部服务

1. 继续输入：`用 MCP 工具帮我查一下 Progressive Disclosure 的定义，并算一下 gpt-4o-mini 每次 5000 输入 + 1000 输出、每天 100 次的月度成本` —— 观察 `[MCP] 跨进程调用` 日志与精确计算结果，再输入 `/mcp` 查看当前挂载的远端服务及工具清单。
2. 对比关闭 MCP 的纯本地模式：

```bash
npm run harness:05 -- --memory-dir /tmp/stage05-play --no-mcp
```

3. 如果你有其他遵循标准 stdio 协议的外部 MCP Server，也可以直接通过 `--mcp-cmd` 热替换接入，无需改写任何一行 Agent 代码：

```bash
npm run harness:05 -- --memory-dir /tmp/stage05-play --mcp-cmd "npx tsx harness/05-memory-skills/demo-mcp-server.ts"
```

## 本节暴露的新问题（通往 Stage 06）

有了长期记忆、渐进式技能与 MCP 外部工具，单个 Agent 已经具备相当完整的能力版图。但当你交给它一个真正复杂的工程任务——例如“同时调研代码库里三个模块的实现细节、对比架构差异并汇总成评审报告”——单上下文循环很快会暴露出新的结构性瓶颈：

1. **单一上下文通道迅速拥堵**：探索过程中产生的几十次文件读取、搜索日志和试错片段全部堆在主对话的 `messages[]` 里，主线目标被大量中间噪声淹没，模型推理质量随之下降。
2. **串行执行效率低且职责耦合**：多条彼此独立的调研分支只能在同一循环里排队一步步跑，既无法并发加速，也难以给不同子任务施加隔离的工具权限与预算上限。

下一章 [06. 子 Agent 调度与上下文隔离](/harness/06-subagents/)，我们将引入父子 Agent 编排机制：把繁重、嘈杂的探索工作派发给拥有独立上下文窗口的子 Agent 并行执行，只将提炼后的结构化结论回传给主 Agent。
