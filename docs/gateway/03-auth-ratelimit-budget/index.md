# 03. 虚拟 Key 鉴权、限流与预算

> 对应源码：`gateway/03-auth-ratelimit-budget/types.ts`、`auth.ts`、`rate-limiter.ts`、`budget.ts`、`config.ts`、`proxy.ts`、`index.ts`

## 在这章你会看到什么

在上一章我们构建了“本地优先 + 云端兜底”的高可用路由与熔断网关；本章我们给网关装上完整的**多租户安全与成本治理护栏**：用网关签发的一次性虚拟 API Key（`gw-...`）彻底隔离真实的云端上游凭证，按 Key 施加模型级白名单 ACL、双维度连续令牌桶（RPM + TPM）限流，以及基于“并发预占（Reserve）+ 事后精准结算（Commit）+ 持久化账本（`ledger.jsonl`）”的多租户美元预算硬上限（Hard Cap），并配套 Admin 控制面接口支持热签发与即时吊销。

以下是 Apple Silicon 本机 Qwen（`gateway:00`）+ 云端 API 混合部署下，启动治理网关并连续触发 **401 缺 Key 拦截 → 本地免费模型放行（`$0`）→ 403 模型 ACL 拒绝 → 429 RPM 限流 → Admin 热签发微预算 Key / 429 预算硬熔断 / 实时吊销 401 → 租户账本汇总** 的真实交互实录：

