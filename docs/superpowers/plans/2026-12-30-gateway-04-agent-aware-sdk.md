# 第 2 篇第 04 章：Agent-Aware 网关、`src/gateway/` SDK 沉淀与第 1 篇全栈切流 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提炼可复用的无头推理网关 SDK `src/gateway/`（新增 Session/Prefix 亲和路由、输入/输出安全护栏与 `x-trace-id` 端到端链路关联），向后兼容升级 `src/mini-agent/` 透传追踪头，构建 `gateway/04-agent-aware-gateway/` CLI 与全栈联调 Demo，完成本地 Qwen4 真实双核闭环实测与第 04 章主线教程。

**Architecture:** 客户端 `src/mini-agent/` 在每步 LLM 请求自动注入 `x-trace-id`、`x-session-id`、`x-agent-step`；服务端 `src/gateway/` 执行 9 步 Agent-Aware 治理管线（`Auth → Body Parse → Guardrails(400/redact) → Route & Affinity → Model ACL → Dual RateLimit → Budget Reserve → Resilient Dispatch → Reconcile / Ledger / Output Secret Audit / Trace Index`），并通过 `GET /gateway/traces/:traceId` 与客户端 `.traces/<traceId>.jsonl` 实现双端拼合。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:http`, `node:crypto`, `node:fs`, `node:test`), OpenAI SDK (`openai`), VitePress + Mermaid + `agent-console` Shiki grammar。零新增 npm 依赖。

---

## Task Overview

- **Task 1**: 向后兼容升级 `src/mini-agent/` 透传 `x-trace-id` / `x-session-id` / `x-agent-step` + 单元测试，注册 `package.json` 脚本（`gateway:04`, `gateway:04:demo`, `test:gateway-sdk`, `test:gateway04`）与更新 `agent-console.json` / `.env.example`
- **Task 2**: 搭建 `src/gateway/` 基础模块（`types.ts`, `auth.ts`, `rate-limiter.ts`, `budget.ts`, `circuit-breaker.ts`, `sse-tap.ts`, `logger.ts`, `config.ts`）
- **Task 3**: TDD 实现 `src/gateway/guardrails.ts` + `guardrails.test.ts` 与 `src/gateway/router.ts`（Session/Prefix 亲和路由）+ `router.test.ts`
- **Task 4**: TDD 实现 `src/gateway/proxy.ts`（9 步 Agent-Aware 管线 + `/gateway/traces/:traceId`）与 `src/gateway/index.ts` 统一出口
- **Task 5**: 构建 `gateway/04-agent-aware-gateway/`（`index.ts` CLI + `fullstack-demo.ts` 双核联调脚本 + `fullstack.test.ts` 真 `MiniAgent` ↔ 真 `AgentGatewayServer` 全栈集成测试）
- **Task 6**: 本机真实 Qwen4-35B-A3B-4bit（`npm run gateway:00`）+ `npm run gateway:04` + `npm run gateway:04:demo` 全栈端到端实测
- **Task 7**: 撰写第 04 章主线教程 `docs/gateway/04-agent-aware-gateway/index.md`、更新 VitePress 侧边栏与第 0 篇路线表，执行全仓库回归验收

---

### Task 1: 升级 `src/mini-agent/` 追踪头透传并注册 G4 脚本

**Files:**
- Modify: `src/mini-agent/provider.ts`, `src/mini-agent/agent.ts`, `src/mini-agent/index.ts`, `src/mini-agent/agent.test.ts`
- Modify: `package.json`, `.env.example`, `docs/.vitepress/grammars/agent-console.json`

- [ ] 在 `src/mini-agent/provider.ts` 新增 `LlmCallMetadata` 接口与可选第 4 参数 `meta?: LlmCallMetadata`，在 `createOpenAIStreamProvider` 中自动构造 `x-trace-id`、`x-session-id`、`x-agent-step` 请求头传给 OpenAI SDK。
- [ ] 在 `src/mini-agent/agent.ts` 新增 `public readonly sessionId: string`（支持 `options.sessionId` 传入，默认生成 `sess-...`），在 `runTurn()` 调用 `this.provider(..., { traceId, sessionId: this.sessionId, step })`；在 `index.ts` 导出 `LlmCallMetadata`。
- [ ] 在 `src/mini-agent/agent.test.ts` 新增单测断言 `MiniAgent` 每步传递同一 `traceId`、`sessionId` 与递增 `step`。
- [ ] 在 `package.json` 注册 `gateway:04`、`gateway:04:demo`、`test:gateway-sdk`、`test:gateway04`；更新 `.env.example` 与 `agent-console.json`（新增 `Guardrail|Affinity` 标签与 `护栏|亲和` 状态键）。
- [ ] 验证 `npm run typecheck && npm run test:sdk && npm run eval` 全绿并提交 `feat(sdk): propagate x-trace-id and x-session-id headers from MiniAgent`。

---

### Task 2: 创建 `src/gateway/` 基础模块

**Files:**
- Create: `src/gateway/types.ts` (`#region gateway-sdk-types`)
- Create: `src/gateway/auth.ts`, `rate-limiter.ts`, `budget.ts`, `circuit-breaker.ts`, `sse-tap.ts`, `logger.ts`, `config.ts`

- [ ] 提炼并统一 `src/gateway/types.ts`（增加 `GuardrailConfig`、`GuardrailFinding`、`AffinityConfig`、`AffinityStatus`、`TraceCorrelationView` 及增强 `GatewayRequestLog` / `GatewayMetricsSummary` / `AgentGatewayConfig`）。
- [ ] 提炼 `auth.ts`、`rate-limiter.ts`、`budget.ts`、`circuit-breaker.ts`、`sse-tap.ts`（增加可选 `onTextDelta` 供流式输出密钥滑窗审计）、`logger.ts`（新增 `getByTraceId(traceId)` 与亲和/护栏聚合统计）、`config.ts`（新增护栏与亲和默认配置与 CLI/JSON 解析）。
- [ ] 验证 `npm run typecheck` 并提交 `feat(gateway-sdk): extract core gateway primitives, trace logger, and config into src/gateway`。

