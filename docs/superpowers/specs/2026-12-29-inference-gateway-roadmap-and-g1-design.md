# 第 2 篇全栈推理网关路线规划与里程碑 1（目录对称重构 + G1 最小透明代理）— 设计规格

- **日期**：2026-12-29
- **目标范围（里程碑 1）**：
  1. **全仓对称重构**：将原 `stages/` → `harness/`、`docs/01~07` → `docs/harness/01~07`，与新增的 `gateway/`、`docs/gateway/` 形成完全对称的双篇架构；同步更新 `package.json`、`tsconfig.json`、`AGENTS.md`、`README.md`、`docs/index.md`、`docs/.vitepress/config.ts`、`docs/.vitepress/grammars/agent-console.json` 及既有章节源码直连与测试路径。
  2. **第 0 篇全栈架构升级与 ADR-0002**：更新 `docs/00-mental-model/index.md` 与 `architecture.md`，补齐「客户端 Harness ↔ 推理网关 ↔ 推理引擎（本地 Qwen）」五层全栈蓝图与职责边界；新增 `docs/adr/0002-harness-gateway-separation.md`。
  3. **第 2 篇第 1 阶段实战（`gateway/01-minimal-proxy/`）**：零外部 Web 框架，用原生 Node `http` + `fetch` 实现 OpenAI 兼容的最小零缓冲 SSE 透明推理网关（含旁路 TTFT/TPOT/Usage 观测、客户端断连级联取消上游推理、JSONL 访问日志与 `/gateway/metrics` 观测端点），配套单元测试、集成测试与主线教程 `docs/gateway/01-minimal-proxy/index.md`。
- **端到端验证目标**：基于本机 Apple Silicon + 标准 `mlx_lm.server` 挂载本地 Qwen 权重启动推理引擎，实测跑通 `gateway:01` 透明代理与 `harness:01`（改 `LLM_BASE_URL` 指向本地网关）的流式对话、TTFT/TPOT 指标采集与中断取消。

---

## 1. 背景与核心问题

前期完成的 `01 ~ 07` 阶段已经构建出一套完整的**客户端 Agent Harness**（Agent Loop、上下文工程、安全沙箱、长期记忆与 Skills/MCP、子 Agent 编排、无头事件流 SDK、Web GUI 与 Eval）。但在真实的生产级 Agent 系统中，仅有客户端 Harness 并不完整——客户端如果直接拿着上游密钥直连单个 LLM Provider，会立刻暴露出五类无法在客户端根治的工程问题：

1. **观测盲区**：端到端首字延迟（TTFT）、生成速度（TPOT / tok/s）、缓存命中与真实 Token 消耗分散在每个客户端进程里，缺乏统一的服务端访问日志与分位数监控。
2. **模型耦合与单点脆弱**：业务代码硬编码单一模型与上游地址；上游抖动、限流或本地算力过载时缺乏熔断与自动 Fallback。
3. **密钥泄露与失控风险**：真实上游 API Key 下发给客户端/终端存在泄露风险；Agent 陷入工具死循环或并发子 Agent 失控时，缺少服务端 RPM/TPM 限流与预算硬卡控。
4. **缺少面向 Agent 的服务端治理**：无法统一实施输入输出安全护栏（PII 脱敏 / Prompt Injection 检测），也无法利用 Session/Prefix 亲和路由最大化推理引擎的 KV Cache 命中率。
5. **底层推理引擎仍是黑盒**：不了解推理引擎侧的 Prefill / Decode、KV Cache / Prefix Cache、Continuous Batching 与 PD 分离，就无法归因长上下文 Agent 的 TTFT 抖动与吞吐瓶颈。

因此，本仓库从单线演进升级为**「第 0 篇全栈总览 + 第 1 篇 Harness 客户端渐进实战（01~07）+ 第 2 篇推理网关渐进实战（01~05）」**的双篇全栈教程，并统一沿用 **OpenAI 兼容协议**，最终将第 1 篇的 Harness 请求无缝切换至自研本地推理网关 + 本地部署的 Qwen 模型。

---