```agent-console
# 启动治理推理网关（配置 Admin Key，同时收紧默认 RPM=3、TPM=8000、预算=$0.05 便于现场验证）
$ npm run gateway:03 -- --admin-key gw-admin-demo-local --rpm 3 --tpm 8000 --budget-usd 0.05
Gateway 03 治理推理网关已启动：http://127.0.0.1:3100
  Admin: gw-admin-demo-local
  租户:
    tenant-dev (demo-dev / Demo Dev Key (All Routes)) | models=[*] | rpm=3 tpm=8000 | budget=$0.05
      key=gw-e31fd1c4-efd7707d6ea0a1ec29fdd054a3b3040f
    tenant-local (demo-local-only / Demo Local-Only Key) | models=[agent-local] | rpm=3 tpm=8000 | budget=unlimited
      key=gw-c718c45f-98ac3c175f8117da1d94e62e8ee66b41
  路由表:
    agent-auto: P1[local-qwen(w=1)] -> P2[cloud-primary(w=1)]
    agent-local: P1[local-qwen(w=1)]
    agent-cloud: P1[cloud-primary(w=1)]
  日志目录: .gateway-logs
  观测端点: GET /health | GET /v1/models | POST /admin/keys | GET /admin/keys | POST /admin/keys/:id/revoke | GET /admin/usage | GET /gateway/metrics

# 1) 未携带 Authorization 头：准入第 1 步直接 401 拦截，零上游调用
[Auth] gwreq-my9tgycg-5c4283: missing_key: Missing Authorization header
[Gateway] gwreq-my9tgycg-5c4283 401 unauthorized (sync) | tenant=anonymous | route=- -> none | cost=$0.000000 | TTFT=- | total=4ms | - tok/s | in=- out=-

# 2) 使用仅限本地的虚拟 Key 访问 agent-local：命中本机 Qwen 流式引擎，精准计费 $0.000000
[Gateway] gwreq-my9tgycu-c7c85d 200 ok (stream) | tenant=tenant-local | route=agent-local -> local-qwen | cost=$0.000000 | TTFT=4678ms | total=5343ms | 60.15 tok/s | in=30 out=40

# 3) 用同一把 local-only Key 越权访问云端模型 agent-cloud：命中模型白名单 ACL，直接 403 拒绝
[Auth] gwreq-my9th2hb-db2f7b: Virtual key "demo-local-only" is not allowed to access model "agent-cloud"
[Gateway] gwreq-my9th2hb-db2f7b 403 forbidden (sync) | tenant=tenant-local | route=agent-cloud -> none | cost=$0.000000 | TTFT=- | total=0ms | - tok/s | in=- out=-

# 4) 用 demo-dev (rpm=3) 连续发起 4 次云端请求：前 3 次成功并按真实 Token 计费 $0.000016/次，第 4 次触发 429 rpm_exceeded
[Gateway] gwreq-my9th2he-dbf374 200 ok (sync) | tenant=tenant-dev | route=agent-cloud -> cloud-primary | cost=$0.000016 | TTFT=541ms | total=541ms | 29.57 tok/s | in=34 out=16
[RateLimit] gwreq-my9th3op-48fcf4: demo-dev: rpm_exceeded
[Gateway] gwreq-my9th3op-48fcf4 429 rate_limited (sync) | tenant=tenant-dev | route=agent-cloud -> none | cost=$0.000000 | TTFT=- | total=1ms | - tok/s | in=- out=-

# 5) Admin 热签发微预算 Key (budget=$0.00003)：第 1 次消费 $0.000027，第 2 次预估超预算被 429 熔断，随后 Admin 即时吊销 Key -> 401
[Admin] gwreq-my9th3p2-877ef3: issued key key_7bafd91d1eef for tenant=tenant-trial
[Gateway] gwreq-my9th3p8-6cadd8 200 ok (sync) | tenant=tenant-trial | route=agent-cloud -> cloud-primary | cost=$0.000027 | TTFT=490ms | total=490ms | 81.63 tok/s | in=38 out=40
[Budget] gwreq-my9th42z-c196b5: Tenant "tenant-trial" budget exceeded (spent=$0.000027, reserved=$0.000000, estimated=$0.000020, limit=$0.000030)
[Gateway] gwreq-my9th42z-c196b5 429 budget_exceeded (sync) | tenant=tenant-trial | route=agent-cloud -> none | cost=$0.000000 | TTFT=- | total=2ms | - tok/s | in=- out=-
[Admin] gwreq-my9th437-177eed: revoked key key_7bafd91d1eef for tenant=tenant-trial
[Auth] gwreq-my9th43b-a8cdeb: revoked_key: Virtual API key "key_7bafd91d1eef" has been revoked
[Gateway] gwreq-my9th43b-a8cdeb 401 unauthorized (sync) | tenant=anonymous | route=- -> none | cost=$0.000000 | TTFT=- | total=0ms | - tok/s | in=- out=-

# 6) 查询 Admin 多租户用量与费用账本：按租户精确汇总已花费、预占中与剩余预算
$ curl -s -H "x-admin-key: gw-admin-demo-local" http://127.0.0.1:3100/admin/usage
{
  "tenants": [
    {
      "tenantId": "tenant-dev",
      "budgetUsd": 0.05,
      "spentUsd": 0.000048,
      "reservedUsd": 0,
      "remainingUsd": 0.049952,
      "totalRequests": 3,
      "totalPromptTokens": 102,
      "totalCompletionTokens": 48,
      "totalCachedTokens": 0
    },
    {
      "tenantId": "tenant-local",
      "budgetUsd": null,
      "spentUsd": 0,
      "reservedUsd": 0,
      "remainingUsd": null,
      "totalRequests": 1,
      "totalPromptTokens": 30,
      "totalCompletionTokens": 40,
      "totalCachedTokens": 0
    },
    {
      "tenantId": "tenant-trial",
      "budgetUsd": 0.00003,
      "spentUsd": 0.000027,
      "reservedUsd": 0,
      "remainingUsd": 0.000003,
      "totalRequests": 1,
      "totalPromptTokens": 38,
      "totalCompletionTokens": 40,
      "totalCachedTokens": 0
    }
  ]
}
```

本章源码目录结构如下：

