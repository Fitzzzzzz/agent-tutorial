# 02. 最小 Agent Loop

> 对应源码：`stages/02-mini-agent/index.ts`、`stages/02-mini-agent/tools.ts`

## 上一章的瓶颈是什么？

在 [01. LLM API 与多轮 Chatbot](/01-llm-and-chat/) 中，每次用户提问只对应 1 次 LLM 请求，程序只能“你问一句、模型答一句”。由于模型看不到本地文件系统，也无法执行命令，遇到真实工程问题只能靠猜。

本章跨过 **Chatbot → Agent** 最核心的分水岭：**把模型放进一个 `while` 循环里，并赋予它调用工具（Tool Calling）的能力**。

## 核心数据流

ASCII 速览版：

```text
用户输入 -> append(user)
              │
              ▼
      ┌──► 调用 LLM (携带 messages + tools Schema)
      │       │
      │       ├── 无 tool_calls ──► append(assistant) ──► 结束本轮，等待下次用户输入
      │       │
      │       └── 有 tool_calls ──► append(assistant + tool_calls)
      │                                │
      │                                ▼
      │                         执行对应本地工具（异常转为错误文本）
      │                                │
      │                                ▼
      └──────────────────────── append(role: "tool", tool_call_id)
```

Mermaid 流程图版（方便对比可视化效果）：

```mermaid
flowchart TD
  U["用户输入"] --> AU["append(user)"]
  AU --> LLM["调用 LLM（携带 messages + tools Schema）"]
  LLM --> Check{"返回 tool_calls?"}
  Check -- "否" --> AA["append(assistant)"]
  AA --> Done["结束本轮，等待下次用户输入"]
  Check -- "是" --> AT["append(assistant + tool_calls)"]
  AT --> Exec["执行对应本地工具（异常转为错误文本）"]
  Exec --> AR["append(role: tool, tool_call_id)"]
  AR --> LLM
```

> 关键理解：**模型从来不直接执行任何代码，也看不到你的 `executeTool` 函数实现**。模型看到的只是一份纯 JSON 的“工具说明书”（`toolDefinitions`），然后在输出里给出结构化意图（“请帮我用参数 `{ filePath: 'package.json' }` 调用 `read_file`”）。真正动手执行的是你本地的 Node 进程，执行完再把结果作为 `role: "tool"` 喂回给模型。

## 深入图解：Tool 是如何被识别并调用的？

一次看似简单的“帮我读一下 `package.json`”，背后其实至少发生了 **2 次 LLM HTTP 请求**。

### 1. 完整调用时序图（识别 → 派发 → 回喂 → 回答）

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户
  participant Runtime as 本地 Agent 运行时 (index.ts + tools.ts)
  participant LLM as 远端大模型 API

  User->>Runtime: "帮我读 package.json"
  Runtime->>LLM: POST /chat/completions<br/>messages: [system, user]<br/>tools: [list_dir, read_file, run_command]

  Note over LLM: 服务端将 tools JSON 注入模型 Prompt 模板<br/>模型推理判断需要调用 read_file

  LLM-->>Runtime: 流式返回 tool_calls 意图 (finish_reason: tool_calls)<br/>id: call_abc, name: read_file<br/>arguments: { filePath: package.json }

  rect rgba(120, 160, 220, 0.12)
    Note over Runtime: 本地执行阶段
    Runtime->>Runtime: messages.push(assistant + tool_calls)
    Runtime->>Runtime: executeTool("read_file", rawArgs)<br/>-> fs.readFile("package.json")
    Runtime->>Runtime: messages.push({ role: tool, tool_call_id: call_abc, content })
  end

  Runtime->>LLM: 再次 POST /chat/completions<br/>messages: [system, user, assistant(tool_calls), tool(call_abc 结果)]
  LLM-->>Runtime: 流式返回最终自然语言回答 (finish_reason: stop)
  Runtime-->>User: 终端流式打印："项目名是 agent-tutorial..."
```

### 2. 四段契约：Schema、模型输出、本地路由与 `tool_call_id` 配对

模型之所以知道该传 `filePath` 而不是 `path`，本地运行时之所以知道该执行哪段代码，全靠下面 **4 段契约的严格对齐**：

```mermaid
flowchart LR
  S1["① 声明阶段 (toolDefinitions)<br/>name: read_file<br/>description: 读取本地文本文件<br/>parameters: { filePath: string }"]
  S2["② 模型推理 (LLM 服务端)<br/>读懂 description 与 Schema<br/>输出调用意图:<br/>id = call_abc<br/>name = read_file<br/>args = { filePath: package.json }"]
  S3["③ 本地路由 (executeTool)<br/>JSON.parse(rawArgs)<br/>switch(name) -> case read_file<br/>fs.readFile(args.filePath)"]
  S4["④ 结果回喂 (runAgentTurn)<br/>messages.push({<br/>  role: tool,<br/>  tool_call_id: call_abc,<br/>  content: 文件内容<br/>})"]

  S1 -- "HTTP 随请求发送" --> S2
  S2 -- "SSE 返回 tool_calls" --> S3
  S3 -- "返回执行结果文本" --> S4
  S4 -. "通过 tool_call_id 与 ② 对齐" .-> S2
  S1 -. "name 与参数名必须一致" .-> S3