## 2. 仓库目录与站点对称重构

### 2.1 目标目录结构

```text
agent-tutorial/
├── docs/
│   ├── 00-mental-model/                  # 第 0 篇：全栈认知与五层架构（升级）
│   ├── harness/                          # 第 1 篇：Harness 客户端渐进实战（原 docs/01~07）
│   │   ├── 01-llm-and-chat/
│   │   ├── 02-agent-loop/
│   │   ├── 03-context-and-session/
│   │   ├── 04-tools-and-safety/
│   │   ├── 05-memory-and-extensions/
│   │   ├── 06-subagents/
│   │   └── 07-ui-and-observability/
│   ├── gateway/                          # 第 2 篇：推理网关渐进实战（新增）
│   │   └── 01-minimal-proxy/             # 里程碑 1 落地；02~05 随后续里程碑逐章新增
│   ├── notes/                            # 学习笔记与底层原理延伸
│   ├── adr/                              # 架构决策记录（新增 0002）
│   └── superpowers/                      # 设计规格与实施计划历史归档（不改旧文档路径）
├── harness/                              # 第 1 篇独立可运行代码（原 stages/）
│   ├── 01-chatbot/
│   ├── 02-mini-agent/
│   ├── 03-session-context/
│   ├── 04-tools-safety/
│   ├── 05-memory-skills/
│   ├── 06-subagents/
│   └── 07-event-stream-ui/
├── gateway/                              # 第 2 篇独立可运行代码（新增）
│   └── 01-minimal-proxy/                 # 里程碑 1 落地；02~05 随后续里程碑逐章新增
├── src/
│   ├── mini-agent/                       # 第 1 篇沉淀的无头 Harness SDK
│   └── gateway/                          # 第 2 篇在 G4 沉淀的可复用推理网关 SDK（预留）
└── evals/                                # 自动化回归评测集（支持直连或经由本地推理网关）
```

### 2.2 迁移变更清单与零破坏检查

1. **目录迁移（使用 `git mv` 保留完整历史）**：
   - `stages/` → `harness/`
   - `docs/01-llm-and-chat` ~ `docs/07-ui-and-observability` → `docs/harness/01-llm-and-chat` ~ `docs/harness/07-ui-and-observability`
2. **代码内部路径修正**：
   - `harness/05-memory-skills/skills.test.ts` 中 `path.resolve(process.cwd(), 'stages/05-memory-skills/demo-skills')` 更新为 `'harness/05-memory-skills/demo-skills'`。
   - `harness/07-event-stream-ui/` 对 `../../src/mini-agent/...` 的相对引用层级不变（仍为 2 层目录），无需改动。
3. **脚本与工程配置统一**：
   - `tsconfig.json`：`include` 中的 `"stages/**/*.ts"` 替换为 `"harness/**/*.ts"` 与 `"gateway/**/*.ts"`。
   - `package.json`：
     - `harness:01` ~ `harness:07`、`harness:07:web`
     - `test:harness04` ~ `test:harness07`、`test:sdk`
     - `gateway:01`、`test:gateway01`
     - `eval`、`eval:live`、`typecheck`、`docs:dev`、`docs:build`、`docs:preview`
   - `.gitignore`：新增 `.gateway-logs/`，忽略运行期临时生成的网关 JSONL 访问日志。
   - `.env.example`：保留 `LLM_*` 配置（并补充指向本地推理网关的注释示例），新增 `GATEWAY_HOST`、`GATEWAY_PORT`、`GATEWAY_UPSTREAM_URL`、`GATEWAY_UPSTREAM_API_KEY`、`GATEWAY_UPSTREAM_MODEL`、`GATEWAY_LOG_DIR`。
