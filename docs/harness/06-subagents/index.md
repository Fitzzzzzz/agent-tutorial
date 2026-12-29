# 06. 子 Agent 调度与上下文隔离

> 对应源码：`harness/06-subagents/tools.ts`、`runner.ts`、`orchestrator.ts`、`index.ts`

## 在这章你会看到什么

主 Agent 不再亲自读取所有长文件，而是将「创建子 Agent」本身当作一个工具（`spawn_subagent`），在同一轮内并发派发多个上下文隔离的只读子 Agent 并行探索不同模块；子 Agent 在独立上下文中消化数万字源码噪声，仅将精炼结论回传主上下文，同时支持最大深度护栏、单分支超时隔离与 `Ctrl+C` 全树级联取消。

```agent-console
$ npm run harness:06
Stage 06 Agent 已启动（model: deepseek-flash，maxDepth: 2，maxConcurrency: 3）
受限工作区：/workspace/agent-tutorial
内置命令：/roles 查看子 Agent 角色 | /stats 查看隔离统计 | exit 退出（运行中 Ctrl+C 级联取消）

You > /roles
  - researcher   [只读]   只读研究子 Agent：检索目录、定位代码与关键事实，提炼精炼要点返回主 Agent
  - reviewer     [只读]   只读审查子 Agent：聚焦代码/设计风险与边界漏洞，按严重度输出精炼审查结论
  - coordinator  [可委派] 子任务协调员：在未达最大深度前可将宽泛子课题进一步拆解委派给只读子 Agent 并汇总

You > 请并发派发 3 个 researcher 子 Agent，分别调研 harness/03-session-context、harness/04-tools-safety、harness/05-memory-skills 的核心架构设计，最后用简洁对比表格总结三章各自解决的瓶颈与关键模块。
Agent > 我会同时派发三个 researcher 子 Agent，分别调研每个阶段。
  [Step 1 Tool] spawn_subagent({"role": "researcher", "task": "调研 harness/03-session-context 目录的核心架构设计..."})
  [Subagent #1] 启动 role=researcher depth=1 task="调研 harness/03-session-context 目录的核心架构设计..."
  [Step 1 Tool] spawn_subagent({"role": "researcher", "task": "调研 harness/04-tools-safety 目录的核心架构设计..."})
  [Subagent #2] 启动 role=researcher depth=1 task="调研 harness/04-tools-safety 目录的核心架构设计..."
  [Step 1 Tool] spawn_subagent({"role": "researcher", "task": "调研 harness/05-memory-skills 目录的核心架构设计..."})
  [Subagent #3] 启动 role=researcher depth=1 task="调研 harness/05-memory-skills 目录的核心架构设计..."
  [Subagent #2] 调用 list_dir({"dirPath": "harness/04-tools-safety"})
  [Subagent #1] 调用 list_dir({"dirPath": "harness/03-session-context"})
  [Subagent #3] 调用 list_dir({"dirPath": "harness/05-memory-skills"})
  [Subagent #2] 调用 read_file({"filePath": "harness/04-tools-safety/registry.ts"})
  [Subagent #1] 调用 read_file({"filePath": "harness/03-session-context/context.ts"})
  [Subagent #3] 调用 read_file({"filePath": "harness/05-memory-skills/memory.ts"})
  [Subagent #1] 完成 (6 steps, 4.5s, 内部消化 23568 字符 -> 回传 364 字符)
  [Step 1 Result] [Subagent #1 | role=researcher | depth=1 | 6 steps | 4.5s | 内部消化 23568 字符 -> 回传 364 字符]...
  [Subagent #2] 完成 (6 steps, 22.8s, 内部消化 23757 字符 -> 回传 2643 字符)
  [Step 1 Result] [Subagent #2 | role=researcher | depth=1 | 6 steps | 22.8s | 内部消化 23757 字符 -> 回传 2643 字符]...
  [Subagent #3] 完成 (6 steps, 28.4s, 内部消化 26465 字符 -> 回传 2071 字符)
  [Step 1 Result] [Subagent #3 | role=researcher | depth=1 | 6 steps | 28.4s | 内部消化 26465 字符 -> 回传 2071 字符]...
Agent > 三章对比总览（略去展开表格）：
- 03-session-context：解决“对话装不下”（JSONL 持久化 + 预算感知安全压缩 + 静态前缀缓存）
- 04-tools-safety：解决“工具不可信”（4 步执行管道 + 路径沙箱 + Hard Deny 优先 + HITL 审批）
- 05-memory-skills：解决“经验留不下”（长期文件记忆 + L1/L2 渐进式技能加载 + MCP stdio 桥接）

You > /stats
  累计派发: 4 次（成功 4 / 超时 0 / 取消 0 / 熔断 0）
  角色分布: researcher=4, reviewer=0, coordinator=0
  内部消化: 96092 字符
  主上下文回传: 7071 字符
  上下文隔离收益: 92.6% 噪声已隔离

You > exit
```

