# 02. 最小 Agent Loop

> 对应源码：`stages/02-mini-agent/index.ts`、`stages/02-mini-agent/tools.ts`

## 上一章的瓶颈是什么？

在 [01. LLM API 与多轮 Chatbot](/01-llm-and-chat/) 中，程序只能“你问一句、模型答一句”。由于模型看不到本地文件系统，也无法执行命令，遇到真实工程问题只能靠猜。

本章跨过 **Chatbot → Agent** 最核心的分水岭：**把模型放进一个 `while` 循环里，并赋予它调用工具（Tool Calling）的能力**。

## 核心数据流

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

> 关键理解：**模型从来不直接执行任何代码**。模型只是在输出里给出结构化意图（“请帮我用参数 `{ filePath: 'package.json' }` 调用 `read_file`”），真正执行动作的是你写的运行时代码，然后再把结果作为 `role: "tool"` 喂回给模型。

## 核心实现

### 1. 工具定义（Tool Schema）

通过 JSON Schema 告诉模型有哪些能力、何时使用、需要什么参数：

<<< @/../stages/02-mini-agent/tools.ts#tool-schemas

### 2. 工具执行器与错误自愈

工程实战里极其重要的一条原则：**工具参数解析失败或执行报错时，不要让进程崩溃**，而是把可读的错误文本返回给模型。这样模型能看到失败原因，并在下一轮循环中自己修正参数：

<<< @/../stages/02-mini-agent/tools.ts#tool-executor

### 3. 流式输出下拼接 `tool_calls`（常见工程坑）

在 `stream: true` 模式下，`delta.tool_calls` 不会一次性到达，而是按 `index` 拆成多个碎片 chunk（比如 `name` 在第 1 片，`arguments` 的 JSON 字符串分 5 片发过来）。我们需要按 `index` 在内存中累积还原：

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
