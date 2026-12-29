# Stage 06：子 Agent 调度与上下文隔离 — 设计规格

- **日期**：2026-12-29
- **目标范围**：`stages/06-subagents/`（独立可运行最小闭环代码 + 确定性单元测试）+ `docs/06-subagents/index.md`（主线教程）+ `docs/.vitepress/grammars/agent-console.json`（语法高亮补充）+ `package.json`（脚本注册）
- **范围定位**：保持 `stages/06-subagents/` 单章自包含、零新增 npm 依赖，聚焦讲透 **把 `spawn_subagent` 抽象为工具、同构递归无头内核、独立上下文隔离、并发扇出限流、`maxDepth` 深度护栏与 `AbortSignal` 级联取消**；共享 `src/` SDK 提炼留待 Stage 07 统一收口。

---

## 1. 目标与核心问题

当用户提出跨多个目录或模块的复杂调研/审查任务（例如“对比 Stage 03、04、05 的上下文与安全实现差异”）时，单上下文 Agent 会遭遇三大瓶颈：

1. **探索噪声污染主上下文**：每次 `list_dir` / `grep_files` / `read_file` 返回的数千字源码片段永久滞留在主对话中，迅速稀释注意力并推高成本。
2. **串行执行耗时长**：多个相互独立的调研分支只能一步步顺序读取，白白浪费等待 I/O 和模型推理的时间。
3. **缺少可控委派边界**：如果简单允许 Agent 无限自我调用，没有角色最小权限隔离、最大递归深度护栏和父子取消信号传播，极易演变成“递归失控”或“取消父任务后僵尸子任务仍在疯狂烧 Token”。

Stage 06 通过 **同构递归内核（Unified `runAgentLoop`）+ 子 Agent 编排器（`SubagentOrchestrator`）** 完整解决上述问题。

---

## 2. 架构与模块边界

```text
stages/06-subagents/
├── tools.ts             # 受 Workspace 沙箱与 AbortSignal 保护的只读探索工具（list_dir / read_file / grep_files）
├── runner.ts            # 主/子 Agent 复用的无头递归循环 runAgentLoop() 与并发池 mapWithConcurrency()
├── orchestrator.ts      # SubagentOrchestrator：角色模板、权限裁剪、深度护栏、AbortSignal 级联传播与隔离统计
├── index.ts             # CLI 入口（OpenAI 适配、Ctrl+C 级联中断、/roles /stats 命令）
├── tools.test.ts        # 只读工具、路径沙箱、敏感路径拦截与 AbortSignal 中断单元测试
├── runner.test.ts       # 无头循环、并发限流、单分支错误隔离、步数熔断与 AbortSignal 单元测试
└── orchestrator.test.ts # 角色隔离、maxDepth 双重护栏、多层 AbortSignal 级联取消与隔离压缩统计单元测试
```

核心模块（`tools.ts`、`runner.ts`、`orchestrator.ts`）零 `readline` / `console` / OpenAI 客户端实例强耦合，通过注入 `llmCall` 函数实现 100% 确定性单元测试。

---

## 3. 模块详细设计

### 3.1 `tools.ts` — 受限只读探索工具集

- **统一工具接口**：
  ```ts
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
  ```
- **安全沙箱（复用 Stage 04 原则，自包含实现）**：
  - `resolveSafePath(workspaceRoot, targetPath)`：使用 `path.relative` 防前缀碰撞 + `fs.realpath` 展开符号链接防逃逸；大小写不敏感拦截 `.env` / `.env.*`（放行 `.env.example`）和 `.git` 内部目录。
  - 首尾保留截断 `smartTruncate`（默认 4000 字符，60% 头部 + 40% 尾部）。
- **3 个只读工具**（全部响应 `ctx.signal?.aborted`）：
  1. `list_dir({ dirPath? })`：列出工作区内指定目录（跳过 `node_modules`、`.git`、`dist`），排序并截断。
  2. `read_file({ filePath, startLine?, endLine? })`：校验 1MB 文件上限与目录拒绝；支持可选 1-indexed 行号切片读取（校验正整数且 `endLine >= startLine`，越界返回可读提示），透传 `signal` 给 `fs.readFile` 并做首尾截断。
  3. `grep_files({ pattern, dirPath?, maxMatches? })`：纯 Node.js 递归全文检索（优先按不区分大小写正则匹配，若正则语法非法则自动转义为字面字符串搜索；跳过二进制/超 512KB 文件、`node_modules`、`.git`、`dist`；最多扫描 300 个文件，默认返回前 30 条 `relPath:lineNo: text` 匹配；每扫描文件前检查 `ctx.signal?.aborted`，取消时立即中止）。

### 3.2 `runner.ts` — 同构无头递归循环与并发限流器

- **可注入的模型调用适配器（`LlmCallFn`）**：
  ```ts
  export interface LlmCallResult {
    content: string;
    toolCalls: ToolCall[];
  }

  export type LlmCallFn = (
    messages: Message[],
    tools: OpenAI.Chat.Completions.ChatCompletionTool[],
    signal?: AbortSignal,
  ) => Promise<LlmCallResult>;
  ```
