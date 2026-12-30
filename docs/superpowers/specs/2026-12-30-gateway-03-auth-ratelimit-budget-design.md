# 第 2 篇第 03 章：虚拟 Key 鉴权、RPM/TPM 双维限流与预算硬卡控（`gateway/03-auth-ratelimit-budget`）— 设计规格

- **日期**：2026-12-30
- **目标范围**：
  - `gateway/03-auth-ratelimit-budget/`（自包含服务端治理网关：虚拟 API Key SHA-256 鉴权与模型 ACL、双令牌桶 RPM/TPM 预扣校准限流、并发预算预占与 JSONL 持久化账本、Admin 热管控 API，内嵌 G2 多上游路由与三态熔断底座）
  - `package.json`（注册 `gateway:03`、`test:gateway03`）、`.env.example` 与 `docs/.vitepress/grammars/agent-console.json`
  - `docs/gateway/03-auth-ratelimit-budget/index.md`（主线教程，含本机真实 Qwen4 + 云端备源治理闭环实测实录）+ `docs/.vitepress/config.ts` + `docs/00-mental-model/index.md`
- **零新增 npm 依赖**：沿用原生 Node 22 `node:http` / `node:crypto` / `node:fs` / `node:test` 与 `openai` SDK（用于集成测试）。

---

## 1. 背景与核心问题

`gateway/02-routing-resilience` 实现了逻辑别名路由、主备 Fallback 与三态熔断器，但服务端入口目前仍处于“裸奔”状态：

1. **无访问隔离，存在密钥与算力滥用风险**：任何能连上 `127.0.0.1:3100` 的进程都可以直接消耗本地 GPU 与云端付费额度，无法区分租户或按应用限制可访问模型（例如禁止测试脚本调用云端付费模型）。
2. **仅限 RPM 拦不住长上下文 Agent**：一次 32k Token 的 Agent 推理请求消耗的算力与费用远超 100 次短问答；必须同时从 **RPM（每分钟请求数）** 与 **TPM（每分钟 Token 数）** 两个维度限流，并在流式请求结束后按真实 `usage` 做差额校准。
3. **并发子 Agent 易击穿成本预算**：如果只在请求结束后再累计账单，多条并发请求同时放行后很容易把 `$1` 预算刷成 `$5`；必须在准入阶段做**并发预算预占（Reserve-then-Reconcile）**，并把账本持久化到 `.gateway-logs/ledger.jsonl` 防止重启清零。

---

## 2. 目录与模块划分

```text
gateway/03-auth-ratelimit-budget/
├── types.ts             # 虚拟 Key、模型定价、双维限流、预算快照、账本记录与增强日志类型
├── auth.ts              # VirtualKeyStore：gw-... 签发、SHA-256 哈希存储、吊销/过期、模型 ACL 与 Admin 鉴权
├── auth.test.ts         # 鉴权、哈希零明文、模型 ACL、热签发与即时吊销单元测试
├── rate-limiter.ts      # DualTokenBucketLimiter：RPM/TPM 双令牌桶预扣 + 事后真实 Token 校准
├── rate-limiter.test.ts # 令牌补充、原子双检、Retry-After、多退少补校准单元测试
├── budget.ts            # BudgetLedger：分模型定价（本地 $0 / 云端按量）、并发预占与 JSONL 持久化重放
├── budget.test.ts       # 并发防穿透、cached_tokens 折扣计费、异常释放与重启重放单元测试
├── config.ts            # 沿用 .env 混合路由 + 自动预置演示虚拟 Key 与 Admin Key + 自定义价格表
├── circuit-breaker.ts   # 三态熔断器（承接 G2）
├── router.ts            # 逻辑别名平滑加权路由器（承接 G2）
├── sse-tap.ts           # 零缓冲 SSE 旁路解析器
├── logger.ts            # 增强 AccessLogStore（增加 tenantId / keyId / costUsd / 治理拦截统计）
├── proxy.ts             # 完整治理管线 + 容灾转发 + Admin 热管控端点
├── proxy.test.ts        # 全链路集成测试（401/403/429 限流/429 预算耗尽/Admin 热吊销/openai SDK）
└── index.ts             # CLI 启动入口（npm run gateway:03）
```