4. **文档与站点配置同步**：
   - `docs/.vitepress/config.ts`：
     - 侧边栏分为三组：「第 0 篇：认知与架构」「第 1 篇：Harness 客户端渐进实战」「第 2 篇：推理网关渐进实战」（第 2 篇仅挂载已完成的 `/gateway/01-minimal-proxy/`，保证零死链）。
     - `/adr/` 侧边栏补充 `0002: 客户端 Harness 与推理网关职责分离`。
   - `docs/harness/01~07/index.md`：
     - 全部 `<<< @/../stages/...` 更新为 `<<< @/../harness/...`（VitePress 中 `@` 指向 `docs/`，因此 `@/../harness/...` 准确指向仓库根目录 `harness/...`）。
     - 同步更新各章正文的源码路径索引、目录树与 `npm run harness:0X` 命令。
   - `docs/index.md`、`README.md`、`AGENTS.md`：更新仓库定位、双篇目录边界、脚本命名规范与提交前缀规范（支持 `feat(harness-0X):` / `feat(gateway-0X):`）。
   - `docs/.vitepress/grammars/agent-console.json`：补充 `[Gateway]` 控制台运行时事件标签高亮规则。

---

## 3. 第 0 篇全栈架构升级与第 2 篇 5 阶段蓝图

### 3.1 五层全栈 Agent 架构（更新至 `docs/00-mental-model/`）

将原有的四层架构图（UI → Runtime → Providers）升级为完整五层端到端架构：

```text
[1] 交互层 (UI / Clients)            CLI / Web GUI / Webhook / Bot
        ↕  上行指令 & 下行 AgentEvent 流
[2] 客户端 Harness (Agent Runtime)   harness/ + src/mini-agent/
        │  Agent Loop / 上下文压缩 / 工具沙箱 / 记忆与 Skills / 子 Agent / 客户端 Trace & Eval
        ↕  OpenAI 兼容协议 (HTTP + SSE, 携带虚拟 Key 与 x-trace-id)
[3] 推理网关 (Inference Gateway)     gateway/ + src/gateway/
        │  零缓冲 SSE 透传 / TTFT&TPOT 观测 / 多上游路由与熔断容灾 /
        │  虚拟 Key 鉴权与 RPM·TPM 限流 / 预算计费 / Prompt Cache 亲和与安全护栏
        ↕  OpenAI 兼容协议 (可对接本地推理引擎或云端 Provider)
[4] 推理引擎 (Inference Engine)      本地 mlx-lm (Apple Silicon) / Ollama / vLLM / SGLang
        │  Chat Template / Prefill & Decode / KV Cache & Prefix Cache / Continuous Batching
        ↕  权重加载与张量计算
[5] 模型权重 (Foundation Models)     本地量化 Qwen MoE / 云端大模型
```

**职责边界原则（同步沉淀为 `docs/adr/0002-harness-gateway-separation.md`）**：
- **客户端 Harness 负责「单次任务的智能编排与本地环境交互」**：维护对话上下文、执行本地工具与沙箱审批、调度子 Agent、做客户端体验级事件流。
- **推理网关负责「跨客户端的流量治理、安全隔离与算力抽象」**：托管真实上游密钥、虚拟模型映射与故障切换、多租户限流与预算硬卡控、统一观测指标与内容安全护栏。
- **推理引擎负责「模型前向推理与显存/批处理调度」**：KV Cache 显存管理、Prefix Cache 复用、Prefill/Decode 并发调度。

### 3.2 第 2 篇「推理网关渐进实战」5 阶段总路线

| 阶段 | 代码目录 | 教程目录 | 核心演进 |
| :--- | :--- | :--- | :--- |
| **G1（本里程碑）** | `gateway/01-minimal-proxy` | `docs/gateway/01-minimal-proxy` | 本地 Qwen（`mlx-lm`）接入 + 零缓冲 OpenAI 兼容 SSE 透明代理 + 旁路观测（TTFT / TPOT / Usage / JSONL 日志）+ 断连级联取消 |
| **G2** | `gateway/02-routing-resilience` | `docs/gateway/02-routing-resilience` | 逻辑模型路由表（alias → upstream）+ 权重分发 + 超时重试 + 健康探针 + 熔断器与主备自动 Fallback |
| **G3** | `gateway/03-auth-ratelimit-budget` | `docs/gateway/03-auth-ratelimit-budget` | 虚拟 API Key (`gw-...`) 签发鉴权 + RPM/TPM 双维令牌桶限流 + 租户预算硬卡控与账单统计 |
| **G4** | `gateway/04-agent-aware-gateway` | `docs/gateway/04-agent-aware-gateway` | Session/Prefix 亲和路由 + 输入输出安全护栏 + `x-trace-id` 端到端串联 + 沉淀 `src/gateway/` + 第 1 篇 Harness 完整切流验证 |
| **G5** | `gateway/05-inference-engine-lab` | `docs/gateway/05-inference-engine-lab` | 本地 Qwen 实测 Prefill/Decode 与 Prefix Cache 收益 + TypeScript 可视化模拟器（Continuous Batching / PagedAttention / PD 分离） |

