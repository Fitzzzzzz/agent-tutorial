# 目标架构与核心设计原则

即使第 1 阶段只有几十行代码，提前确定终局分层架构，可以保证后续每一章都在“往骨架里填肉”，而不是推倒重写。

## 五层全栈目标架构

```mermaid
flowchart TB
  subgraph UI["1. 交互层 (UI / Clients)"]
    direction LR
    CLI["CLI / TUI"]
    Web["Web GUI"]
    Hook["Webhook / Bot"]
  end

  subgraph Runtime["2. 客户端 Harness 层 (Agent Runtime / harness/ + src/mini-agent)"]
    direction TB
    Loop["Agent Loop (状态机 / 重试 / 熔断)"]
    Context["Context Engine (组装 / 压缩 / 缓存优化)"]
    Orch["Orchestrator (子 Agent 与上下文隔离)"]
    Tools["Tools & Safety (注册 / 审批 / 沙箱)"]
    Memory["Session & Memory (持久化 / 长期记忆)"]
    Obs["Observability (Trace / Eval)"]

    Loop --> Context
    Loop --> Tools
    Loop --> Orch
    Context --> Memory
    Loop -.-> Obs
    Tools -.-> Obs
  end

  subgraph Gateway["3. 服务端推理网关层 (Inference Gateway / gateway/ + src/gateway)"]
    direction LR
    Proxy["零缓冲 SSE 透传与观测"]
    Router["多上游路由与熔断容灾"]
    Auth["虚拟 Key 鉴权与 RPM/TPM 限流"]
    Guard["Prompt Cache 亲和与安全护栏"]

    Auth --> Guard --> Router --> Proxy
  end

  subgraph Engine["4. 推理引擎层 (Inference Engine)"]
    direction LR
    Template["Chat Template 渲染"]
    Prefill["Prefill / Decode 调度"]
    KVCache["KV Cache & Prefix Cache"]
    Batch["Continuous Batching"]
    EngineBackends["本地 mlx-lm / Ollama / vLLM"]

    Template --> Prefill --> KVCache --> Batch
  end

  subgraph Models["5. 模型权重层 (Foundation Models)"]
    direction LR
    LocalWeights["本地量化 Qwen MoE"]
    CloudModels["云端大模型 (OpenAI / DeepSeek / 通义千问等)"]
  end

  UI -- "上行指令: user_input / approve / cancel" --> Runtime
  Runtime -- "下行事件流: text_delta / tool_call / need_approval" --> UI
  Runtime -- "OpenAI 兼容协议 (LLM_BASE_URL + 虚拟 Key)" --> Gateway
  Gateway -- "统一 OpenAI 协议调度 + 真实上游凭证" --> Engine
  Engine -- "加载权重 / 推理执行" --> Models
```

## 客户端 Harness vs 服务端推理网关 vs 推理引擎 职责边界对照表

很多初学者容易把重试、路由、限流、审计一股脑全写进客户端 Agent 代码里。下面这张表厘清三层各自不可替代的职责边界：

| 维度 | 客户端 Harness (`harness/` + `src/mini-agent`) | 服务端推理网关 (`gateway/` + `src/gateway`) | 底层推理引擎 (`mlx-lm` / Ollama / vLLM) |
| :--- | :--- | :--- | :--- |
| **关注范围** | 单次会话与单次任务闭环 | 跨用户、跨 Agent、跨上游的全局推理流量 | 单机/集群 GPU 显存与算力利用率 |
| **凭证与密钥** | 仅持有可随时吊销的虚拟 `LLM_API_KEY` | 集中保管真实上游 Provider Key，绝不下发到客户端 | 本地内网鉴权或无状态推理端点 |
| **路由与容灾** | 只关心逻辑模型名（如 `agent-default`、`agent-fast`） | 负责多上游权重路由、主备 Fallback、熔断器与全局退避 | 单模型或本地加载模型池执行 |
| **限流与预算** | 单任务步数熔断（防死循环）与上下文 Token 预算 | 全局/租户级 RPM/TPM 限流、Token 成本计费与硬预算卡控 | 并发槽位与显存队列调度（Continuous Batching） |
| **缓存与延迟** | 保持 System Prompt 与工具定义前缀稳定 | 负责 Prompt Cache 路由亲和（同会话粘性路由到同一上游节点） | 维护显存内 KV Cache / Prefix Cache，加速 Prefill 降 TTFT |
| **安全边界** | 本地工具权限审批与工作区沙箱（Human-in-the-loop） | 统一输入/输出安全护栏（PII 脱敏、敏感词拦截、全量审计日志） | 仅负责按 Token 分布采样生成 |

**为什么路由、密钥、限流、预算与安全护栏必须留在网关，而不是写在客户端？**
1. **安全不可信原则**：客户端运行在终端设备或个人工作站上，把真实上游 API Key 放进客户端意味着任何进程或成员都能绕过管控直接刷爆账单。
2. **全局视角原则**：单个客户端只看得到自己的请求，无法感知整个团队或其他子 Agent 并发打向同一上游造成的 429 限流、配额超支或上游机房故障。
3. **热更新与治理原则**：切换备用模型、调整限流阈值、下发新的敏感信息拦截规则，在网关层只需改配置即可对所有 CLI、Web GUI 和 Bot 瞬间生效，无需逐个升级客户端。

## 贯穿全项目的 4 条设计原则

1. **协议解耦与零改动切流（OpenAI 兼容接口）**：客户端 Harness（`harness/`、`src/mini-agent/`）与服务端推理网关（`gateway/`、`src/gateway/`）统一采用 OpenAI 兼容协议。第 1 篇任意章节都只需将 `.env` 中的 `LLM_BASE_URL` 指向本地网关并替换为虚拟 `LLM_API_KEY`，即可零代码改动切流接入网关，并在云端模型与本地 `mlx-lm` / Ollama / vLLM 之间自由切换。
2. **核心无头化（Headless Core）**：客户端侧从 `harness/03` 起逐步剥离 `console.log` 和 `readline`，核心只通过异步事件流与外部通信；网关侧坚持核心中间件与 HTTP 框架解耦，方便复用与单元测试。
3. **单一真相源（Code as Docs）**：教程文档使用 VitePress `<<< @/../harness/...` 与 `<<< @/../gateway/...` 直接引入真实可运行源码片段，确保文档代码与仓库源码永不脱节。
4. **渐进复杂度（YAGNI）**：每个演进章节保持独立可运行的最小闭环，把单个工程概念讲透；成熟后再分别提炼进 `src/mini-agent/` 与 `src/gateway/` 形成可复用核心运行时。
