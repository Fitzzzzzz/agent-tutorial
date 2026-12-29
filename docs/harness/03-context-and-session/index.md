# 03. 上下文工程与会话持久化

> 对应源码：`harness/03-session-context/session.ts`、`context.ts`、`tools.ts`、`index.ts`

## 在这章你会看到什么

Agent 拥有了“跨进程记忆”与“上下文自我瘦身”能力：可以实时观测 Token 预算与 Prompt Cache 命中率、将早期历史压缩为结构化摘要，退出终端后通过 `--resume` 无缝接续上下文。

```agent-console
$ npm run harness:03
已创建新会话：20261204-104526-1tns
Stage 03 Agent 已启动（model: deepseek-flash，上下文预算: 12000 tokens）
内置命令：/status 查看预算 | /compact 手动压缩 | /sessions 列出会话 | exit 退出

You > 记住我的代号叫 Phoenix，回复收到即可
Agent > 收到，Phoenix。

You > 帮我读一下 package.json 的版本号
  [Step 1 Tool] read_file({"filePath": "package.json"})
  [Step 1 Result] { "name": "agent-tutorial", "version": "0.1.0", ...
Agent > 版本号是 0.1.0，包名 agent-tutorial。

You > /status
  Session: 20261204-104526-1tns
  活跃消息数: 11 条
  估算 Token: 624 / 12000 (5.2%)
  上次 API 实测: prompt=1190, completion=40, cached=896

You > /compact
[Compaction] 触发上下文压缩（当前估算 624 tokens / 阈值 9600）...
[Compaction] 完成！压缩 2 条早期消息，估算 Token：624 -> 770

You > exit

# ---------- 重启进程，从磁盘 JSONL 检查点断点恢复 ----------
$ npm run harness:03 -- --resume latest
已恢复会话：20261204-104526-1tns（当前活跃上下文 10 条消息）

You > 你还记得我的代号叫什么吗？
Agent > Phoenix
```

磁盘上自动落盘的会话文件结构：

```text
.sessions/
└── 20261204-104526-1tns.jsonl     # 追加写日志：meta + 原始 message + compaction 检查点
```

## 上一章的瓶颈是什么？

Stage 02 虽然已经具备了完整的 Agent Loop，但在真实使用 5 分钟后就会撞上两堵墙：

1. **进程一退出，记忆全清空**：`messages` 只存在于内存数组里，关闭终端后无法接着上次的任务继续做。
2. **上下文迅速膨胀**：每调用一次 `read_file` 或 `run_command`，大段文本都会永久沉淀在 `messages` 里。几轮之后不仅费用飙升、响应变慢、注意力下降，最终还会触发模型的 Context Window 超限报错。

本章正式引入生产级 Agent 最核心的工程能力之一：**上下文工程（Context Engineering）与 JSONL 会话持久化**。

## 核心架构与数据流

本章在 Agent Loop 外围增加了两道护城河：**JSONL 追加式持久化日志**，以及**调用 LLM 前的预算检查与自动压缩（Compaction）**。

```mermaid
flowchart TD
  Start["启动 Agent"] --> Resume{"传入 --resume?"}
  Resume -- "否" --> New["创建 .sessions/&lt;id&gt;.jsonl<br/>注入静态 System Prompt"]
  Resume -- "是" --> Replay["回放 JSONL<br/>从最近一次 compaction 检查点重建 messages"]

  New --> Loop
  Replay --> Loop

  subgraph Loop["每轮交互与上下文治理"]
    U["用户输入 -> 追加写入 JSONL"] --> Budget{"估算 Token >= 预算 80%?"}
    Budget -- "否" --> Call["调用 LLM (stream + include_usage)"]
    Budget -- "是" --> Split["findSafeSplitIndex()<br/>按 user 轮次边界切分（绝不拆散 tool_calls/tool）"]
    Split --> Sum["调用 LLM 提炼结构化摘要"]
    Sum --> CP["写入 compaction 检查点到 JSONL<br/>替换为 [system, summary, ...recent]"]
    CP --> Call
    Call --> Tool{"有 tool_calls?"}
    Tool -- "是" --> Exec["执行工具（首尾保留截断）<br/>消息追加写入 JSONL"]
    Exec --> Budget
    Tool -- "否" --> Save["保存 assistant 回复到 JSONL<br/>结束本轮"]
  end
```

## 五大核心工程设计

### 1. 为什么用 JSONL（追加日志）存会话，而不是覆盖写单个 JSON？

生产级 Agent（如 Claude Code、Codex CLI）几乎都采用 **JSONL（每行一条 JSON 事件）** 持久化会话：

