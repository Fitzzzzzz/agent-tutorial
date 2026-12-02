# 目标架构与核心设计原则

即使第 1 阶段只有几十行代码，提前确定终局分层架构，可以保证后续每一章都在“往骨架里填肉”，而不是推倒重写。

## 四层目标架构

```mermaid
flowchart TB
  subgraph UI["交互层 (UI / Clients)"]
    direction LR
    CLI["CLI / TUI"]
    Web["Web GUI"]
    Hook["Webhook / Bot"]
  end

  subgraph Runtime["核心运行时 (Agent Runtime / src/mini_agent)"]
    direction TB
    Loop["Agent Loop（状态机 / 重试 / 熔断）"]
    Context["Context Engine（组装 / 压缩 / 缓存优化）"]
    Orch["Orchestrator（子 Agent 与上下文隔离）"]
    Tools["Tools & Safety（注册 / 审批 / 沙箱）"]
    Memory["Session & Memory（持久化 / 长期记忆）"]
    Obs["Observability（Trace / Eval）"]

    Loop --> Context
    Loop --> Tools
    Loop --> Orch
    Context --> Memory
    Loop -.-> Obs
    Tools -.-> Obs
  end

  subgraph Providers["模型层 (LLM Providers)"]
    direction LR
    OpenAI["OpenAI"]
    DeepSeek["DeepSeek"]
    OpenRouter["OpenRouter"]
    Ollama["本地 Ollama"]
  end

  UI -- "上行指令: user_input / approve / cancel" --> Runtime
  Runtime -- "下行事件流: text_delta / tool_call / need_approval" --> UI
  Runtime -- "OpenAI 兼容协议适配层" --> Providers
```

## 贯穿全项目的 4 条设计原则

1. **协议解耦（OpenAI 兼容接口）**：所有阶段通过环境变量 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 接入任意 OpenAI 兼容模型服务，随时切换云端或本地模型。
2. **核心无头化（Headless Core）**：从 Stage 03 往后逐步剥离 `console.log` 和 `readline`，核心只通过异步事件流与外部通信。
3. **单一真相源（Code as Docs）**：文档使用 VitePress `<<< @/../stages/...` 直接引入可运行源码片段，避免文档代码过期。
4. **渐进复杂度（YAGNI）**：前期每章控制在 100~350 行自包含代码，把单个概念讲透；后期再提炼进 `src/` 形成可复用 SDK。
