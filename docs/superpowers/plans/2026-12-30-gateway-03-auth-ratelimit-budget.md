# 第 2 篇第 03 章：虚拟 Key 鉴权、RPM/TPM 双维限流与预算硬卡控（`gateway/03-auth-ratelimit-budget`）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建零新增依赖、自包含的服务端治理推理网关 `gateway/03-auth-ratelimit-budget/`，在 G2 多上游路由与熔断底座前叠加虚拟 API Key 鉴权与模型 ACL、双令牌桶 RPM/TPM 限流（含预扣校准与回滚）、并发预算预占与 JSONL 持久化账本，以及 Admin 热管控 API；完成本机真实 Qwen4 + 云端备源全闭环实测与第 03 章主线教程。

**Architecture:** 7 步同步治理管线：`VirtualKeyStore (401/403)` → `ModelRouter` → `DualTokenBucketLimiter (429 rate_limit_exceeded)` → `BudgetLedger.reserve (429 insufficient_quota，失败回滚限流)` → `ResilientProxy (Retry/CircuitBreaker/Fallback/SSE)` → `Post-flight Reconcile + BudgetLedger.commit (.gateway-logs/ledger.jsonl)`。全部组件支持时钟/网络注入，保证确定性毫秒级 TDD 单测。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:http`, `node:crypto`, `node:fs`, `node:test`), OpenAI SDK (`openai` 用于集成测试), VitePress + Mermaid + `agent-console` Shiki grammar。零新增 npm 依赖。

---

## Task Overview

- **Task 1**: 注册 `package.json` 脚本（`gateway:03`、`test:gateway03`）、更新 `.env.example` 与 `agent-console.json`，创建 `gateway/03-auth-ratelimit-budget/types.ts`、`sse-tap.ts`、`circuit-breaker.ts`、`router.ts`、`logger.ts`
- **Task 2**: TDD 实现虚拟 Key 鉴权与模型 ACL（`auth.ts` + `auth.test.ts`）与双令牌桶限流（`rate-limiter.ts` + `rate-limiter.test.ts`）
- **Task 3**: TDD 实现分模型定价、并发预算预占与 JSONL 持久化账本（`budget.ts` + `budget.test.ts`）与配置装配器（`config.ts`）
- **Task 4**: TDD 实现全治理管线 + 容灾代理 + Admin 热管控端点（`proxy.ts` + `proxy.test.ts`）
- **Task 5**: 实现 CLI 启动入口 `gateway/03-auth-ratelimit-budget/index.ts` 与演示租户配置校验
- **Task 6**: 本机真实 Qwen4（`npm run gateway:00`）+ 云端备源 + `npm run gateway:03` 端到端治理闭环实测
- **Task 7**: 撰写第 03 章主线教程 `docs/gateway/03-auth-ratelimit-budget/index.md`、更新 VitePress 侧边栏与第 0 篇路线表，跑通全仓库回归验收

---

### Task 1: 注册脚本与治理基础模块

**Files:**
- Modify: `package.json`, `.env.example`, `docs/.vitepress/grammars/agent-console.json`
- Create: `gateway/03-auth-ratelimit-budget/types.ts` (`#region governance-types`)
- Create: `gateway/03-auth-ratelimit-budget/sse-tap.ts`
- Create: `gateway/03-auth-ratelimit-budget/circuit-breaker.ts`
- Create: `gateway/03-auth-ratelimit-budget/router.ts`
- Create: `gateway/03-auth-ratelimit-budget/logger.ts`