本章源码模块组织如下：

```text
harness/06-subagents/
├── tools.ts             # 受路径沙箱与 AbortSignal 保护的只读探索工具（list_dir / read_file / grep_files）
├── runner.ts            # 主/子 Agent 复用的同构无头循环 runAgentLoop() 与并发限流池
├── orchestrator.ts      # 角色模板、工具裁剪、maxDepth 双重护栏、AbortSignal 级联与隔离统计
├── index.ts             # CLI 入口（流式/非流式双适配、Ctrl+C 级联取消、/roles /stats）
└── *.test.ts            # 基于确定性 Mock LLM 的并发、深度、超时与级联取消单元测试
```

## 上一章的瓶颈是什么？

即便已经有了上下文压缩、安全工具与长期记忆，面对「跨多个目录调研、多角度审查或大规模代码盘点」这类复杂任务时，**单一上下文 Agent** 仍会迅速撞上三堵墙：

1. **探索噪声污染主上下文**：为了回答一个对比问题，Agent 可能需要翻阅十几个文件、做七八次全文检索。如果全在主对话里执行，近十万字符的原始源码碎片会瞬间冲淡原始目标并拉高每轮 Token 费用。
2. **串行等待耗时长**：多个彼此独立的调研分支（例如同时看 Stage 03、04、05）只能一个接一个地读文件与等待模型响应，端到端耗时线性叠加。
3. **缺少可控的委派边界**：如果贸然让 Agent 自由派生子任务，却没有**角色最小权限隔离**、**最大递归深度限制**和**取消信号传播**，很容易演变成失控的无限递归，或者用户取消主任务后后台子任务仍在悄悄烧额度。

解决之道很直接：**把「派生子 Agent」本身抽象为一个工具，让主/子 Agent 共享同一套无头循环内核，但各自拥有彻底隔离的 `messages[]`、按角色与深度裁剪的工具白名单，以及贯通整棵调用树的 `AbortSignal`。**

## 核心架构与数据流

### 1. 同构递归内核与上下文隔离扇出

主 Agent 与子 Agent 跑的是同一个 `runAgentLoop()`，区别只在运行时注入的上下文与工具集。主 Agent 在同一轮发出多个 `spawn_subagent` 调用后，运行时通过并发限流池并行派发，每个子 Agent 消化完探索噪声后立刻销毁自身历史，只把精炼结论作为一条 `role: "tool"` 消息回传主上下文：

```mermaid
flowchart TD
  User["用户输入复杂跨模块任务"] --> Root["主 Agent (depth=0)<br/>runAgentLoop + 流式输出"]
  Root -->|"单轮多 tool_calls"| Pool["并发限流池 mapWithConcurrency<br/>(maxConcurrency=3, 严格保序)"]

  Pool --> S1["Subagent #1 (researcher, depth=1)<br/>独立 messages[] + 只读工具"]
  Pool --> S2["Subagent #2 (researcher, depth=1)<br/>独立 messages[] + 只读工具"]
  Pool --> S3["Subagent #3 (researcher, depth=1)<br/>独立 messages[] + 只读工具"]

  S1 -->|"消化 ~23K 原始源码 -> 仅回传 ~0.4K 结论"| Join["按原 tool_calls 顺序写回 role:tool"]
  S2 -->|"消化 ~24K 原始源码 -> 仅回传 ~2.6K 结论"| Join
  S3 -->|"消化 ~26K 原始源码 -> 仅回传 ~2.1K 结论"| Join

  Join --> Synth["主 Agent 汇总精炼结论<br/>（90%+ 探索噪声留在子上下文并已释放）"]
```

### 2. 双重深度护栏与 `AbortSignal` 级联传播

在允许嵌套委派（`coordinator`）的场景下，我们同时需要两类取消语义：**单子 Agent 超时只影响自己（故障隔离）**，而**父任务取消必须瞬时穿透整棵调用树（级联终止）**：

