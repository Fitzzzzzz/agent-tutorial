# LLM 客户端 SDK vs Agent SDK，以及 OpenAI 与 Anthropic 协议差异

- **日期**：2026-12-02
- **起因**：在查看 `package.json` 依赖时产生的一个关键问题——既然我们要从零手写 Agent，为什么项目里还依赖了 `openai` 模块？如果换成 Anthropic 协议又会依赖什么？

## 1. 先分清两层完全不同的「SDK」

在 AI 工程生态里，“SDK” 这个词经常同时指代两层职责完全不同的库，很容易混淆：

| 层次 | OpenAI 生态 | Anthropic 生态 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **模型 API 客户端**<br>（薄 HTTP/SSE 封装） | `openai` | `@anthropic-ai/sdk` | 发 HTTP 请求、解析 SSE 流式分片、提供 TS 类型、处理 429/5xx 重试与超时；**不包含 Agent Loop** |
| **Agent SDK**<br>（高阶运行时框架） | `@openai/agents` | `@anthropic-ai/claude-agent-sdk` | 内置 Agent Loop、工具执行编排、上下文压缩、权限确认、子 Agent 调度等运行时能力 |

本项目依赖 `openai` 只是把它当成**传输层 HTTP/SSE 客户端**使用——真正属于 Agent 的核心逻辑（Loop、工具调用与错误自愈、上下文工程、安全审批、子 Agent）全部由我们自己在 `harness/`、`gateway/` 和 `src/` 里从零实现。

## 2. `openai` 模块底层到底帮我们做了什么？

调用 `client.chat.completions.create({ ..., stream: true })` 本质上只是发了一条标准 HTTP POST 请求：

```http
POST ${LLM_BASE_URL}/chat/completions
Authorization: Bearer ${LLM_API_KEY}
Content-Type: application/json

{ "model": "...", "messages": [...], "tools": [...], "stream": true }
```

它帮我们省去了 4 件繁琐的传输层杂活：
1. **SSE（Server-Sent Events）流式解析**：把底层的 `ReadableStream<Uint8Array>` 处理成 `for await (const chunk of stream)`，省去 UTF-8 跨 chunk 边界拼接、`data: [DONE]` 判断等细节。
2. **完整的 TypeScript 类型定义**：如 `ChatCompletionMessageParam`、`ChatCompletionTool`、`ChatCompletionMessageToolCall`。
3. **生产级 HTTP 健壮性**：超时控制、429 / 5xx 指数退避重试与结构化错误类。
4. **兼容协议生态复用**：DeepSeek、通义千问、OpenRouter、本地 Ollama 等都兼容 OpenAI 协议，换 `baseURL` 即可复用。

> **思考**：如果追求彻底零第三方 AI 依赖，用 Node 22 原生 `fetch` + 一个 ~60 行的 `AsyncGenerator` SSE 解析器也完全可以替换掉 `openai`。保留它只是为了把精力集中在 Agent 核心架构，而不是反复手写 HTTP 重试和协议类型。

## 3. OpenAI 协议 vs Anthropic 协议的核心差异

这也是我们在[目标架构](/00-mental-model/architecture)中预留 **Provider 适配层**的原因——两套主流协议虽然思想一致，但线上传输结构有显著区别：

| 维度 | OpenAI 协议 (`openai`) | Anthropic 协议 (`@anthropic-ai/sdk`) |
| :--- | :--- | :--- |
| **Endpoint** | `POST /v1/chat/completions` | `POST /v1/messages` |
| **System Prompt** | 放在 `messages[0]`（`role: "system"`） | 顶层独立参数 `system: "..."` |
| **消息内容模型** | `content` 通常是字符串 + 独立的 `tool_calls` 字段 | 统一为 **Content Blocks 数组**（`text` / `thinking` / `tool_use` / `tool_result`） |
| **工具结果回喂** | 独立角色 `role: "tool"` + `tool_call_id` | 放在 `role: "user"` 消息内的 `tool_result` block（带 `tool_use_id`） |
| **流式事件模型** | 统一 `choices[0].delta` 增量块 | 细粒度生命周期事件（`content_block_start` / `content_block_delta` / `content_block_stop`） |
| **Prompt Cache** | 服务端自动前缀缓存 | 支持显式 `cache_control: { type: "ephemeral" }` 断点控制 |

## 4. 对后续架构设计的启发

后期将运行时抽象进 `src/` 时，**Agent Loop 不应该直接依赖 `openai` 或 `@anthropic-ai/sdk` 的原始消息类型**，而应该定义一套内部精简的 `InternalMessage` 与 `LLMStreamEvent`，由最底层的 `ProviderAdapter` 负责双向翻译。这样替换底层模型协议时，上层所有 Agent 逻辑一行都不用改。