---

### Task 3: TDD 实现安全护栏 `guardrails.ts` 与亲和路由器 `router.ts`

**Files:**
- Create: `src/gateway/guardrails.test.ts` & `src/gateway/guardrails.ts` (`#region agent-guardrails`)
- Create: `src/gateway/router.test.ts` & `src/gateway/router.ts` (`#region sticky-router`)

- [ ] 先写 `guardrails.test.ts`（密钥/手机号/邮箱/身份证脱敏、原消息不可变、`block` 模式拦截、间接 Prompt Injection 仅扫 `user`/`tool` 不误报 `system`、跨 chunk 截断的 `OutputSecretAuditor` 滑窗检测）与 `router.test.ts`（`x-session-id` 亲和、`system+tools` 前缀 SHA-256 亲和、TTL 过期、故障后刷新粘性绑定）。
- [ ] 确认 TDD Red → 实现 → 运行 `npx tsx --test src/gateway/guardrails.test.ts src/gateway/router.test.ts && npm run typecheck` 100% PASS。
- [ ] 提交 `feat(gateway-sdk): implement input/output guardrails and session/prefix sticky router`。

---

### Task 4: 实现 `src/gateway/proxy.ts` 与 `src/gateway/index.ts`

**Files:**
- Create: `src/gateway/proxy.ts` (`#region agent-aware-pipeline`)
- Create: `src/gateway/index.ts`

- [ ] 实现 `createAgentGatewayServer`：在 G3 治理管线中集成 Guardrails（输入脱敏/阻断在限流与预算之前执行）、Session/Prefix 亲和路由与健康绑定更新、流式输出 `OutputSecretAuditor`、`x-trace-id`/`x-session-id`/`x-agent-step` 提取与透传，以及 Admin 保护的 `GET /gateway/traces/:traceId`。
- [ ] 创建 `src/gateway/index.ts` 统一导出完整网关 SDK。
- [ ] 验证 `npm run typecheck && npm run test:gateway-sdk` 并提交 `feat(gateway-sdk): implement Agent-Aware gateway server and SDK barrel export`。

---

### Task 5: 构建 `gateway/04-agent-aware-gateway/` CLI、双核 Demo 与全栈集成测试

**Files:**
- Create: `gateway/04-agent-aware-gateway/index.ts` (`#region gateway04-cli`)
- Create: `gateway/04-agent-aware-gateway/fullstack-demo.ts` (`#region fullstack-cutover`)
- Create: `gateway/04-agent-aware-gateway/fullstack.test.ts`

- [ ] 先写 `fullstack.test.ts`（真实 `MiniAgent` ↔ 真实 `createAgentGatewayServer` ↔ 2 个 Mock 副本）：验证多步工具调用共享 `x-trace-id` & `x-session-id`、第 1 步 `affinity=miss` → 第 2 步 `affinity=hit` 钉在同一副本、PII/密钥自动脱敏、Prompt Injection 阻断 `400`、虚拟 Key 鉴权与 `GET /gateway/traces/:traceId` 完整拼合客户端 `.traces/<traceId>.jsonl`！
- [ ] 实现 `index.ts` 与 `fullstack-demo.ts`。
- [ ] 验证 `npm run test:gateway-sdk && npm run test:gateway04 && npm run typecheck && npm run gateway:04 -- --help`（`BypassSandbox: true`）全部 PASS。
- [ ] 提交 `feat(gateway-04): add Agent-Aware CLI, MiniAgent full-stack cutover demo, and E2E integration tests`。

---

### Task 6: 本机真实 Qwen4 + `src/mini-agent/` + `src/gateway/` 全栈闭环实测

- [ ] 启动 `npm run gateway:00`（本地 Qwen4-35B-A3B-4bit）与 `npm run gateway:04 -- --admin-key gw-admin-demo-local`；
- [ ] 运行 `npm run gateway:04:demo` 发起真实多步工具任务（含测试手机号/模拟 `sk-...` 密钥，触发护栏脱敏 + 本地 Qwen4 工具调用 + Session 亲和 + 客户端 `.traces/` 与服务端 `/gateway/traces/:traceId` 双端拼合输出）；
- [ ] 停掉临时进程并清理 `.gateway-logs/` 与临时 `.traces/`。

---

### Task 7: 撰写第 04 章主线教程、更新导航并全量验收

**Files:**
- Create: `docs/gateway/04-agent-aware-gateway/index.md`
- Modify: `docs/.vitepress/config.ts`, `docs/00-mental-model/index.md`

- [ ] 编写教程（真实双核全栈实测 `agent-console` 实录 + 目录树 + Mermaid 双核 `x-trace-id` 全栈关联架构图与护栏/亲和时序图 + VitePress 源码直连 `src/gateway/` 与 `gateway/04-agent-aware-gateway/` + 动手实验 + 引出终章 `gateway/05-inference-engine-lab`）。
- [ ] 挂入 VitePress 侧边栏与第 0 篇路线表。
- [ ] 运行全仓库回归验收（`typecheck` + 全部 Harness/SDK/Gateway 测试 + `eval` + `docs:build`）100% PASS。
- [ ] 提交 `docs(gateway-04): add G4 Agent-Aware gateway, src/gateway SDK, and full-stack cutover tutorial`。