- **崩溃安全**：每次只追加一行，进程被强杀也不会把整个历史 JSON 写坏。
- **审计日志与活跃窗口解耦**：执行上下文压缩时，**不删除磁盘上的历史记录**，而是在文件末尾追加一条 `type: "compaction"` 检查点；`--resume` 恢复时，直接定位最后一个检查点再叠加后续消息即可。

```mermaid
flowchart LR
  subgraph File[".sessions/20261204-xxxx.jsonl（磁盘永不删改）"]
    direction TB
    L1["Line 1: { type: 'meta', sessionId, model }"]
    L2["Line 2..15: { type: 'message', ... }（早期原始消息）"]
    L3["Line 16: { type: 'compaction', summary, keptMessages }  ◀── 最新检查点"]
    L4["Line 17..20: { type: 'message', ... }（压缩后的新对话）"]
  end

  subgraph Mem["--resume 恢复后的内存 messages"]
    direction TB
    M0["[0] 静态 System Prompt（运行时注入）"]
    M1["[1] 压缩摘要上下文块（来自 Line 16）"]
    M2["[2..k] keptMessages（来自 Line 16）"]
    M3["[k+1..] 新消息（来自 Line 17..20）"]
  end

  L3 --> M1
  L3 --> M2
  L4 --> M3
```

事件结构与追加/回放实现：

<<< @/../harness/03-session-context/session.ts#session-types

<<< @/../harness/03-session-context/session.ts#jsonl-store

### 2. 工具输出治理：首尾保留截断（Head + Tail Truncation）

Stage 02 直接从头截取前 8000 字符，但在工程排查里有一个大坑：**命令执行失败时，真正的报错栈和退出摘要往往在输出末尾**！

升级为「60% 头部 + 40% 尾部」截断策略后，既保留开头的命令上下文/文件头，又留住结尾的异常信息：

<<< @/../harness/03-session-context/tools.ts#head-tail-truncate

### 3. Token 预算监控

想要在撑爆 Context Window 之前主动治理，必须先能**看见当前的上下文水位**。Stage 03 采用“本地估算 + 服务端实测”双轨观测：

- **调用前本地预警（零依赖估算）**：每次调用 LLM 前，按中英文字符比例估算当前 `messages` 的 Token 占用（中文约 `0.75 token/char`，ASCII/代码约 `0.25 token/char`，再加每条消息约 4 token 的角色开销）。一旦达到预算上限的 `80%`（`CONTEXT_MAX_TOKENS * 0.8`），立即触发压缩。
- **调用后服务端实测（精准观测）**：请求 API 时传入 `stream_options: { include_usage: true }`，从最后一个流式 chunk 拿到模型服务端返回的真实 `prompt_tokens`、`completion_tokens` 以及 `cached_tokens`，通过 `/status` 随时核对估算偏差与 Prompt Cache 命中率。

<<< @/../harness/03-session-context/context.ts#token-budget

### 4. 上下文压缩（Compaction）与安全切分

#### 我们如何实现压缩？

Stage 03 采用的是当前工业界（Claude Code、Codex CLI、Cursor、OpenHands 等）最主流的上下文压缩范式——**「滑动窗口（Sliding Window）+ LLM 结构化交接摘要（Structured Compaction）」**，完整执行分 4 步：

```text
压缩前：[0] System Prompt | [1..splitIdx-1] 早期历史 (oldSlice)          | [splitIdx..] 最近 N 轮 (keptMessages)
                                           │
                                           ▼  ① 渲染为紧凑 transcript
                                              ② 调用 LLM 按 4 段交接模板提炼关键事实
                                              ③ 打包为 [早期对话上下文摘要] 文本块
                                           │
压缩后：[0] System Prompt | [1] 1 条结构化交接摘要 (Summary Block)        | [2..] 最近 N 轮 (keptMessages 原样保留)
```

1. **找安全切分点（`findSafeSplitIndex`）**：保护 `messages[0]` 静态 System Prompt 与最近 `keepRecentUserTurns`（默认 2 轮）的完整热区对话，把中间较早的 `oldSlice` 切出来待压缩。
2. **转写早期历史（`transcript`）**：将 `oldSlice` 中的对话、工具调用意图及输出渲染成紧凑纯文本（单条内容上限 1200 字符），避免把巨型工具日志原样喂进摘要请求。
3. **LLM 提炼结构化交接单**：用专门的压缩 System Prompt 调用一次模型，要求按固定 4 段结构输出——`1. 用户目标与约束`、`2. 已确认的关键事实（文件/符号/命令结果）`、`3. 已完成事项与当前结论`、`4. 未完成或待跟进问题`。
4. **数组重组 + 写入检查点**：将内存中的 `messages` 替换为 `[systemMsg, summaryBlock, ...keptMessages]`，并把一条 `type: "compaction"` 记录追加到 JSONL 磁盘日志（原始历史永不删除）。

