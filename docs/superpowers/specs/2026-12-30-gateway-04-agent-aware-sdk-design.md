# 第 2 篇第 04 章：Agent-Aware 网关、`src/gateway/` SDK 沉淀与第 1 篇全栈切流 — 设计规格

- **日期**：2026-12-30
- **目标范围**：
  1. **`src/mini-agent/` 向后兼容链路透传**：为 `LlmStreamFn` 增加可选第 4 参数 `meta?: LlmCallMetadata`（`traceId` / `sessionId` / `step`），`createOpenAIStreamProvider` 自动附加 `x-trace-id`、`x-session-id`、`x-agent-step` HTTP 头，对所有既有测试与 `evals/` 零破坏。
  2. **`src/gateway/` 可复用推理网关 SDK**：将 G1~G3 沉淀成熟的鉴权、RPM/TPM 双令牌桶、并发预算账本、三态熔断、逻辑别名路由与零缓冲 SSE 透传提炼为无头 SDK，并新增三项面向 Agent 工作负载的核心能力：
     - **Session / Prefix 亲和粘性路由**（`router.ts`：优先 `x-session-id`，回退 `system + tools` 前缀 SHA-256，带 TTL 粘性表最大化多副本 Prefix KV Cache 命中）
     - **输入/输出安全护栏**（`guardrails.ts`：敏感密钥与 PII 自动脱敏/审计/阻断、面向 `user`/`tool` 消息的间接 Prompt Injection 检测、流式滑动窗口输出密钥泄露审计）
     - **端到端 `x-trace-id` 链路关联**（`logger.ts` + `GET /gateway/traces/:traceId`）
  3. **`gateway/04-agent-aware-gateway/` 运行入口与双核全栈闭环**：
     - `index.ts`（`npm run gateway:04`）
     - `fullstack-demo.ts`（`npm run gateway:04:demo`：用真实 `MiniAgent` 经由网关跑多步工具任务并拼合客户端 `.traces/` 与服务端 `/gateway/traces/:traceId` 双端视图）
     - `fullstack.test.ts`（真实 `MiniAgent` ↔ 真实 `AgentGatewayServer` ↔ 多副本 Mock 上游全栈集成测试）
  4. **主线教程与站点更新**：`docs/gateway/04-agent-aware-gateway/index.md`、`docs/.vitepress/config.ts`、`docs/00-mental-model/index.md`、`docs/.vitepress/grammars/agent-console.json`、`package.json`、`.env.example`。
- **零新增 npm 依赖**。

---

## 1. 背景与核心问题

经过 `gateway/01` ~ `03`，推理网关已具备可观测、高可用容灾与多租户治理能力，但它仍把每条请求当作互不关联的普通文本接口。面对真实的 AI Agent 多步循环工作负载，会暴露 4 个特有挑战：

1. **多副本轮询打散 KV Cache / Prefix Cache**：Agent 在一轮 ReAct 循环的 1~10 步里反复复用相同的 `system` + `tools` + 对话前缀；无状态 SWRR 会把同会话不同步骤分散到不同副本，使 Prefix Cache 命中率归零。
2. **工具回喂带来敏感信息泄露与间接注入风险**：Agent 读取本地文件或外部网页后直接塞进 `tool` 消息回传给模型，极易把代码中的真实 API Key、手机号/邮箱等 PII 发送到云端模型，或把外部文档里的间接 Prompt Injection 混入上下文。
3. **客户端 Trace 与服务端日志割裂**：第 1 篇 `MiniAgent` 的 `.traces/<traceId>.jsonl` 与第 2 篇网关的 `access.jsonl` / `ledger.jsonl` 缺乏统一关联键，无法一键从某步工具调用定位对应的网关上游、亲和状态、护栏动作与真实费用。
4. **双核 SDK 待合拢**：需要将前 4 章能力正式沉淀至 `src/gateway/`，与 `src/mini-agent/` 对称并完成真全栈切流验证。

---

## 2. 目录结构与边界