---

## 4. `gateway/01-minimal-proxy` 详细设计

### 4.1 目录与职责切分

```text
gateway/01-minimal-proxy/
├── types.ts          # 配置、访问日志、SSE 旁路快照与聚合指标类型定义
├── sse-tap.ts        # 零缓冲 SSE 旁路增量解析器与非流式响应解析器（纯计算，零 I/O）
├── sse-tap.test.ts   # sse-tap 单元测试
├── logger.ts         # AccessLogStore：JSONL 落盘 + 内存环形缓冲 + 分位数统计（p50/p95 TTFT）
├── proxy.ts          # createMinimalProxyServer：原生 Node HTTP 代理内核（可注入 fetch）
├── proxy.test.ts     # 端到端 HTTP 代理集成测试（含真实 openai SDK 客户端测试）
└── index.ts          # CLI 启动入口（读取 .env 与 CLI 参数，打印实时单行观测日志）
```

每个文件保持单一职责，所有跨模块交互通过明确类型接口完成，便于独立单测与后续 G2~G4 演进复用。

### 4.2 核心数据结构（`types.ts`）

```ts
export interface GatewayConfig {
  host: string;                  // 默认 '127.0.0.1'
  port: number;                  // 默认 3100
  upstreamUrl: string;           // 例如 'http://127.0.0.1:8080/v1'（自动去除尾部斜杠）
  upstreamApiKey?: string;       // 可选；本地 mlx_lm.server 无需 Key，云端上游自动加 Bearer
  defaultUpstreamModel?: string; // 可选；客户端未传 model 或启用 forceUpstreamModel 时使用
  forceUpstreamModel?: boolean;  // 默认 false；为 true 时强制改写发往上游的 model 字段
  requestTimeoutMs: number;      // 默认 120_000（本地大模型长上下文 Prefill 需留足超时）
  maxBodyBytes: number;          // 默认 4 * 1024 * 1024（4MB 请求体上限，防止内存打爆）
  logDir?: string;               // 可选；默认 '.gateway-logs'，单测可传 undefined 关闭落盘
}

export type RequestOutcome =
  | 'ok'
  | 'upstream_error'
  | 'client_aborted'
  | 'timeout'
  | 'bad_request';

export interface GatewayRequestLog {
  requestId: string;             // 'gwreq-<timestamp>-<rand>' 或沿用客户端 x-request-id
  timestamp: string;             // ISO 8601
  method: string;
  path: string;
  clientModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: RequestOutcome;
  ttftMs: number | null;         // 首有效 Token 耗时（流式与非流式均记录；无生成时为 null）
  totalMs: number;               // 端到端总耗时
  tpotMs: number | null;         // (totalMs - ttftMs) / (completionTokens - 1)
  tokensPerSec: number | null;   // completionTokens / ((totalMs - ttftMs) / 1000)（无 ttft 时退化用 totalMs）
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  toolCallCount: number;
  finishReason: string | null;
  errorMessage?: string;
}

export interface GatewayMetricsSummary {
  totalRequests: number;
  okRequests: number;
  errorRequests: number;
  abortedRequests: number;
  streamRequests: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  avgTokensPerSec: number | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
}
```

### 4.3 零缓冲 SSE 旁路解析器（`sse-tap.ts`）

网关绝不能为了统计指标而 `await upstreamRes.text()` 缓存整包——那会把流式退化为非流式、让 TTFT 暴涨到 `totalMs`。