```text
gateway/03-auth-ratelimit-budget/
├── types.ts               # 虚拟 Key、模型计价、限流策略/快照、租户预算账本与治理日志类型
├── auth.ts                # VirtualKeyStore：SHA-256 哈希存储、Bearer 鉴权、模型 ACL 与 Admin 恒定时间校验
├── rate-limiter.ts        # DualTokenBucketLimiter：RPM+TPM 连续双令牌桶、预估 Token、原子预扣、回滚与事后对账
├── budget.ts              # BudgetLedger：最贵候选预占、精确结算、异常释放与 ledger.jsonl 重启重放
├── config.ts              # 零配置双 Demo 租户装配、JSON 配置加载、默认费率映射与 CLI 覆盖解析
├── circuit-breaker.ts     # 复用第 2 章三态熔断器状态机
├── router.ts              # 复用第 2 章逻辑模型别名路由与 SWRR 负载均衡
├── sse-tap.ts             # 复用第 1 章零缓冲 SSE 旁路解析器
├── logger.ts              # 扩展 tenantId / keyId / costUsd / 拒绝分类计数的观测日志存储
├── proxy.ts               # 7 步治理准入流水线 + 强制 include_usage + 容错代理 + 事后精确对账与 Admin API
├── index.ts               # CLI 启动入口、实时治理事件日志与多租户启动面板
├── auth.test.ts           # 虚拟 Key 签发、哈希脱敏、吊销/过期、模型 ACL 与 Admin timingSafeEqual 测试
├── rate-limiter.test.ts   # Token 估算、连续补桶、RPM/TPM 原子双检、rollback 与 reconcile 单元测试
├── budget.test.ts         # 缓存折价计费、并发预占防击穿、幂等 commit/release 与 ledger.jsonl 重放测试
├── config.test.ts         # 治理配置校验、CLI 参数覆盖与自环防护单元测试
└── proxy.test.ts          # 401/403/429 全链路、虚拟 Key 零泄漏、防白嫖对账、并发预算竞赛与 Admin API 集成测试
```

## 上一章的瓶颈是什么？

上一章的 `gateway/02-routing-resilience` 解决了高可用路由与故障自愈，但一旦网关面向多个 Agent 实例、并发子 Agent 或团队成员开放，裸奔代理会立刻暴露 3 个生产级治理缺口：

1. **零访问控制与上游密钥裸露**：网关背后托管着真实的云端 `LLM_API_KEY`，却对所有访问 `3100` 端口的客户端来者不拒。既不能给测试环境或低权限 Agent 只开放免费的本地模型（`agent-local`），也不能在某个客户端凭证疑似泄露时单独吊销它——因为大家共用的都是同一把真实上游 Key。
2. **仅靠 RPM 限流无法约束长上下文 Agent 的 Token 尖刺**：传统 HTTP 网关按“每秒/每分钟请求数（RPM）”限流，但 Agent 的一次调用可能带着 32K 上下文工具输出和长思维链。如果只限制 `RPM=10`，恶意或失控的 Agent 依然可以在 10 次请求内打爆 30 万 Token 的吞吐预算。因此必须做 **RPM + TPM 双维度协同限流**，并在上游返回真实 `usage` 后做多退少补的对账。
3. **事后记账会让并发子 Agent 与降级流量瞬间击穿硬预算**：在第 1 篇第 6 章中，主 Agent 会同时派发多个并行子 Agent 调研代码库；再加上第 2 章引入了 `agent-auto`（本地优先 → 云端兜底）。如果只在请求结束后再记账，10 个并发请求在进入网关时看到的 `spentUsd` 都是 `$0`，放行后若恰好本地宕机全部 Fallback 到付费云端，实际账单会在一轮并发内把 `$0.05` 的硬预算直接打穿数倍。

## 核心架构与数据流

### 1. 七步请求治理准入与结算流水线

每笔 `POST /v1/chat/completions` 请求在触碰任何上游模型之前，都必须穿过一条严格有序的 **7 步准入闸门**，并且把“预扣/预占 → 上游执行 → 对账/结算或回滚”闭环成强一致事务：