```

工程中必须牢记 3 个细节：
- **`description` 就是给模型看的 API 文档**：模型不会读你的 TS 源码，全靠 `name`、`description` 和参数说明决定“何时调用、传什么值”。
- **`tool_call_id` 用于并发配对**：模型可以在同一轮同时发起多个 `tool_calls`（如并行调 `read_file` + `run_command`），每条 `role: "tool"` 结果必须携带对应的 `tool_call_id`。
- **必须先记录 `assistant(tool_calls)`**：协议强约束——每条 `role: "tool"` 之前，必须存在一条包含该 `tool_call_id` 的 `assistant` 消息，否则 API 会报 400。

## 核心实现

### 1. 工具定义（Tool Schema）

通过 JSON Schema 告诉模型有哪些能力、何时使用、需要什么参数：

<<< @/../stages/02-mini-agent/tools.ts#tool-schemas

### 2. 工具执行器与错误自愈

工程实战里极其重要的一条原则：**工具参数解析失败或执行报错时，不要让进程崩溃**，而是把可读的错误文本返回给模型。这样模型能看到失败原因，并在下一轮循环中自己修正参数：

<<< @/../stages/02-mini-agent/tools.ts#tool-executor

### 3. 流式输出下拼接 `tool_calls`（常见工程坑）

在 `stream: true` 模式下，`delta.tool_calls` 不会一次性到达，而是按 `index` 拆成多个碎片 chunk 到达，必须全部拼接完成后才能 `JSON.parse` 执行：

```mermaid
flowchart LR
  subgraph SSE["SSE 到达的碎片 Chunks"]
    direction TB
    C1["Chunk 1: index=0, id=call_abc, name=read_file"]
    C2["Chunk 2: index=0, arguments 片段 1: '{file'"]
    C3["Chunk 3: index=0, arguments 片段 2: 'Path:pa'"]
    C4["Chunk 4: index=0, arguments 片段 3: 'ckage.json}'"]
    C5["Chunk 5: finish_reason=tool_calls"]
  end

  Agg["toolCallMap.get(0)<br/>id: call_abc<br/>name: read_file<br/>arguments: '{filePath: package.json}'"]
  Exec["JSON.parse -> executeTool()"]

  C1 --> Agg
  C2 --> Agg
  C3 --> Agg
  C4 --> Agg
  C5 -- "流结束，触发执行" --> Exec
  Agg --> Exec
```

对应实现：

<<< @/../stages/02-mini-agent/index.ts#stream-with-tools

### 4. 核心 Agent Loop 与熔断

一个 `for (step = 1..MAX_STEPS)` 循环就构成了 Agent 最本质的心跳：

<<< @/../stages/02-mini-agent/index.ts#agent-loop

## 动手运行

```bash
npm run stage:02
```

推荐依次测试下面 3 个问题，直观感受 Agent Loop 的多步推理与自愈能力：

1. **单步工具调用**：`当前目录下有哪些文件？`
2. **多步串联推理**：`帮我看一下这个项目的名称、版本号，以及最近一次 git commit 做了什么？`（观察它连续触发 `read_file` + `run_command`）
3. **错误自愈测试**：`帮我读一下 not-exist.json 的内容`（观察工具返回 `Error` 后，模型如何基于真实报错给出答复或尝试列目录排查）

## 本节暴露的新问题（通往 Stage 03 & 04）

跑完几个复杂问题后，你会立刻发现 3 个生产级痛点：

1. **进程一关，历史全丢**：重启后完全不记得刚才聊过什么；且连续读取大文件会迅速把 `messages` 撑爆上下文窗口 → 下一章 [03. 上下文工程与会话持久化](/03-context-and-session/) 解决。
2. **`run_command` 裸奔风险太大**：现在模型如果决定执行 `rm -rf ...`，代码会毫不犹豫直接执行！必须引入**权限分级与人机确认（HITL）** → 第 4 章 [04. 工具系统与安全边界](/04-tools-and-safety/) 解决。
3. **工具代码和终端 `console.log` 耦合在一起**：后面想接 Web GUI 会很难拆 → 第 7 章统一抽象事件流。