- [ ] 注册 `gateway:03`、`test:gateway03`，更新 `.env.example`（`GATEWAY_ADMIN_KEY`、`GATEWAY_DEFAULT_RPM`、`GATEWAY_DEFAULT_TPM`、`GATEWAY_DEFAULT_BUDGET_USD`）与 `agent-console.json`（新增 `Auth|RateLimit|Budget|Admin` 标签与 `租户|预算|限流|Admin` 状态键）。
- [ ] 创建 `types.ts`（含 `VirtualKeyRecord`, `VirtualKeyPublicView`, `CreateKeyInput`, `ModelPricing`, `RateLimitSnapshot`, `BudgetSnapshot`, `LedgerEntry`, `TenantUsageSummary`, 增强 `RequestOutcome` / `GatewayRequestLog` / `GatewayMetricsSummary` / `GovernedGatewayConfig`）。
- [ ] 创建自包含 `sse-tap.ts`、`circuit-breaker.ts`、`router.ts` 与增强 `logger.ts`（新增 `unauthorizedRequests` / `forbiddenRequests` / `rateLimitedRequests` / `budgetExceededRequests` / `totalCostUsd` / `byTenant`）。
- [ ] 运行 `npm run typecheck` 验证并提交 `feat(gateway-03): add governance types, core primitives, enhanced logger, and scripts`。

---

### Task 2: TDD 实现 `auth.ts` 与 `rate-limiter.ts`

**Files:**
- Create: `gateway/03-auth-ratelimit-budget/auth.test.ts` & `auth.ts` (`#region virtual-key-auth`)
- Create: `gateway/03-auth-ratelimit-budget/rate-limiter.test.ts` & `rate-limiter.ts` (`#region dual-token-bucket`)

- [ ] 先写 `auth.test.ts`（签发 `gw-...`、仅存 SHA-256 哈希不回显明文、有效/无效/吊销/过期 Key 校验、模型 ACL 白名单、Admin Key `timingSafeEqual` 比对）与 `rate-limiter.test.ts`（令牌连续补充、原子 RPM+TPM 双检、不互相误扣、`Retry-After` 计算、`rollback()` 回退与 `reconcile()` 多退少补）。
- [ ] 运行确认 TDD Red。
- [ ] 实现 `auth.ts` 与 `rate-limiter.ts`。
- [ ] 运行 `npx tsx --test gateway/03-auth-ratelimit-budget/auth.test.ts gateway/03-auth-ratelimit-budget/rate-limiter.test.ts && npm run typecheck` 确认 100% PASS。
- [ ] 提交 `feat(gateway-03): implement SHA-256 virtual key auth and dual RPM/TPM token bucket limiter`。

---

### Task 3: TDD 实现 `budget.ts` 与 `config.ts`

**Files:**
- Create: `gateway/03-auth-ratelimit-budget/budget.test.ts` & `budget.ts` (`#region budget-ledger`)
- Create: `gateway/03-auth-ratelimit-budget/config.ts` (`#region governed-config`)

- [ ] 先写 `budget.test.ts`：分模型定价（本地 `$0`、云端含 `cached_tokens` 折扣）、并发预占防穿透（2 笔并发抢占 `$0.001` 仅放行 1 笔）、`release()` 幂等不漏预占、`commit()` 写入 `ledger.jsonl` 并在新实例重启加载时准确恢复 `spentUsd`。
- [ ] 运行确认 TDD Red。
- [ ] 实现 `budget.ts` 与 `config.ts`（自动从 `.env` 构建本地+云端混合上游、默认定价表、`adminKey` 与预置演示租户 `demo-dev` / `demo-local-only`）。
- [ ] 运行 `npm run test:gateway03 && npm run typecheck` 确认 100% PASS。
- [ ] 提交 `feat(gateway-03): implement concurrent budget reservation ledger and governed config loader`。

---

### Task 4: TDD 实现 `proxy.ts` 治理网关与集成测试

**Files:**
- Create: `gateway/03-auth-ratelimit-budget/proxy.test.ts`
- Create: `gateway/03-auth-ratelimit-budget/proxy.ts` (`#region governance-pipeline`)