```mermaid
flowchart LR
  CtrlC["用户按 Ctrl+C<br/>rootController.abort()"] --> RootSig["parentSignal (depth=0)"]

  RootSig --> Any1["AbortSignal.any(parentSignal, child1Timeout)"]
  RootSig --> Any2["AbortSignal.any(parentSignal, child2Timeout)"]

  Any1 --> C1["Subagent #1 (coordinator, depth=1)<br/>未达 maxDepth -> 可见 spawn_subagent"]
  Any2 --> C2["Subagent #2 (researcher, depth=1)<br/>超时仅返回提示，不中断 #1"]

  C1 -->|"透传 child1Signal"| Any3["AbortSignal.any(child1Signal, leafTimeout)"]
  Any3 --> Leaf["Subagent #3 (depth=2 === maxDepth)<br/>自动剔除 spawn_subagent + 入口硬校验"]
```

## 核心实现

### 1. 受沙箱与 `AbortSignal` 保护的只读探索工具

子 Agent 大多执行只读调研或审查任务，授予写文件或 Shell 能力既不必要也危险。`createReadOnlyTools()` 仅暴露 `list_dir`、`read_file`（支持 1-indexed 行号切片以精准读取关键函数）与 `grep_files`（支持正则自动降级字面量搜索），所有工具均复用路径沙箱（防 `..`、前缀碰撞、软链逃逸与 `.env`/`.git` 敏感文件）并在每次 I/O 前响应 `AbortSignal`：

<<< @/../harness/06-subagents/tools.ts#readonly-tools

### 2. 并发限流池与同构无头 `runAgentLoop`

为了让多个 `tool_calls` 既能并行提速又不打爆上游 API 并发配额，`mapWithConcurrency()` 用固定数量的工作协程消费任务队列，同时保证返回数组与输入顺序严格一致（确保 `role: "tool"` 顺序与 `assistant.tool_calls` 对齐）：

<<< @/../harness/06-subagents/runner.ts#concurrency-pool

`runAgentLoop()` 是整章的核心无头内核——它不直接依赖 `OpenAI` 实例、不耦合终端打印，而是接收外部注入的 `llmCall(messages, tools, signal)` 函数。这一设计带来了三大收益：
- **主/子 Agent 完全同构**：主 Agent 注入流式 `llmCall`，子 Agent 注入非流式 `llmCall` 避免并发刷屏，其余逻辑一行不重复。
- **单分支故障隔离**：`executeOneTool()` 捕获单个工具或子 Agent 的异常并转为文本，绝不让单个失败拖垮同轮其他兄弟分支。
- **最后一步强制收口（`forceFinalSynthesis`）**：子 Agent 开启此选项后，到达 `step === maxSteps` 时不再传入工具列表，强制模型基于已采集事实输出最终总结，避免前 5 步辛辛苦苦读完源码、第 6 步又调了一次工具导致撞熔断颗粒无收。

<<< @/../harness/06-subagents/runner.ts#agent-loop

### 3. 预设角色模板与 `SubagentOrchestrator`

不同分工的子 Agent 应当遵循最小权限原则：`researcher` 和 `reviewer` 永远只读、禁止再委派；只有 `coordinator` 在尚未触及 `maxDepth` 时才获得 `spawn_subagent` 能力。

<<< @/../harness/06-subagents/orchestrator.ts#subagent-roles

`SubagentOrchestrator` 承担四项编排职责：
1. **双重深度护栏**：`buildToolsForSubagent()` 在 `currentDepth >= maxDepth` 时直接从工具列表摘除 `spawn_subagent`（能力不可见），同时 `spawn()` 入口仍做硬校验拦截越界调用。
2. **上下文隔离与回传裁剪**：为每次 `spawn()` 构造全新的 `subMessages`（绝不继承父对话历史），跑完即丢弃整个子历史，仅将裁剪至上限 3000 字符的结论与一行统计头回传主 Agent。
3. **`AbortSignal.any` 级联合成 + `finally` 定时器清理**：用可主动清理的 `AbortController + setTimeout` 替代无法主动释放的孤立定时器，通过 `AbortSignal.any([parentSignal, timeoutController.signal])` 合成子信号；中止时通过检查 `parentSignal?.aborted` 精准区分“父级级联取消”与“单子 Agent 自身超时”。
4. **隔离压缩收益统计**：累计记录 `totalInternalChars`（子上下文消化的原始工具输出总长）与 `totalReturnedChars`（真正进入主上下文的总结长度），量化上下文隔离收益。