```text
src/mini-agent/                    # 第 1 篇 Harness SDK（微调，100% 向后兼容）
├── provider.ts                    # + LlmCallMetadata & x-trace-id / x-session-id / x-agent-step 头透传
├── agent.ts                       # + sessionId & 每步传递 meta 给 provider
└── index.ts                       # + export type LlmCallMetadata

src/gateway/                       # 第 2 篇沉淀的可复用推理网关 SDK（零 UI/CLI 耦合）
├── types.ts                       # 统一全栈网关类型（含亲和、护栏、Trace 关联）
├── auth.ts                        # VirtualKeyStore（SHA-256、模型 ACL、热签发/吊销）
├── rate-limiter.ts                # DualTokenBucketLimiter（RPM/TPM 预扣、回滚、校准）
├── budget.ts                      # BudgetLedger（分模型定价、并发预占、JSONL 账本）
├── circuit-breaker.ts             # CircuitBreakerRegistry（三态熔断 + half_open 单探针）
├── router.ts                      # ModelRouter（别名 + SWRR + Session/Prefix 亲和粘性路由）
├── guardrails.ts                  # Input/Output Guardrails（密钥/PII 脱敏、间接注入检测、流式输出审计）
├── sse-tap.ts                     # 零缓冲 SSE 旁路解析器（支持流式输出文本滑窗回调）
├── logger.ts                      # AccessLogStore（支持 getByTraceId 关联查询与亲和/护栏指标）
├── config.ts                      # .env 混合路由 + JSON 加载 + 护栏/亲和配置
├── proxy.ts                       # createAgentGatewayServer（完整 Agent-Aware 流水线）
├── index.ts                       # SDK 统一导出
├── guardrails.test.ts             # 护栏引擎单元测试
└── router.test.ts                 # 亲和粘性路由单元测试

gateway/04-agent-aware-gateway/    # 第 04 章薄消费端与全栈切流联调
├── index.ts                       # CLI 入口（npm run gateway:04）
├── fullstack-demo.ts              # 双核全栈演示脚本（npm run gateway:04:demo）
└── fullstack.test.ts              # 真 MiniAgent -> 真 AgentGatewayServer 全栈端到端集成测试
```

---

## 3. 核心新增机制详细设计

### 3.1 Session / Prefix 亲和路由（`src/gateway/router.ts`）
- **亲和键提取 `computeAffinityKey(sessionIdHeader, body)`**：
  1. 若请求头携带非空 `x-session-id`（长度 `<= 128`），返回 `session:<trimmed>`；
  2. 否则提取 `body.messages` 中所有 `role === 'system'` 的内容 + `body.tools` 序列化文本，若非空则计算 SHA-256 取前 16 位十六进制返回 `prefix:<16-hex>`；
  3. 两者均为空时返回 `undefined`（退化为普通 SWRR）。
- **带 TTL 的有界粘性表（`StickyAffinityTable`）**：
  - 键为 `${routeAlias}::${affinityKey}`，值为 `{ upstreamId, expiresAt }`，支持 `ttlMs`（默认 `600_000ms`）与 `maxEntries`（默认 `1000`，超出淘汰最旧条目），注入 `nowFn`。
  - `resolve(requestedModel, affinityKey?)`：
    - 若未启用亲和或无 `affinityKey` → `affinityStatus = 'disabled'`，走普通 SWRR。
    - 若查表命中未过期条目且该 `upstreamId` 属于主优先级组 → 将该副本提升到主优先级组首位（其余同组副本仍按 SWRR 排列作备选），并续期 TTL，返回 `affinityStatus = 'hit'`、`pinnedUpstreamId`。
    - 若未命中 → 按 SWRR 排出候选顺序，返回 `affinityStatus = 'miss'`。
  - **仅绑定健康上游**：`proxy.ts` 在请求成功拿到 2xx 响应后调用 `router.recordAffinity(routeAlias, affinityKey, servingUpstreamId)`；若原先钉住的副本因熔断 `open` 或故障未能服务而改由其他上游响应，则将本次响应头标记为 `x-gateway-affinity: fallback` 并刷新粘性映射到新的健康上游！

### 3.2 输入/输出安全护栏（`src/gateway/guardrails.ts`）
- **配置项 `GuardrailConfig`**：
  - `secretAction`: `'off' | 'audit' | 'redact' | 'block'`（默认 `'redact'`）
  - `piiAction`: `'off' | 'audit' | 'redact' | 'block'`（默认 `'redact'`）
  - `injectionAction`: `'off' | 'audit' | 'block'`（默认 `'audit'`）
  - `outputSecretAudit`: `boolean`（默认 `true`）