`SseTapParser` 作为**纯内存旁路解析器**运行在流式转发循环旁边：

1. **增量 UTF-8 与帧切分**：内部持有 `new TextDecoder('utf-8')`（使用 `{ stream: true }` 处理中文多字节字符跨 TCP 分片截断）和 `lineBuffer: string`，按 `\n` 切分并兼容 `\r\n`。
2. **数据行提取**：忽略空行和注释行（`: ...`），提取 `data:` 后的载荷；遇到 `[DONE]` 标记 `done = true`；遇到非 JSON 脏行安全忽略，绝不中断主转发流。
3. **首字时间（TTFT）判定**：仅在尚未记录 `firstTokenAt` 且满足以下任一条件时触发 `firstTokenAt = now()`：
   - `delta.content` 为非空字符串
   - `delta.reasoning_content`（或 `delta.reasoning`）为非空字符串（兼容 Qwen3 / DeepSeek 推理思考流）
   - `delta.tool_calls` 数组非空且包含增量 `id` / `function.name` / `function.arguments`
4. **用量与元数据提取**：
   - 解析 `chunk.usage`（`prompt_tokens`、`completion_tokens`、`total_tokens`、`prompt_tokens_details?.cached_tokens`）。
   - 用 `Set<number>` 统计不同 `tool_calls[].index` 数量得到 `toolCallCount`。
   - 记录最后一个非空的 `choices[0].finish_reason`。
5. **非流式辅助函数 `parseNonStreamResponse(bodyText)`**：解析完整 JSON 响应中的 `usage`、`choices[0].finish_reason`、`choices[0].message.tool_calls?.length` 与内容非空判定。
6. **指标派生公式**：
   - `ttftMs`：流式请求为 `firstTokenAt !== null ? Math.max(0, firstTokenAt - startedAt) : null`；非流式请求在有有效生成内容/工具调用时等于 `totalMs`，否则为 `null`。
   - `tpotMs`：仅流式请求在 `ttftMs !== null && completionTokens !== null && completionTokens > 1 && totalMs > ttftMs` 时计算 `(totalMs - ttftMs) / (completionTokens - 1)`（保留 2 位小数）；其余情况为 `null`。
   - `tokensPerSec`：当 `completionTokens !== null && completionTokens > 0` 时，流式请求优先按解码阶段耗时 `genMs = totalMs - (ttftMs ?? 0)`（若 `genMs > 0`）计算 `completionTokens / (genMs / 1000)`，非流式或 `genMs <= 0` 时退化用 `totalMs` 计算。

### 4.4 访问日志与指标汇总（`logger.ts`）

- `AccessLogStore` 维护：
  - 内存环形数组（默认容量 `200` 条），支持 `getRecent(limit)` 倒序返回最近记录。
  - 累计计数器 + TTFT 样本数组（最多保留最近 `1000` 个非空 TTFT 样本），用于精确计算 `ttftP50Ms` / `ttftP95Ms`（线性排序取分位索引）。
  - 当配置了 `logDir` 时，异步/同步追加写入 `<logDir>/access.jsonl`（每条一行标准 JSON，目录不存在时自动 `mkdirSync(..., { recursive: true })`）。
- 提供可选 `onLog?: (entry: GatewayRequestLog) => void` 回调，供 `index.ts` 在终端实时打印单行观测摘要。

### 4.5 HTTP 代理内核（`proxy.ts`）

提供 `createMinimalProxyServer(config, deps?)`，其中 `deps` 支持注入 `fetchFn`、`nowFn` 与 `logStore`，确保单元测试完全确定性、不依赖外部网络。

#### 路由与协议契约

| 路由 | 行为 |
| :--- | :--- |
| `GET /health` | 返回 `200` `{ status: "ok", upstream: config.upstreamUrl }` |
| `GET /v1/models` | 透明转发至 `${upstreamUrl}/models`；若上游返回非 200 且配置了 `defaultUpstreamModel`，降级返回标准 OpenAI models 列表 JSON |
| `POST /v1/chat/completions` | 核心推理代理入口（支持流式 SSE 与非流式 JSON） |
| `GET /gateway/metrics` | 返回 `GatewayMetricsSummary` JSON |
| `GET /gateway/logs?limit=20` | 返回最近 N 条 `GatewayRequestLog`（`limit` 限幅 `1..200`） |
| 其他路径 | 返回 OpenAI 规范的 `404` 错误 JSON |