```mermaid
flowchart TD
  Req["客户端请求 POST /v1/chat/completions"] --> S1{"1. 虚拟 Key 鉴权 (Bearer gw-...)"}
  S1 -- "缺失/无效/已吊销/已过期" --> E401["返回 401 unauthorized"]
  S1 -- "通过" --> S2{"2. 解析并校验 JSON 与 messages"}
  S2 -- "非法或超体量" --> E400["返回 400 / 413 bad_request"]
  S2 -- "通过" --> S3["3. ModelRouter 解析候选路由链"]
  S3 --> S4{"4. 模型白名单 ACL 校验"}
  S4 -- "不在 allowedModels" --> E403["返回 403 forbidden"]
  S4 -- "通过" --> S5{"5. RPM + TPM 双桶原子预扣"}
  S5 -- "RPM 或 TPM 不足" --> E429RL["返回 429 rate_limited (+ x-ratelimit-* / retry-after)"]
  S5 -- "双桶均扣减成功" --> S6{"6. 按最贵候选上游预占租户预算"}
  S6 -- "spent + reserved + est > limit" --> Rollback["调用 rateLimiter.rollback() 归还 RPM + TPM"]
  Rollback --> E429B["返回 429 budget_exceeded"]
  S6 -- "预占成功" --> S7["7. 容错转发上游 (强制注入 stream_options.include_usage=true)"]
  S7 -- "上游成功 (2xx)" --> Settle["reconcile(真实 total_tokens) + commit(实际命中上游单价) -> ledger.jsonl"]
  S7 -- "上游失败 / 断连" --> Release["reconcile(0) 返还预估 TPM + release() 释放预算预占"]
```

### 2. 并发预算预占与事前预估 / 事后精确对账时序

当两个并发子 Agent 同时冲向一个紧预算租户（例如仅剩 `$0.00003`）时，`BudgetLedger.reserve()` 在请求发出前就把“最贵候选上游的估算费用”写入 `reservedUsd`。子 Agent #2 在毫秒内立刻被挡在网关门外，并同步触发 `rateLimiter.rollback()` 返还刚才预扣的 RPM 与 TPM，避免“请求被拒却白扣配额”：

```mermaid
sequenceDiagram
  participant A1 as 子 Agent #1
  participant A2 as 子 Agent #2
  participant RL as DualTokenBucketLimiter
  participant BL as BudgetLedger
  participant U as 实际命中上游 (Local 或 Cloud)

  Note over BL: 租户初始状态: limit=$0.000030, spent=$0, reserved=$0
  A1->>RL: tryAcquire(estTokens=600) -> 扣 1 RPM + 600 TPM
  A1->>BL: reserve(estMaxCost=$0.000025) -> allowed (reserved=$0.000025)

  par 并发请求抵达 (A1 仍在途)
    A2->>RL: tryAcquire(estTokens=600) -> 扣 1 RPM + 600 TPM
    A2->>BL: reserve(estMaxCost=$0.000025) -> 0 + 0.000025 + 0.000025 > 0.000030 拒绝!
    BL-->>A2: 429 budget_exceeded
    Note over A2,RL: 立刻调用 RL.rollback() 幂等返还 1 RPM + 600 TPM
  and A1 继续转发上游
    A1->>U: 转发请求 (剥离虚拟 Key, 注入上游真实 apiKey)
    U-->>A1: 200 响应 + 真实 usage (prompt=38, completion=40)
  end

  A1->>RL: reconcile(actualTotal=78) -> 退回多预扣的 522 TPM
  A1->>BL: commit(actualCost=$0.000027 或本地 $0) -> 释放 reserved 并落盘 ledger.jsonl
```

## 核心实现

### 1. 治理模型、计价与多租户观测类型（`types.ts`）

`types.ts` 定义了虚拟 Key 存储视图与脱敏公开视图（严格剥离 `keyHash`）、百万 Token 计价结构（独立区分常规输入、缓存命中输入与输出单价）、限流快照、预算快照、持久化账本行 `LedgerEntry` 以及完整的治理请求日志：

<<< @/../gateway/03-auth-ratelimit-budget/types.ts#governance-types

### 2. 虚拟 API Key 鉴权与模型 ACL 存储（`auth.ts`）

`VirtualKeyStore` 负责虚拟 Key 的签发、哈希索引、Bearer 认证、状态检查（启用/吊销/过期）与模型访问白名单授权。签发时生成形如 `gw-<8-hex>-<32-hex>` 的高熵密钥，仅在签发响应中展示一次明文，内存中只保留 `sha256(rawKey)` 和脱敏前缀 `gw-e31fd1c4...`：

<<< @/../gateway/03-auth-ratelimit-budget/auth.ts#virtual-key-auth

### 3. RPM + TPM 双维度连续令牌桶（`rate-limiter.ts`）