<<< @/../harness/06-subagents/orchestrator.ts#subagent-orchestrator

### 4. CLI 生命周期日志与 `Ctrl+C` 级联取消

在 CLI 适配层，每个子 Agent 通过 `onLifecycle` 输出带缩进与序号前缀的紧凑状态行（`[Subagent #N]`），不把多路子 Agent 正文混印到主终端。更重要的是，任务执行期间按下 `Ctrl+C` 不会直接强杀进程，而是触发 `activeTurnController.abort()`，将取消信号沿 `AbortSignal.any` 瞬间传播到主循环与全部在途子 Agent，回滚本轮上下文后干净返回 `You > `：

<<< @/../harness/06-subagents/index.ts#subagent-cli

## 动手运行与实验

### 前置：运行确定性单元测试（无需消耗真实 Token）

由于 `runAgentLoop()` 与 `SubagentOrchestrator` 均支持注入确定性 Mock `llmCall`，你可以毫秒级验证并发限流、单分支超时隔离、深度双重护栏与多层 `AbortSignal` 级联取消：

```bash
npm run test:harness06
```

### 实验 1：并发派发多子 Agent 调研本仓库 + 查看隔离压缩比

```bash
npm run harness:06
```

在终端中依次执行：
1. 输入 `/roles` 查看预设角色及 `[只读]` / `[可委派]` 边界。
2. 输入跨阶段调研指令：
   `请并发派发 3 个 researcher 子 Agent，分别调研 harness/03-session-context、harness/04-tools-safety、harness/05-memory-skills 的核心架构设计，最后用对比表格总结三章各自解决的瓶颈与关键模块。`
3. 观察 Step 1 中 `#1`、`#2`、`#3` 并发交错读取文件并各自收口；完成后输入 `/stats`，查看「内部消化字符数」与「主上下文回传字符数」之间的真实隔离压缩比（通常可隔离 90% 以上的探索噪声）。

### 实验 2：体验最大递归深度护栏

```bash
# 把最大深度收紧到 1（禁止任何子 Agent 再派发孙子 Agent）
npm run harness:06 -- --max-depth 1 --max-concurrency 2
```

尝试让主 Agent 派发 `coordinator` 子 Agent 并要求它再拆分子任务，观察到达 `depth=1 === maxDepth` 时 `spawn_subagent` 已被自动剔除，子 Agent 会直接用只读工具完成并收口。

### 实验 3：任务运行中按 `Ctrl+C` 验证级联取消

发起一个需要并发调研多个目录的复杂问题，在看到多个 `[Subagent #N]` 正在并发调用工具时按下 `Ctrl+C`：观察终端打印 `[Subagent] 收到中断信号，正在向所有在途子 Agent 广播取消...`，所有在途子 Agent 立刻中止且本轮上下文自动回滚，随后仍可继续输入新问题（空闲时按 `Ctrl+C` 正常退出）。

## 本节暴露的新问题（通往 Stage 07）

到这里，我们的 Agent 已经完成了单机能力闭环：**推理循环（Ch02）→ 上下文与持久化（Ch03）→ 工具与安全边界（Ch04）→ 长期记忆、技能与 MCP（Ch05）→ 子 Agent 并发调度与隔离（Ch06）**。

但把它真正变成可复用、可上屏、可放心迭代的工程系统，还差最后三块拼图：

1. **交互层耦合仍未彻底解开**：虽然内核已高度无头化，但 `index.ts` 里仍靠回调直接 `console.log`；要同时驱动 CLI 与 Web GUI，需要一套标准的异步事件流协议（`AsyncGenerator<AgentEvent>` + SSE）。
2. **共享运行时沉淀**：前六章各自自包含以利教学，现在是时候将成熟的核心运行时提炼进 `src/`，形成真正可复用的 Mini Agent SDK。
3. **缺少可观测 Trace 与自动化回归评测**：随着 Prompt、工具、压缩与子 Agent 编排越来越复杂，必须引入结构化 Trace 日志与 `evals/` 自动化回归评测集，让每次迭代都有量化依据。

最后一章 [07. 事件流、GUI 与可观测评测](/harness/07-ui-and-observability/)，我们将完成整个工程体系的终局收口。