- [ ] 先写 `proxy.test.ts` 覆盖 8 大核心端到端场景：
  1. 无 Key / 错误 Key → `401 invalid_api_key`；
  2. 模型 ACL：`demo-local-only` 调 `agent-local` 成功（`x-gateway-cost-usd: 0.000000`），调 `agent-cloud` 返回 `403 model_not_allowed`；
  3. `/v1/models` 仅返回当前 Key 有权限的逻辑模型；
  4. RPM 超限返回 `429 rate_limit_exceeded` + `Retry-After` + `x-ratelimit-*` 头；TPM 超限返回 `429` 且事后真实 Token 校准正确退还；
  5. 并发预算防穿透：2 条并发请求竞争微小预算，仅 1 条放行、另 1 条立即 `429 insufficient_quota`（且不误扣限流配额）；
  6. Admin 热管控：`POST /admin/keys` 签发 → 立刻调用成功 → `POST /admin/keys/:id/revoke` 吊销 → 立刻 `401` + `GET /admin/usage` 账单准确；
  7. 本地故障自动 Fallback 到云端后，按云端单价精确扣费并落盘 `ledger.jsonl`；
  8. 真实 `openai` SDK 客户端使用虚拟 Key `gw-...` 完成流式 SSE 调用。
- [ ] 运行确认 TDD Red。
- [ ] 实现 `proxy.ts`（含语法平衡的 `#region governance-pipeline`）。
- [ ] 运行 `npm run test:gateway03 && npm run typecheck`（`BypassSandbox: true`）确认 100% PASS。
- [ ] 提交 `feat(gateway-03): implement governed proxy pipeline and admin key management API`。

---

### Task 5: 实现 CLI 启动入口 `index.ts`

**Files:**
- Create: `gateway/03-auth-ratelimit-budget/index.ts` (`#region gateway03-cli`)

- [ ] 实现 CLI 参数解析（`--config`, `--host`, `--port`, `--log-dir`, `--admin-key`, `--rpm`, `--tpm`, `--budget-usd`, `--help`）、启动打印 Admin Key 与预置虚拟 Key（明确标注仅启动时展示一次）、`[Gateway]`/`[Auth]`/`[RateLimit]`/`[Budget]`/`[Fallback]`/`[CircuitBreaker]` 实时观测日志与优雅退出。
- [ ] 验证 `npm run typecheck && npm run gateway:03 -- --help && npm run test:gateway03`。
- [ ] 提交 `feat(gateway-03): add CLI entrypoint with virtual key bootstrap and governance logs`。

---

### Task 6: 本机真实 Qwen4 + 云端备源端到端治理实测

- [ ] 启动 `npm run gateway:00`（本机 Qwen4-35B-A3B-4bit）+ `npm run gateway:03 -- --rpm 3 --tpm 8000`；
- [ ] 实测：无 Key `401` → `demo-local-only` 调 `agent-local` 成功（本地 Qwen4 `$0.000000`）→ 调 `agent-cloud` 被拦 `403` → 连续请求触发 RPM `429` → Admin 签发低预算 `$0.00005` 临时 Key 走 `agent-cloud` 首次成功落账、二次触发 `429 insufficient_quota` → Admin 吊销 Key 下次立即 `401` → 查看 `/admin/usage`；
- [ ] 关闭后台进程并清理 `.gateway-logs/`。

---

### Task 7: 撰写第 03 章主线教程、更新导航并全量回归验收

**Files:**
- Create: `docs/gateway/03-auth-ratelimit-budget/index.md`
- Modify: `docs/.vitepress/config.ts`, `docs/00-mental-model/index.md`

- [ ] 编写教程（真实 Qwen4 + 云端实测 `agent-console` 实录 + Mermaid 7 步治理流水线与预占/校准时序图 + 6 处 VitePress 源码直连 + 动手实验 + 引出 `gateway/04-agent-aware-gateway`）。
- [ ] 挂入 VitePress 侧边栏与第 0 篇路线表。
- [ ] 运行全仓库回归（`typecheck` + 全部测试 + `eval` + `docs:build`）100% PASS。
- [ ] 提交 `docs(gateway-03): add G3 virtual keys, RPM/TPM rate limiting, and budget governance tutorial`。