`DualTokenBucketLimiter` 不依赖后台 `setInterval` 定时器，而是像第 2 章熔断器一样基于惰性时间差 `(elapsedMs * cap) / 60_000` 连续补充 RPM 与 TPM。每次准入前通过 `estimateRequestTokens()` 综合消息文本（区分中日韩字符与 ASCII）、`tools` Schema 以及 `max_tokens` 预估消耗量；事后用 `reconcile()` 按实际 `total_tokens` 差额多退少补（如果实际输出远超预估，允许 `tpmTokens` 短暂透支并夹紧到 `-tpmLimit`，平滑吸收长输出突发而不会永久锁死账户）：

<<< @/../gateway/03-auth-ratelimit-budget/rate-limiter.ts#dual-token-bucket

### 4. 多租户并发预占与持久化成本账本（`budget.ts`）

`BudgetLedger` 维护每个 `tenantId` 的 `spentUsd`（已落账）与 `reservedUsd`（在途预占），支持按上游分别定价（本机开源引擎默认 `$0`，云端按输入 / 缓存输入 / 输出单价分别计费），并将每一笔成功结算追加写入 `<logDir>/ledger.jsonl`，进程重启时自动重放恢复历史账单：

<<< @/../gateway/03-auth-ratelimit-budget/budget.ts#budget-ledger

### 5. 七步治理准入流水线（`proxy.ts`）

`runGovernanceAdmission` 把鉴权、请求体校验、路由解析、模型 ACL、双维度限流预扣与预算预占串成严密的前置闸门，任何一步拒绝都会立刻返回符合 OpenAI 错误规范的 JSON 响应并写入带 `tenantId`、`outcome`、`rateLimitReason` 的观测日志：

<<< @/../gateway/03-auth-ratelimit-budget/proxy.ts#governance-pipeline

### 6. CLI 入口与治理事件实时看板（`index.ts`）

启动入口负责把 `onGovernanceEvent`（`[Auth]` / `[RateLimit]` / `[Budget]` / `[Admin]`）、`[Fallback]`、`[CircuitBreaker]` 和 `[Gateway]` 聚合到统一控制台，并在启动横幅中一次性打印零配置生成的测试租户虚拟 Key 与全部 Admin 端点：

<<< @/../gateway/03-auth-ratelimit-budget/index.ts#gateway03-cli

### 必须守住的 4 条生产安全不变量

这 4 条不变量直接决定了治理网关能否在真实多租户与恶意/异常客户端面前守住底线，本章的自动化集成测试已对它们逐一做了断言验证：

1. **虚拟 Key 零泄漏与最小权限凭证管理**：客户端发来的 `Authorization: Bearer gw-...` 在网关准入校验后就会被彻底消费，转发上游时**绝不透传虚拟 Key**——网关只根据最终命中的上游配置独立注入该上游的真实 `apiKey`（命中无认证本机引擎时干脆不发 `Authorization` 头）。同时，虚拟 Key 仅存 SHA-256 哈希，Admin 接口使用 `crypto.timingSafeEqual` 校验 SHA-256 摘要，彻底规避日志明文泄漏与时序侧信道攻击。
2. **RPM + TPM 原子双检与跨阶段精确回滚**：在 `tryAcquire()` 中，只有当 RPM 和 TPM **同时满足**时才执行扣减；若 RPM 充足但本次大上下文请求的预估 TPM 超限，绝不能白白扣掉 1 个 RPM 令牌。更进一步，即使双桶预扣成功，只要紧随其后的 `budgetLedger.reserve()` 因预算不足拒绝了该请求，准入流水线必须立即调用幂等的 `rateLimiter.rollback()`，完整返还刚才预扣的 1 RPM 与预估 TPM。
3. **强制 `include_usage: true` 与无 `usage` 保守兜底防白嫖**：OpenAI 流式协议默认不在最后一个 chunk 返回 `usage`，恶意客户端甚至可能主动传入 `stream_options: { include_usage: false }` 企图绕过计费与 TPM 对账。为此，网关在转发流式请求前会在 `buildForwardedPayload()` 中**无条件覆写 `stream_options.include_usage = true`**；如果遇到某些兼容上游仍返回 200 却未附带任何 `usage` 字段，结算逻辑不会把本次消费按 `0` 放行，而是保守地按 `estimatedTokens` 对账 TPM，并对付费上游按预占费用 `budgetReservation.estimatedCostUsd` 计入账本，杜绝“静默白嫖”。
4. **最贵候选预占 + 幂等 `commit()`/`release()` + `ledger.jsonl` 重启重放**：对于混合路由 `agent-auto`（P1 本机 `$0` → P2 云端收费），预占阶段必须按候选链中**最贵上游的单价**计算 `estimatedMaxCostUsd`，确保就算本机突然宕机触发 Fallback 也不会击穿租户预算；而一旦请求成功命中本机 `local-qwen`，`commit()` 会按实际命中的免费费率精准结算 `$0.000000` 并立即释放预占额度。同时所有 `commit()` / `release()` 均带 `settled` 幂等保护，且每笔落账实时追加到 `ledger.jsonl`——重启网关后自动重放账本，不会因进程重启把已花掉的预算清零。

