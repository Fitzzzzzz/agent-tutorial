# 从 API 到 Agent Runtime：软件工程视角的认知修正

在抛开大模型训练、纯看**软件工程**实现时，很容易把开发一个 Agent 简化成三步：

1. 拿到 `API_KEY` → 实现单轮对话
2. 接入现成 Agent SDK → 获得多轮对话与记忆
3. 搭一层 GUI → 拼凑出完整 Agent

这个直觉抓住了应用拼装的主干，但如果要真正理解内部设计、从零自己写一套可落地的全栈 Agent 系统，有 **4 个关键边界**必须先厘清。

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

## 4. 客户端 Harness 不是全部：通过「推理网关 + 本地推理引擎」看清全栈工作原理

对于个人使用或轻量应用，客户端 Harness 直连上游云端 API 并不存在什么瓶颈；但直连黑盒 API 不利于我们真正理解一个完整 Agent 在模型侧是如何完成推理、缓存、流控与调度的。在第 2 篇中，我们选择**本地部署开源模型并自建推理网关**——一方面通过亲手搭建服务端链路加深对全栈原理的理解，另一方面也直观体验私有化部署在**数据隐私、本地低延迟与断网离线可用**上的优势，同时直面它在**开源模型能力上限**与**本地算力/显存条件**上的现实边界（并在多客户端/生产场景下承接密钥托管、混合路由与限流治理）。

完整的全栈 Agent 系统可以清晰拆分为三层协同工作：

| 层次 | 核心职责 | 为什么必须独立成层 |
| :--- | :--- | :--- |
| **客户端 Harness**<br>(`harness/` + `src/mini-agent/`) | 单次任务的智能编排（Agent Loop、工具执行、上下文压缩、记忆与子 Agent）及本地环境交互 | 贴近用户工作区与文件系统，负责「如何完成这一次任务」 |
| **服务端推理网关**<br>(`gateway/` + `src/gateway/`) | 跨客户端流量治理：零缓冲 SSE 透传观测、多上游路由与熔断容灾、虚拟 Key 鉴权、RPM/TPM 限流、预算计费、Prompt Cache 亲和与安全护栏 | 集中托管真实上游 API Key 与全局配额，负责「如何稳定、安全、可控地调用模型」 |
| **底层推理引擎**<br>(`mlx-lm` / Ollama / vLLM 等) | 将 HTTP 请求转化为显存与算力执行：Chat Template 渲染、Prefill/Decode 两阶段推理、KV Cache / Prefix Cache 复用、Continuous Batching | 决定 TTFT、TPOT 与吞吐上限，理解它才能真正做端到端性能归因 |

```mermaid
flowchart LR
  H["客户端 Harness (任务编排 / 工具 / 上下文)"] -- "OpenAI 兼容请求 (虚拟 Key)" --> G["服务端推理网关 (观测 / 路由 / 限流 / 护栏)"]
  G -- "真实凭证 + 容灾调度" --> E["底层推理引擎 (mlx-lm / Ollama / vLLM / 云端 API)"]
```

## 本教程双轨演进路线

本教程采用「**第 1 篇客户端 Harness + 第 2 篇服务端推理网关**」双轨渐进实战。两篇共用同一套 OpenAI 兼容协议：完成第 2 篇后，第 1 篇任意章节只需修改 `LLM_BASE_URL` 和虚拟 `LLM_API_KEY`，即可零代码改动切流接入自建推理网关。

### 第 1 篇：Harness 客户端渐进实战（`harness/01` ~ `harness/07`）

| 阶段 | 源码目录 | 核心突破 |
| :--- | :--- | :--- |
| [01. LLM API 与多轮 Chatbot](/harness/01-llm-and-chat/) | `harness/01-chatbot` | OpenAI 兼容 API、流式输出、无状态多轮对话 |
| [02. 最小 Agent Loop](/harness/02-agent-loop/) | `harness/02-mini-agent` | ReAct 循环 + Tool Calling（跨过 Agent 门槛） |
| [03. 上下文工程与会话持久化](/harness/03-context-and-session/) | `harness/03-session-context` | 会话持久化、Token 统计、上下文压缩（Compaction） |
| [04. 工具系统与安全边界](/harness/04-tools-and-safety/) | `harness/04-tools-safety` | 工具注册中心、参数校验、权限审批钩子 |
| [05. 长期记忆与能力扩展](/harness/05-memory-and-extensions/) | `harness/05-memory-skills` | 长期记忆与动态技能/工具按需加载 |
| [06. 子 Agent 调度与上下文隔离](/harness/06-subagents/) | `harness/06-subagents` | 子 Agent 调度与上下文隔离 |
| [07. 事件流、GUI 与可观测评测](/harness/07-ui-and-observability/) | `harness/07-event-stream-ui` | Headless 事件协议、CLI/Web GUI、Trace 与 Eval |

### 第 2 篇：推理网关渐进实战（`gateway/00` ~ `gateway/05`）

| 阶段 | 源码目录 | 核心突破 |
| :--- | :--- | :--- |
| [00. 下载与本地部署 Qwen 模型](/gateway/00-local-model-deploy/) | *前置环境准备* | 从 Hugging Face 选型与下载量化 Qwen 权重、剖析权重目录、`mlx_lm.server` / vLLM / Ollama 本地起服与冒烟验证 |
| [01. 本地推理引擎与最小透明代理](/gateway/01-minimal-proxy/) | `gateway/01-minimal-proxy` | OpenAI 兼容代理、零缓冲 SSE 透传、TTFT / TPOT / Token 观测日志 |
| [02. 多上游路由与容灾熔断](/gateway/02-routing-resilience/) | `gateway/02-routing-resilience` | 模型别名路由、主备 Fallback、超时退避重试与熔断器状态机 |
| [03. 虚拟 Key 鉴权、限流与预算](/gateway/03-auth-ratelimit-budget/) | `gateway/03-auth-ratelimit-budget` | 虚拟 API Key 分发、令牌桶 RPM/TPM 限流、多租户成本账本与预算卡控 |
| [04. Agent-Aware 网关能力与全栈 SDK](/gateway/04-agent-aware-gateway/) | `src/gateway/` + `gateway/04-agent-aware-gateway` | 可复用推理网关 SDK、Session/Prefix KV Cache 粘性亲和、输入输出安全护栏、全栈双 SDK 切流与双端 `x-trace-id` 关联 |
| [05. 底层推理引擎实验室](/gateway/05-inference-engine-lab/) | `gateway/05-inference-engine-lab` | PagedAttention+CoW / Continuous Batching / PD 分离离线仿真 + 本地引擎 Prefill / Prefix Cache / 并发干扰 / Thinking 预算实测归因 |