#### `POST /v1/chat/completions` 执行流与错误边界

1. **读请求体并做大小与格式校验**：
   - 超出 `maxBodyBytes` 返回 `413` OpenAI 错误 JSON。
   - JSON 解析失败、非对象或 `messages` 非非空数组 → 返回 `400 invalid_request_error`，记录 `outcome: 'bad_request'`。
2. **请求改写（最小侵入）**：
   - 保留原始所有字段（`tools`、`tool_choice`、`temperature`、`max_tokens`、`top_p` 等全部原样透传）。
   - 若 `body.model` 缺失且配置了 `defaultUpstreamModel`，填入 `defaultUpstreamModel`；若配置了环境变量强制模型覆盖（`GATEWAY_FORCE_MODEL=true`），则改写 `model`。
   - 若 `body.stream === true` 且未显式传入 `body.stream_options`，自动补齐 `stream_options: { include_usage: true }`，确保 OpenAI 兼容上游（含 `mlx_lm.server`）在流尾回传真实 Token Usage。
3. **请求头与鉴权透传**：
   - 生成 `requestId`（优先复用客户端 `x-request-id`，否则生成 `gwreq-...`）。
   - 发往上游的 `Authorization` 头：优先使用网关配置的 `config.upstreamApiKey`；若网关未配置，则透传客户端发来的 `Authorization` 头（本地 `mlx_lm.server` 两者皆可省略）。
4. **超时与客户端断连级联取消（关键不变量）**：
   - 创建 `upstreamAbort = new AbortController()`，同时绑定两个取消源：
     - **客户端中途断连**：监听 `res.on('close', ...)`（注意必须是 `res.on('close')` 且检查 `!res.writableEnded`，不可监听 `req.on('close')`，因为 POST 请求体读完就会触发 `req.close`！）。若触发则标记 `clientAborted = true` 并立即 `upstreamAbort.abort()`。
     - **请求超时定时器**：`setTimeout(() => { timedOut = true; upstreamAbort.abort(); }, config.requestTimeoutMs)`，在 `finally` 中 `clearTimeout`。
5. **响应透传**：
   - **上游非 2xx**：读取上游错误文本，原样透传状态码与 `content-type`（附带 `x-request-id`），记录 `outcome: 'upstream_error'` 与 `errorMessage`。
   - **流式响应（`stream === true` 且上游返回 `text/event-stream`）**：
     - 立即 `res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-request-id': requestId })` 并 `res.flushHeaders()`。
     - 通过 `upstreamRes.body.getReader()` 逐块读取 `Uint8Array`：**先 `res.write(chunk)` 立即转发**，同时喂给 `tap.feed(chunk)` 旁路采集指标；若下游背压（`res.write` 返回 `false`），等待 `drain`（同时监听 `close` 防止死等）。
     - 流结束后调用 `tap.flush()`、`res.end()`，写入 `GatewayRequestLog`。
   - **非流式响应**：
     - 读取上游 JSON 响应体，调用 `parseNonStreamResponse()` 提取 `usage` 与 `finishReason`，附加 `x-request-id` 与 `x-gateway-total-ms` 头后写回客户端，记录 `GatewayRequestLog`。
6. **网络层异常处理**：
   - 若 `clientAborted` 为真：静默结束连接（不再写入已关闭的 `res`），记录 `outcome: 'client_aborted'`。
   - 若 `timedOut` 为真：若响应头尚未发出，返回 `504` OpenAI 错误 JSON；记录 `outcome: 'timeout'`。
   - 其他上游网络错误（如 `ECONNREFUSED`）：若响应头尚未发出，返回 `502` OpenAI 错误 JSON（提示检查 `upstreamUrl` 是否启动）；记录 `outcome: 'upstream_error'`。