- **并发限流器（`mapWithConcurrency<T, R>(items, maxConcurrency, worker)`）**：
  - 使用固定数量工作协程消费任务索引，严格保证同时在途任务数不超过 `maxConcurrency`（至少为 1）。
  - 返回结果数组与输入 `items` 顺序 100% 一致，确保写回 `messages` 时每条 `role: "tool"` 与 `assistant.tool_calls` 顺序对齐。
- **核心循环（`runAgentLoop(options)`）**：
  - 输入：`messages`、`tools: Map<string, AgentTool>`、`workspaceRoot`、`llmCall`、`maxSteps`、`maxConcurrency`（默认 3）、`signal?: AbortSignal`、`onEvent?: (event: RunnerEvent) => void`。
  - 行为：
    1. 每步开始检查 `signal?.aborted`，若已取消则立即返回 `{ status: 'aborted', content: '', steps, toolCallCount, internalToolOutputChars }`。
    2. 调用 `llmCall(messages, openAITools, signal)`；若因 `signal?.aborted` 或 `AbortError` 抛错，规范化返回 `status: 'aborted'`（非取消类网络错误继续向上抛出，交由调用方回滚）。
    3. 无 `toolCalls` 时追加 `assistant` 消息并返回 `{ status: 'completed', content, ... }`。
    4. 有多个 `toolCalls` 时通过 `mapWithConcurrency` 并发执行：
       - 每条工具调用独立校验 JSON 对象参数并 `try/catch` 兜底（不因单个工具失败导致 `Promise.all` 中断其他兄弟任务）。
       - 若执行期间 `signal?.aborted` 为真，立即返回 `status: 'aborted'`，不再继续追加半截消息或发起下一步 LLM 请求。
       - 累加 `internalToolOutputChars += result.length`，用于量化子 Agent 内部消化的原始上下文规模。
    5. 达到 `maxSteps` 仍未收口时返回 `{ status: 'max_steps', content, ... }`。

### 3.3 `orchestrator.ts` — 子 Agent 编排器（`SubagentOrchestrator`）

- **预设角色模板（`SUBAGENT_ROLES`）**：
  | 角色 | 允许工具 | 允许再派发 (`allowDelegate`) | 默认 `maxSteps` | 系统提示词定位 |
  | :--- | :--- | :--- | :--- | :--- |
  | `researcher` | `list_dir`, `read_file`, `grep_files` | `false` | `6` | 只读代码与资料调研员：快速检索定位事实，返回带文件路径依据的精炼要点 |
  | `reviewer` | `list_dir`, `read_file`, `grep_files` | `false` | `5` | 只读代码审查员：聚焦风险与边界缺陷，按 Critical/Important/Minor 给出精炼结论 |
  | `coordinator` | `list_dir`, `read_file`, `grep_files` + (`spawn_subagent` 当 `depth < maxDepth`) | `true` | `6` | 子任务协调员：可将宽泛问题拆给只读子 Agent 并行探索并汇总 |

- **双重深度护栏（`maxDepth`，默认 `2`，范围 `1..3`）**：
  - 主 Agent 运行在 `depth = 0`，可调用 `spawn_subagent` 创建 `depth = 1` 子 Agent。
  - 当子 Agent 为 `coordinator` 且 `depth < maxDepth` 时，才在其工具集中注入 `spawn_subagent`（此时创建的孙子 Agent 在 `depth = 2 === maxDepth`，工具集中自动剔除 `spawn_subagent`）。
  - `spawn()` 方法入口仍做硬校验：若 `nextDepth > this.maxDepth` 或当前角色不允许委派，直接返回错误字符串拒绝执行。

- **`AbortSignal` 级联合成与故障隔离**：
  - `timeoutMs` 默认 `45000`（参数范围 `1000..120000`）。
  - 构造子信号：
    - `timeoutSignal = AbortSignal.timeout(timeoutMs)`
    - `childSignal = parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal`
  - 若 `runAgentLoop` 返回 `status === 'aborted'`：
    - 若 `parentSignal?.aborted`：标记为父级取消（`aborted_by_parent`），向上传播取消语义。
    - 否则（仅 `timeoutSignal.aborted`）：标记为单子 Agent 超时（`timed_out`），**以可读文本返回给父 Agent，不中断并发中的其他兄弟子 Agent**！

- **上下文隔离与统计（`SubagentStats`）**：
  - 每个子 Agent 使用全新 `messages = [{ role: 'system', content: rolePrompt }, { role: 'user', content: taskPrompt }]`，跑完即丢弃整个子历史。
  - 返回给父 Agent 的最终文本裁剪上限 `MAX_SUBAGENT_RETURN_CHARS = 3000`，附带紧凑元数据头：
    `[Subagent #1 | role=researcher | depth=1 | 3 steps | 1.8s | 内部消化 14200 字符 -> 回传 420 字符]`
  - `getStats()` 聚合本会话全部子 Agent 的调用次数、按角色分布、成功/超时/取消次数、总内部消化字符数、总回传字符数与压缩比。