## 动手运行与实验

### 步骤 1：运行 39 项自动化单元与集成测试

本章测试覆盖虚拟 Key 鉴权与吊销、模型 ACL、RPM/TPM 原子双桶与回滚/对账、并发预算预占防击穿、账本重启重放、虚拟 Key 零泄漏、防白嫖兜底及 Admin 管理接口：

```bash
npm run test:gateway03
```

### 步骤 2：启动本地推理引擎与治理网关

```bash
# 终端 1：启动第 0 章本机 Qwen 推理服务（默认监听 127.0.0.1:8080）
npm run gateway:00

# 终端 2：启动第 3 章治理推理网关（固定 Admin Key，设低阈值便于现场触发限流与预算）
npm run gateway:03 -- --admin-key gw-admin-demo-local --rpm 3 --tpm 8000 --budget-usd 0.05
```

启动后，请从终端 2 的启动横幅复制 `demo-dev` 和 `demo-local-only` 两把虚拟 Key，分别记作 `DEV_KEY` 和 `LOCAL_KEY`。

### 步骤 3：四组高频治理实验（直接复制执行）

**实验 1：验证模型白名单 ACL（`403 model_not_allowed`）**

```bash
# 用仅授权 [agent-local] 的 LOCAL_KEY 尝试调用云端路由 agent-cloud -> 返回 403
curl -i -s http://127.0.0.1:3100/v1/chat/completions \
  -H "Authorization: Bearer $LOCAL_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"agent-cloud","messages":[{"role":"user","content":"hi"}],"max_tokens":16}'
```

**实验 2：验证双维度限流与响应头（`429 rpm_exceeded`）**

```bash
# 连续发起 4 次请求（rpm=3），观察前 3 次成功、第 4 次返回 429 与 x-ratelimit-* / retry-after 响应头
for i in 1 2 3 4; do
  echo "=== Request #$i ==="
  curl -i -s http://127.0.0.1:3100/v1/chat/completions \
    -H "Authorization: Bearer $DEV_KEY" \
    -H "Content-Type: application/json" \
    -d '{"model":"agent-cloud","messages":[{"role":"user","content":"reply ok"}],"max_tokens":16}' \
    | grep -E "HTTP/|x-ratelimit-|retry-after|\"code\""
done
```

**实验 3：Admin 热签发微预算 Key → 触发 `429 budget_exceeded` → 实时吊销 `401`**