### 4.6 本地 Qwen 推理引擎对接方案（通用、零私软绑定）

在文档与代码中使用完全标准的开源推理引擎启动方式（与具体桌面工具彻底解耦）：

- **Apple Silicon（MLX）**：使用标准 `mlx_lm.server` 启动本地量化 Qwen 权重：
  ```bash
  python3 -m mlx_lm server \
    --model /path/to/local-qwen-mlx-weights \
    --host 127.0.0.1 \
    --port 8080 \
    --prompt-cache-size 4
  ```
- **通用跨平台替代**：同样一行环境变量即可对接 Ollama（`http://127.0.0.1:11434/v1`）、vLLM（`http://127.0.0.1:8000/v1`）或任意云端 OpenAI 兼容端点。
- **与第 1 篇 Harness 联动验证**：只需将 `.env` 或命令行环境变量设为 `LLM_BASE_URL=http://127.0.0.1:3100/v1`，即可让 `npm run harness:01`（乃至 `harness:07`）零代码修改地经由本地网关访问本地 Qwen。

---

## 5. 测试与验证策略

1. **静态检查**：`npm run typecheck` 覆盖 `harness/`、`gateway/`、`src/`、`evals/`、`docs/.vitepress/` 全部零报错。
2. **既有回归**：运行 `npm run test:harness04`、`test:harness05`、`test:harness06`、`test:harness07`、`test:sdk`、`npm run eval`，确认目录迁移对第 1 篇零回归。
3. **G1 单元测试（`gateway/01-minimal-proxy/sse-tap.test.ts`）**：
   - 中文 UTF-8 多字节字符被拆在两个 `Uint8Array` 分片边界时不乱码。
   - SSE 事件被拆成半行 / 连续多行粘包时仍能准确解析。
   - `delta.content`、`delta.reasoning_content`、`delta.tool_calls` 均能准确锁定 TTFT。
   - 准确提取 `usage`、`cached_tokens`、`toolCallCount`、`finishReason` 与 `TPOT` / `tokensPerSec`。
   - 遇到非法 JSON 行或 `[DONE]` 后尾随换行不抛异常。
4. **G1 集成测试（`gateway/01-minimal-proxy/proxy.test.ts`）**：
   - 启动本地 Mock 上游 HTTP Server + `createMinimalProxyServer`：
     - **零缓冲证明**：Mock 上游发完第 1 个 SSE chunk 后挂起等待信号，客户端必须在收到第 1 个 chunk 后再放行第 2 个 chunk（如果代理缓冲整包会直接死锁超时，从而用确定性测试证明真正零缓冲透传）。
     - **真实 `openai` SDK 兼容测试**：用 `new OpenAI({ apiKey: 'test', baseURL: 'http://127.0.0.1:<port>/v1' })` 实测流式与非流式 `chat.completions.create`，验证自动注入 `include_usage`、TTFT/TPOT 统计与 `.gateway-logs/access.jsonl` 落盘。
     - **客户端断连级联取消**：客户端收到首包后主动断开 TCP 连接，断言 Mock 上游端立刻收到连接中断事件，且日志记录 `outcome: 'client_aborted'`。
     - **错误路径**：上游 500 透传、上游连接拒绝返回 502、非法 JSON 请求体返回 400、超时返回 504、`/gateway/metrics` 与 `/gateway/logs` 返回准确统计。
5. **本机真实 Qwen 端到端实测**：
   - 启动标准 `mlx_lm.server` 加载本地 Qwen MoE 权重 + 启动 `npm run gateway:01`。
   - 使用 `curl` 和 `harness:01`（指向 `http://127.0.0.1:3100/v1`）发起真实流式对话，实测记录真实 TTFT、TPOT、tokens/s、`/gateway/metrics` 输出，并将真实交互整理写入 `docs/gateway/01-minimal-proxy/index.md` 的 `agent-console` 实录。
   - 实测结束后关闭临时进程并清理 `.gateway-logs/` 等临时运行产物。
6. **站点构建验证**：`npm run docs:build` 零报错、零死链构建通过。