---

## 3. 核心治理流水线与不变量

每次 `POST /v1/chat/completions` 请求严格按 7 步流水线执行：

```text
[1] Virtual Key Auth (401)
     ↓
[2] Model ACL Check (403)
     ↓
[3] Route Resolution (alias -> primary/backup candidates)
     ↓
[4] Dual Token Bucket Pre-flight: RPM + Estimated TPM (429 rate_limit_exceeded + Retry-After)
     ↓
[5] Budget Pre-flight Reservation: spent + reserved + estCost <= budgetUsd (429 insufficient_quota)
     ↓
[6] Resilient Proxy Dispatch (Retry / CircuitBreaker / Fallback / Zero-buffer SSE)
     ↓
[7] Post-flight Reconcile: TPM 真实 Token 退补 + Budget 释放预占并落盘 ledger.jsonl
```

### 3.1 虚拟 Key 与密钥隔离（`auth.ts`）
- 格式：`gw-<8-hex-prefix>-<32-hex-secret>`。
- **零明文持久化/回显**：内部仅保存 `keyHash = sha256(rawKey)` 与 `keyPrefix`；明文仅在签发时返回调用方一次，`GET /admin/keys` 与日志绝不打印完整密钥。
- Admin 鉴权：对 `Authorization: Bearer <adminKey>`（或 `x-admin-key`）使用 `crypto.timingSafeEqual` 做定长哈希比对，防止时序侧信道。
- 模型 ACL：`allowedModels` 为空或包含 `'*'` 表示不限；否则要求客户端请求的 `model` 或解析后的 `routeAlias` 命中白名单，未命中返回 `403`（`type: 'permission_error'`, `code: 'model_not_allowed'`）。

### 3.2 RPM + TPM 双令牌桶（`rate-limiter.ts`）
- 估算函数 `estimateRequestTokens(body)`：
  - 中文/非 ASCII 字符按约 `0.7` token/char、ASCII 按 `0.25` token/char + 每条消息固定 4 token 开销估算 `promptEst`；
  - 预留输出 `completionReserve = Math.min(maxTokens ?? 512, 2048)`；
  - 总预估 `estimatedTokens = Math.max(1, promptEst + completionReserve)`。
- **原子双检查**：`tryAcquire()` 先按经过时间补充 RPM 与 TPM 桶（上限为 `rpmLimit` / `tpmLimit`），仅当 **RPM >= 1 且 TPM >= estimatedTokens** 时才同时扣减，绝不出现“TPM 超限却白扣一次 RPM”的泄漏。
- 若超限，返回 `429`（`type: 'rate_limit_error'`, `code: 'rate_limit_exceeded'`），并附带精确计算的 `Retry-After`（秒）以及 `x-ratelimit-limit-requests`、`x-ratelimit-remaining-requests`、`x-ratelimit-limit-tokens`、`x-ratelimit-remaining-tokens`、`x-ratelimit-reason` 响应头。
- **事后校准 `reconcile(reservation, actualTotalTokens)`**：
  - 按 `delta = estimatedTokens - actualTotalTokens` 调整 TPM 桶（多退少补）：
    - 若实际消耗更少（或上游失败 `actualTotalTokens = 0`），退还多扣的估算令牌（上限不超过 `tpmLimit`）；
    - 若实际消耗更多，补扣差额（允许桶短时为负，下限 `-tpmLimit`，形成自然冷却欠债）。

### 3.3 并发预算预占与成本账本（`budget.ts`）
- 定价表 `ModelPricing`（单位：美元 / 1M Tokens）：
  - 本地模型（`local-qwen`）：`inputPerMillionUsd = 0`、`cachedInputPerMillionUsd = 0`、`outputPerMillionUsd = 0`；
  - 云端备源（`cloud-primary`）：默认 `input = 0.28`、`cachedInput = 0.028`、`output = 0.42`（可经配置覆盖）。