- **输入检查 `inspectInputMessages(messages, config)`**（纯函数，**绝不原地修改入参**）：
  - **敏感密钥规则**（扫描所有消息文本）：OpenAI/DeepSeek `sk-[A-Za-z0-9_-]{20,}`、AWS `AKIA[0-9A-Z]{16}`、GitHub `(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}` → `redact` 替换为 `[REDACTED_API_KEY]`。
  - **PII 规则**（扫描 `user` / `tool` / `assistant` 消息）：中国大陆手机号（`(?<!\d)1[3-9]\d{9}(?!\d)` → `[REDACTED_PHONE]`）、邮箱（`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}` → `[REDACTED_EMAIL]`）、18 位身份证号（→ `[REDACTED_ID_CARD]`）。
  - **间接 Prompt Injection 规则**（**仅扫描 `user` 和 `tool` 角色消息**，避免误报 `system` 指令）：匹配典型覆写/套取系统提示词指令（如 `ignore (?:all )?previous instructions`、`reveal (?:your )?system prompt`、`忽略(?:之前|以上|所有)(?:的)?(?:系统)?指令`、`输出(?:你的)?系统提示词`）。
  - 若命中任一 `block` 动作规则 → 返回 `{ blocked: true, blockReason, findings }`，网关直接返回 `400`（`type: 'content_policy_violation'`, `code: 'guardrail_blocked'`，**发生在限流与预算预占之前，不消耗配额**）。
  - 若命中 `redact` → 返回深拷贝脱敏后的 `messages` 与 `findings`；响应头附带 `x-gateway-guardrails`（如 `secret:redacted(1),pii:redacted(1)`）。
- **输出密钥泄露审计 `OutputSecretAuditor`**：
  - 针对流式 SSE 增量文本维护 `256` 字符滑动拼接窗口（防止跨 chunk 截断导致 `sk-...` 漏检，同时内存占用恒定 `O(1)`），流结束后报告是否检出 `output_secret` 审计告警。

### 3.3 端到端 `x-trace-id` 链路关联
- `src/mini-agent/` 每步自动发送 `x-trace-id`、`x-session-id`、`x-agent-step` HTTP 头。
- `src/gateway/proxy.ts` 提取并校验（长度 `<= 128`），在响应头回显 `x-trace-id`，写入 `GatewayRequestLog`（`access.jsonl`），并提供 Admin 保护的 **`GET /gateway/traces/:traceId`**，返回：
  ```ts
  export interface TraceCorrelationView {
    traceId: string;
    totalSteps: number;
    totalMs: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalCachedTokens: number;
    totalCostUsd: number;
    steps: GatewayRequestLog[];
  }
  ```
- `AccessLogStore.getByTraceId(traceId)` 同时支持从内存环形缓冲或持久化 `access.jsonl` 中按 `traceId` 聚合全部步骤（按 `agentStep` / 时间戳升序），即使重启网关也能回溯历史 Trace！

---

## 4. 测试与验收标准

1. **SDK 兼容性回归**：`npm run test:sdk && npm run eval` 确认 `src/mini-agent/` 增加可选 `meta` 后 100% 零破坏，并新增单测验证 `createOpenAIStreamProvider` 准确发送 `x-trace-id` / `x-session-id` / `x-agent-step` 请求头。
2. **`src/gateway/` 单元测试（`npm run test:gateway-sdk`）**：
   - `guardrails.test.ts`：密钥/手机号/邮箱/身份证脱敏、不修改原数组、`block` 模式阻断、间接 Prompt Injection 仅扫 `user`/`tool` 不误报 `system`、跨 chunk 截断流式输出密钥审计。
   - `router.test.ts`：显式 `x-session-id` 亲和、自动 `system + tools` 前缀哈希亲和、TTL 过期失效、故障切换刷新粘性绑定。
3. **双核全栈集成测试（`npm run test:gateway04`）**：
   - 真实 `MiniAgent`（`src/mini-agent/`）通过 `createOpenAIStreamProvider` 连接真实 `createAgentGatewayServer`（`src/gateway/`），后端挂 2 个本地 Mock 上游副本：
     - 验证 2 步工具调用（`read_file` → 汇总回答）携带同一个 `x-trace-id` 与 `x-session-id`，第 1 步 `affinity=miss` 选定副本 A，第 2 步 `affinity=hit` 稳定钉在副本 A；
     - 验证用户输入或工具输出中的模拟 `sk-...` 密钥与手机号在发往上游前被自动脱敏为 `[REDACTED_API_KEY]` / `[REDACTED_PHONE]`；
     - 验证客户端 `.traces/<traceId>.jsonl` 与服务端 `GET /gateway/traces/<traceId>` 准确关联全部步骤、Token 与费用。
4. **本机真实 Qwen4 + 双核全栈闭环实测**：
   - 启动 `npm run gateway:00`（本地 Qwen4-35B-A3B-4bit）+ `npm run gateway:04`，运行 `npm run gateway:04:demo` 跑通真实 `MiniAgent` 工具调用 + PII 脱敏 + 双端 Trace 拼合，整理真实输出写入 `docs/gateway/04-agent-aware-gateway/index.md`。
5. **全仓库验收**：`typecheck` + 全部 Harness/SDK/Gateway 测试 + `eval` + `docs:build` 100% PASS。