核心压缩实现（`compactMessages`：切片 → 转写 → LLM 摘要 → 数组重组）：

<<< @/../harness/03-session-context/context.ts#compact-messages

阈值触发与检查点落盘（`maybeCompact`：水位达 80% 或收到 `/compact` 时触发，并将压缩检查点追加写入 JSONL）：

<<< @/../harness/03-session-context/index.ts#maybe-compact

> **延伸阅读**：这里实现的是工业界主流范式的最小闭环版；如果想了解生产级 Agent 完整的 **4 级上下文治理漏斗**（包括零成本的 Tool Result Clearing、增量防失真摘要、复用 KV Cache 做压缩等进阶手段），详见学习笔记：[业界主流的 Agent 上下文压缩（Compaction）方案拆解](/notes/2026-12-10-context-compaction-strategies)。

#### 避坑核心：为什么不能直接 `messages.slice(-N)`？

做上下文压缩时，新手最容易踩的致命 Bug 是**按固定消息条数一刀切**，这会把 `assistant(tool_calls)` 与它配对的 `role: "tool"` 活生生切开：

```text
messages: [0]system  [1]user1  [2]asst1  [3]user2  [4]asst(tool_calls)  [5]tool(call_1)  [6]asst2  [7]user3
                                                                     ▲
  ❌ 危险切分（按条数 slice(-3)）：切在 [4] 和 [5] 之间 ──────────────┘
     留下孤儿 role:"tool"，缺少对应的 assistant(tool_calls) -> API 直接报 400！

                                                  ▲
  ✅ 安全切分（findSafeSplitIndex）：对齐到 user2 边界 ──┘
     [1..2] 压缩成摘要，[3..7] 完整保留，每组 tool_calls / tool 天然成对！
```

安全切分点实现（按 `user` 轮次边界切分，天然保证每组 `tool_calls` 与 `tool` 成对完整）：

<<< @/../harness/03-session-context/context.ts#safe-split

### 5. Prompt Cache 友好设计

大模型的 KV Cache（Prompt Caching）基于**前缀完全匹配**生效：

- **静态 System Prompt 置顶且不动**：绝不把“当前精确时间（秒级）”、“随机 sessionId”写进 `messages[0]`，否则每轮都会破坏缓存前缀。
- **只在达到阈值时批量压缩**：平时仅在数组尾部追加消息（Append-Only），最大化复用前面已缓存的 Token，既省钱又大幅降低首字延迟（TTFT）。

<<< @/../harness/03-session-context/index.ts#static-system-prompt

将自动压缩与 JSONL 落盘接入 Agent 主循环：

<<< @/../harness/03-session-context/index.ts#agent-turn

## 动手运行与实验

### 实验 1：正常多轮对话 + 查看 Token 预算 + 断点恢复

```bash
# 启动新会话
npm run harness:03
```

在终端里依次输入：
1. `记住我的代号叫 Phoenix，我现在正在学习 TypeScript Agent 架构。`
2. `/status`（查看当前估算 Token 与 API 返回的真实 usage）
3. `exit` 退出进程

然后执行恢复命令，验证 Agent 是否还记得你的代号：

```bash
# 查看已保存的会话列表
npm run harness:03 -- --list

# 恢复最近一次会话
npm run harness:03 -- --resume latest
```

输入 `你还记得我的代号和我在学什么吗？`，它应当能准确答出。

### 实验 2：调低预算阈值，亲眼观察自动 Compaction

```bash
# 故意把上下文预算调小到 1200 tokens
CONTEXT_MAX_TOKENS=1200 npm run harness:03
```

连续让它读取 `package.json`、`tsconfig.json`、`README.md`，或随时输入 `/compact` 手动触发压缩，观察终端打印的 Token 压缩前后对比，并打开 `.sessions/<sessionId>.jsonl` 查看落盘的 `compaction` 检查点记录。

## 本节暴露的新问题（通往 Stage 04）

现在我们的 Agent 已经能跨进程恢复、也不会再被长对话撑爆上下文了；但只要你看一眼 `harness/03-session-context/tools.ts`，就会发现两个越来越紧迫的隐患：

1. 工具定义和执行还是写死在 `switch-case` 里，参数校验靠手工 `if`，扩展性差。
2. **`run_command` 依然没有任何安全拦截**——一旦模型想执行写文件或破坏性 Shell 命令，当前代码会无条件放行！

下一章 [04. 工具系统与安全边界](/harness/04-tools-and-safety/)，我们将构建可扩展的 `ToolRegistry`、分级权限策略与 Human-in-the-loop（HITL）审批机制。
