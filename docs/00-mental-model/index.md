# 从 API 到 Agent Runtime：软件工程视角的认知修正

在抛开大模型训练、纯看**软件工程**实现时，很容易把开发一个 Agent 简化成三步：

1. 拿到 `API_KEY` → 实现单轮对话
2. 接入现成 Agent SDK → 获得多轮对话与记忆
3. 搭一层 GUI → 拼凑出完整 Agent

这个直觉抓住了应用拼装的主干，但如果要真正理解内部设计、从零自己写一个 Agent Runtime，有 **3 个关键边界**必须先厘清。

## 1. Chatbot 与 Agent 的分水岭不是「多轮对话」，而是 `Agent Loop`

- **多轮对话不需要 Agent SDK**：LLM HTTP API 本身无状态，客户端维护一个 `messages = []` 数组，每次把历史消息连同新提问一起发出，就已经是多轮对话（Chatbot）。
- **Agent 的质变点是工具调用闭环**：模型不再只输出给人看的文本，而是能够自主决定调用工具、读取环境反馈、继续推理，直到任务完成：

```mermaid
flowchart LR
  U["用户输入"] --> LLM["LLM 推理"]
  LLM --> Q{"需要调用工具?"}
  Q -- "是" --> T["执行本地工具"]
  T --> M["结果写回 messages"]
  M --> LLM
  Q -- "否" --> A["输出最终回答，结束本轮"]
```

## 2. Agent Runtime（自研 SDK）真正包含哪些核心模块？

剥开黑盒 SDK，里面其实是一个完整的运行时引擎（Harness）：

| 模块 | 核心职责 | 容易被忽略的工程难题 |
| :--- | :--- | :--- |
| **Agent Loop** | 控制循环、流式解析、重试与步数熔断 | 流式增量拼接 `tool_calls`、报错回喂自愈、随时中断 |
| **Context Engineering** | System Prompt 组装、Token 预算、历史压缩 | 会话历史（短期）与长期记忆的边界、Prompt Cache 命中率 |
| **Tools & Safety** | 工具注册、Schema 校验、执行与沙箱 | Human-in-the-loop 权限审批、防止危险命令执行 |
| **Session & Memory** | 会话持久化、断点恢复、跨会话长期记忆 | 分支回溯、长期记忆提取与召回准确度 |
| **Orchestration** | 子 Agent 派发、并发控制、结果汇总 | **上下文隔离**（把脏搜索关在子上下文，保护主上下文） |
| **Observability & Eval** | 全链路 Trace 记录与自动化评测集 | 非确定性系统的回归验证，避免“玄学调 Prompt” |

## 3. UI 不是最后套层皮，而是「事件流」的消费者

Agent 交互包含思考流、工具调用状态、代码 Diff、敏感操作审批、任务中断等复杂交互。因此核心运行时应当设计成 **Headless（无头）+ 事件流驱动**——无论是 CLI、Web GUI 还是 IM 机器人，都只是消费同一套事件流的客户端。

## 本教程演进路线

| 阶段 | 目录 | 核心突破 |
| :--- | :--- | :--- |
| **Stage 01** | `stages/01-chatbot` | OpenAI 兼容 API、流式输出、无状态多轮对话 |
| **Stage 02** | `stages/02-mini-agent` | ReAct 循环 + Tool Calling（跨过 Agent 门槛） |
| **Stage 03** | `stages/03-session-context` | 会话持久化、Token 统计、上下文压缩（Compaction） |
| **Stage 04** | `stages/04-tools-safety` | 工具注册中心、参数校验、权限审批钩子 |
| **Stage 05** | `stages/05-memory-skills` | 长期记忆与动态技能/工具按需加载 |
| **Stage 06** | `stages/06-subagents` | 子 Agent 调度与上下文隔离 |
| **Stage 07** | `stages/07-event-stream-ui` | Headless 事件协议、CLI/Web GUI、Trace 与 Eval |