```bash
# 1) Admin 热签发一把只有 $0.00003 预算的试用 Key
ISSUE_JSON=$(curl -s -X POST http://127.0.0.1:3100/admin/keys \
  -H "x-admin-key: gw-admin-demo-local" \
  -H "Content-Type: application/json" \
  -d '{"tenantId":"tenant-trial","name":"Trial Tiny Budget","allowedModels":["agent-cloud"],"rpmLimit":10,"tpmLimit":10000,"budgetUsd":0.00003}')
echo "$ISSUE_JSON"

# 从上面输出中复制 key.id 与 rawKey，填入 TRIAL_ID 与 TRIAL_KEY 后依次测试：
# 2) 第 1 次请求放行并记账，第 2 次立刻触发 429 budget_exceeded
curl -s http://127.0.0.1:3100/v1/chat/completions \
  -H "Authorization: Bearer $TRIAL_KEY" -H "Content-Type: application/json" \
  -d '{"model":"agent-cloud","messages":[{"role":"user","content":"say hello in 20 words"}],"max_tokens":40}'
curl -s http://127.0.0.1:3100/v1/chat/completions \
  -H "Authorization: Bearer $TRIAL_KEY" -H "Content-Type: application/json" \
  -d '{"model":"agent-cloud","messages":[{"role":"user","content":"say hello again"}],"max_tokens":40}'

# 3) 即时吊销该 Key，再次请求立刻返回 401 revoked_key
curl -s -X POST "http://127.0.0.1:3100/admin/keys/$TRIAL_ID/revoke" \
  -H "x-admin-key: gw-admin-demo-local"
curl -s http://127.0.0.1:3100/v1/chat/completions \
  -H "Authorization: Bearer $TRIAL_KEY" -H "Content-Type: application/json" \
  -d '{"model":"agent-cloud","messages":[{"role":"user","content":"after revoke"}],"max_tokens":16}'

# 4) 查询多租户用量与余额账本
curl -s -H "x-admin-key: gw-admin-demo-local" http://127.0.0.1:3100/admin/usage
```

**实验 4：把第 1 篇 Harness 用虚拟 Key 零改造接入治理网关**

```bash
LLM_BASE_URL=http://127.0.0.1:3100/v1 \
LLM_API_KEY="$DEV_KEY" \
LLM_MODEL=agent-auto \
npm run harness:01
```

在对话中输入问题后，终端 2 会实时打印对应的 `tenant=tenant-dev`、`route=agent-auto -> local-qwen`（或故障切换至云端）以及每轮精确的 `$cost` 与 Token 账单。

## 本节暴露的新问题

至此，我们的推理网关已经拥有了**高可用容灾 + 多租户鉴权 + 双维度限流 + 并发预算硬卡控**这四根生产支柱。但把视线拉回“专服务于 AI Agent 工作负载”这一独特场景，当前网关还存在 4 个深层次瓶颈：

1. **无状态路由会打散长会话的 KV Cache / Prefix Cache**：当前网关把每笔请求都当成互不相关的普通文本，多本地副本间只做 SWRR 轮询。但 Agent 在多步 ReAct 循环里每一轮都在复用完全相同的 System Prompt、工具定义与历史前缀——如果同一会话的第 1~8 轮被随机打散到不同本地引擎实例，KV Cache 命中率会归零，Prefill 延迟翻倍。需要引入面向多副本的 **Session / Prefix 亲和粘性路由**。
2. **缺少面向 Agent 的输入/输出安全护栏与协议修复**：当 Agent 读取外部网页或仓库文档再回喂模型时，请求中可能夹带用户敏感 PII（手机号、身份证、密钥）或间接 Prompt Injection；而部分开源本地模型在流式输出 `tool_calls` 时偶发 JSON 括号残缺或格式抖动。网关层应当提供可插拔的 **Input/Output Guardrails 与工具调用协议规范化**。
3. **客户端与服务端链路割裂，缺少端到端 `x-trace-id` 串联**：第 1 篇第 7 章已经为 Harness 沉淀了 `.traces/` 全链路事件日志，第 2 篇网关也有了自己的 `requests.jsonl` 与 `ledger.jsonl`，但两边还没有通过统一的 `x-trace-id` 关联起来，出了慢请求或高费用还无法一键从 Agent 某一步工具调用直溯到对应的网关路由与账本记录。
4. **缺少面向全栈复用的网关运行时 SDK 与端到端切流闭环**：前 3 章都在独立章节目录内迭代，下一章 `gateway/04-agent-aware-gateway` 不仅要补齐上述 Agent-Aware 能力，还将把前 4 章沉淀的核心模块提炼成可复用的 `src/gateway/` SDK，并完成与第 1 篇 `harness/07-event-stream-ui` 的全栈联动切流。