- 预占估算策略：取当前路由候选链中**最高单价上游**来估算 `estimatedCostUsd`（如果路由只含 `local-qwen`，预估成本为 `$0`；如果 `agent-auto` 含云端 Fallback，则按最坏可能走云端来保守预占，保证即使 Fallback 也不会穿透预算！）。
- **并发防超支**：
  - 若 `budgetUsd !== null`（有预算上限）：当 `spentUsd >= budgetUsd` 或 `spentUsd + reservedUsd + estimatedCostUsd > budgetUsd` 时拒绝，返回 `429`（`type: 'insufficient_quota'`, `code: 'budget_exceeded'`）。
  - **关键联动**：如果预算校验失败发生在限流预扣之后，必须立即回退本次 RPM/TPM 预扣（调用 `rateLimiter.rollback(acquire)`），防止被预算拒绝的请求误耗限流配额！
- **幂等结算与持久化**：
  - `BudgetReservation` 内部带 `settled` 标志，保证 `commit()` 与 `release()` 互斥且幂等，`finally` 兜底调用 `release()`，绝不泄漏 `reservedUsd`。
  - `commit()` 按实际命中的 `upstreamId` 单价与真实 `promptTokens` / `cachedTokens` / `completionTokens` 计算精确 `costUsd`（本地命中计 `$0.000000`，云端命中按量扣费），累加至 `spentUsd` 并追加写入 `<logDir>/ledger.jsonl`；网关重启初始化 `BudgetLedger` 时自动读取 `ledger.jsonl` 重放恢复历史消费。

---

## 4. Admin 热管控与观测端点契约

| 路由 | 鉴权要求 | 行为 |
| :--- | :--- | :--- |
| `GET /health` | 公开 | `{ status: "ok", upstreams, healthyUpstreams, activeKeys }` |
| `GET /v1/models` | Virtual Key (`401`) | 仅返回当前 Key `allowedModels` 允许访问的逻辑模型列表 |
| `POST /v1/chat/completions` | Virtual Key (`401`) + ACL (`403`) + 限流/预算 (`429`) | 全治理 + 容灾流式/非流式代理 |
| `POST /admin/keys` | Admin Key (`401`) | 动态签发新虚拟 Key（明文仅返回本次） |
| `GET /admin/keys` | Admin Key (`401`) | 列出所有虚拟 Key 状态、限流配置、实时预算消耗（绝不返回明文与哈希） |
| `POST /admin/keys/:id/revoke` | Admin Key (`401`) | 实时吊销指定 Key（下个请求立刻 `401`） |
| `GET /admin/usage` | Admin Key (`401`) | 按租户汇总累计请求数、Token 消耗、已花金额、在途预占与剩余预算 |
| `GET /gateway/upstreams` / `/routes` / `/metrics` / `/logs` | Admin Key (`401`) | 承接 G2 运维观测端点并纳入 Admin Key 保护 |

---

## 5. 测试与验收标准

1. **单元测试**：`auth.test.ts`、`rate-limiter.test.ts`、`budget.test.ts` 覆盖所有不变量与边界情况。
2. **端到端集成测试（`proxy.test.ts`）**：
   - 无 Key / 错误 Key → `401`；
   - 受限 Key 调 `agent-local` 成功（`$0`），调 `agent-cloud` 被模型 ACL 拦 `403`；
   - 连发触发 RPM `429` + 超长输入触发 TPM `429` + 响应头 `Retry-After` / `x-ratelimit-*` 校验 + 事后校准退还验证；
   - 预算耗尽返回 `429 insufficient_quota` + 并发 2 请求抢占 `$0.001` 预算只放行 1 个（并发防穿透证明！）+ 预算拒绝不误扣限流配额 + `ledger.jsonl` 重启恢复；
   - Admin API 热签发新 Key → 立刻可用 → Admin 热吊销 → 立刻 `401`；
   - 真实 `openai` SDK 客户端携带虚拟 Key `gw-...` 完成流式调用。
3. **本机真实 Qwen4 + 云端备源端到端实测**：启动 `npm run gateway:00`（本地 Qwen4-35B-A3B-4bit）+ `npm run gateway:03`，实测完整鉴权/ACL/限流/云端计费/预算卡控/热吊销闭环并记录真实实录写入第 03 章教程。
4. **全仓库回归验收**：`typecheck` + 全部 Harness/SDK/Gateway 测试 + `eval` + `docs:build` 100% 通过。