### 3.4 `index.ts` — CLI 入口与 Ctrl+C 级联取消

- **启动参数**（支持 `--flag val` 与 `--flag=val`，缺值或超范围立即报错）：
  - `--workspace <dir>`（默认 `process.cwd()`，校验真实目录存在）
  - `--max-depth <n>`（默认 `2`，整数范围 `1..3`）
  - `--max-concurrency <n>`（默认 `3`，整数范围 `1..6`）
- **OpenAI 适配**：
  - 主 Agent 传入流式 `llmCall`（实时打字机输出 `Agent > ...`，且把 `signal` 传给 `client.chat.completions.create(..., { signal })`）。
  - 子 Agent 传入非流式 `llmCall`（同样透传 `signal`），避免多个并发子 Agent 的文字在终端交错乱序；通过 `onEvent` 打印带序号的清晰生命周期日志：
    - `[Subagent #1] 启动 role=researcher depth=1 task="..."`
    - `[Subagent #1] 调用 read_file({"filePath":"..."})`
    - `[Subagent #1] 完成 (3 steps, 1.8s, 内部消化 9800 字符 -> 回传 380 字符)`
- **Ctrl+C（`SIGINT`）精准中断**：
  - 每轮主 Agent 执行前创建 `activeTurnController = new AbortController()`。
  - 若任务执行中收到 `SIGINT`，调用 `activeTurnController.abort('用户手动取消')` 级联中止主循环与所有在途子 Agent，回滚 `messages.length = prevLen`，打印 `[Subagent] 已向所有在途子 Agent 广播取消信号` 后回到 `You > `。
  - 若空闲等待用户输入时收到 `SIGINT`，正常关闭 `rl` 退出。
- **内置斜杠命令**：
  - `/roles`：展示预设角色模板、允许工具与递归权限
  - `/stats`：展示本会话子 Agent 调度统计与上下文隔离压缩比
  - `exit` / `quit`：退出

---

## 4. 文档与语法高亮规范

1. **`docs/.vitepress/grammars/agent-console.json`**：
   - 支持带编号与角色的子 Agent 事件标签高亮（如 `[Subagent #1]`、`[Subagent]`），补充 Stage 06 状态键（`累计派发`、`内部消化`、`主上下文回传`、`上下文隔离压缩比` 等），保留 Ch01~Ch05 所有规则。
2. **`docs/06-subagents/index.md`**：
   - 严格遵循 `AGENTS.md` 7 段式结构：源码索引 → `## 在这章你会看到什么`（真实并发多子 Agent 调研本仓库的 `agent-console` 实录 + ASCII 目录树）→ `## 上一章的瓶颈是什么？` → `## 核心架构与数据流`（Mermaid `flowchart TD` 展示主 Agent 并发扇出 + 独立上下文隔离 + 精炼回传，外加 Mermaid `flowchart LR` / `sequenceDiagram` 展示 `AbortSignal` 级联取消与 `maxDepth` 树边界）→ `## 核心实现`（全部使用 VitePress `#region` 引用）→ `## 动手运行与实验` → `## 本节暴露的新问题（通往 Stage 07）`。
   - 正文保持通用 Agent 工程原理导向，不绑定无关第三方校验库名词。

---

## 5. 验证与验收标准

1. `npm run test:stage06` 全部通过（确定性测试，零外部 LLM 依赖）：
   - `tools.test.ts`：`list_dir` / `read_file`（含行号切片）/ `grep_files`、路径越界与软链拦截、`.env`/`.git` 敏感路径拦截、`AbortSignal` 预取消中断。
   - `runner.test.ts`：`mapWithConcurrency` 并发上限与严格保序验证、单轮多 `tool_calls` 并发执行、单工具抛错不影响兄弟工具、`maxSteps` 熔断、`AbortSignal` 中途取消。
   - `orchestrator.test.ts`：角色工具集裁剪（`researcher` 无 `spawn_subagent`）、`coordinator` 递归到 `maxDepth=2` 后自动剔除 `spawn_subagent` 与入口硬拦截、单子 Agent 超时仅返回超时说明不拖垮兄弟、父级 `AbortController.abort()` 级联中断两层调用树、以及隔离压缩统计准确性。
2. `npm run typecheck` 通过（0 错误）。
3. `npm run docs:build` 通过（0 错误、0 死链、全部 `#region` 正常渲染）。
4. 真实 LLM 端到端实测（对本仓库源码发起一次跨阶段对比调研任务）：
   - 观察主 Agent 单轮并发派发 2~3 个只读子 Agent（如分别调研 `stages/03-session-context`、`stages/04-tools-safety`、`stages/05-memory-skills`）；
   - 验证 `/stats` 真实展示子 Agent 内部消化万字级源码但主上下文仅接收数百/千字精炼结论的上下文隔离效果；
   - 验证工作区无临时文件残留。
