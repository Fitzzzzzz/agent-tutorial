# 第 2 篇第 02 章：多上游路由与容灾熔断（`gateway/02-routing-resilience`）— 设计规格

- **日期**：2026-12-30
- **目标范围**：
  - `gateway/02-routing-resilience/`（完全自包含的多上游路由、指数退避重试、主备 Fallback、三态熔断器与增强观测推理网关 + 全套单元与集成测试）
  - `package.json`（注册 `gateway:02`、`test:gateway02`）与 `.env.example`（补充 `CLOUD_UPSTREAM_*` 与 `GATEWAY_CB_*` / `GATEWAY_RETRY_*` 可选配置）
  - `docs/gateway/02-routing-resilience/index.md`（主线教程，含本机真实本地 Qwen + 云端 API 混合容灾与熔断恢复实测实录）+ `docs/.vitepress/config.ts` + `docs/00-mental-model/index.md` + `docs/.vitepress/grammars/agent-console.json`
- **零新增 npm 依赖**：沿用原生 Node 22 `http` / `fetch` / `node:test` 与 `openai` SDK（用于集成测试），全模块支持时钟与网络注入以实现毫秒级确定性单测。

---

## 1. 目标与核心问题

`gateway/01-minimal-proxy` 建立了零缓冲 SSE 透传、TTFT/TPOT 观测与断连级联取消能力，但单通道代理在真实使用中立刻暴露出 3 类可用性与治理问题：

1. **单上游单点故障（SPOF）**：本地推理引擎进程崩溃、显存 OOM 或上游临时返回 `429`/`503` 时，所有请求直接报错，无法自动重试或无缝降级到云端备源。
2. **客户端与底层物理部署路径强耦合**：客户端必须填写具体的模型权重路径或某家供应商的模型名，切换模型或升级权重时所有客户端都要修改配置。
3. **缺少故障隔离与熔断保护**：当本地引擎宕机或某个上游持续 5xx/超时时，如果每个新请求都傻等超时，会把所有调用方一起拖垮；且一旦上游恢复，缺乏受控的半开单探针恢复机制。

本章构建「**逻辑模型别名路由 + 组内加权轮询 + 跨优先级 Fallback + Pre-first-byte 指数退避重试 + 三态熔断器**」的高可用推理网关，开箱支持从 `.env` 自动组装 **本地 Qwen（主）+ 云端 API（备）** 的混合容灾链路，并支持 `--config <file.json>` 自定义任意多上游权重路由表。

---

## 2. 目录结构与模块边界

```text
gateway/02-routing-resilience/
├── types.ts                 # 上游定义、路由规则、重试/熔断配置、增强访问日志与观测快照类型
├── config.ts                # 零配置 .env 混合路由装配 + --config JSON 加载校验 + 防自环护栏
├── circuit-breaker.ts       # 三态熔断器（closed / open / half_open）+ 半开单探针并发锁 + 熔断注册表
├── circuit-breaker.test.ts  # 熔断器状态转换、冷却到期、单探针防惊群、恢复与重开单元测试
├── router.ts                # 逻辑模型别名解析、组内加权轮询（WRR）、优先级 Fallback 候选链生成
├── router.test.ts           # 路由别名、权重分布、熔断跳过与全熔断兜底单元测试
├── sse-tap.ts               # 零缓冲 SSE 旁路解析与延迟指标计算（与 G1 对齐）
├── logger.ts                # 增强 AccessLogStore（记录 upstreamId/attempts/fallbackUsed + 按上游统计）
├── proxy.ts                 # 容灾代理内核（pre-first-byte 安全重试/Fallback + 级联取消 + 观测端点）
├── proxy.test.ts            # 集成测试（主挂切备、429/503 退避重试、400 不重试、流中绝不拼接、熔断恢复、openai SDK）
└── index.ts                 # CLI 入口（npm run gateway:02）
```

---

## 3. 核心数据结构（`types.ts`）

```ts
export interface UpstreamTarget {
  id: string;                  // 唯一标识，如 'local-qwen'、'cloud-primary'
  baseUrl: string;             // OpenAI 兼容 Base URL（自动去尾斜杠）
  apiKey?: string;             // 可选；若未配置则本地无密钥或透传
  defaultModel: string;        // 转发给该上游时使用的物理模型名
  timeoutMs?: number;          // 单次首包/请求超时（覆盖全局默认）
}

export interface RouteTargetRef {
  upstreamId: string;
  model?: string;              // 可选；覆盖 UpstreamTarget.defaultModel
  priority: number;            // 越小越优先（1 = 主组，2 = 备组...）
  weight: number;              // 同优先级组内加权轮询权重（>= 1）
}

export interface RouteRule {
  alias: string;               // 逻辑模型别名，如 'agent-auto' / 'agent-local' / 'agent-cloud'
  targets: RouteTargetRef[];
}

export interface RetryPolicy {
  maxRetriesPerTarget: number; // 单个上游允许的额外重试次数（默认 1，即最多尝试 2 次）
  baseDelayMs: number;         // 退避基础延迟（默认 250ms）
  maxDelayMs: number;          // 退避延迟上限（默认 2000ms）
  jitterRatio: number;         // 随机抖动比例 [0, 1]（默认 0.2）
}

export interface CircuitBreakerConfig {
  failureThreshold: number;    // 连续可重试失败次数阈值（默认 3）
  cooldownMs: number;          // open 状态冷却毫秒数（默认 15000）
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface UpstreamHealthSnapshot {
  id: string;
  baseUrl: string;
  defaultModel: string;
  state: CircuitState;
  consecutiveFailures: number;
  halfOpenInFlight: boolean;
  retryAfterMs: number;        // open 状态下距离进入 half_open 的剩余毫秒数
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  lastError?: string;
  lastFailureAt?: string;
  lastSuccessAt?: string;
}
```

增强的 `GatewayRequestLog` 在 G1 基础上增加：
- `routeAlias: string`（匹配到的逻辑路由别名，未匹配时为 `'direct'`）
- `upstreamId: string`（最终承接请求的上游 ID，全部失败时为最后一次尝试的上游或 `'none'`）
- `attempts: number`（总尝试次数，含同上游重试与跨上游 Fallback）
- `fallbackUsed: boolean`（是否降级到了非首选优先级上游）
- `attemptErrors?: string[]`（历次失败摘要，便于排障回溯）

---

## 4. 零配置 `.env` 装配与 `--config` 校验（`config.ts`）

### 4.1 `.env` 自动混合装配规则
当未指定 `--config` 时，从环境变量自动构建 `ResilientGatewayConfig`：
1. **本地上游 `local-qwen`**：
   - `baseUrl`：`GATEWAY_UPSTREAM_URL` 或 `http://${LOCAL_ENGINE_HOST ?? '127.0.0.1'}:${LOCAL_ENGINE_PORT ?? '8080'}/v1`
   - `defaultModel`：`LOCAL_MODEL_PATH` 或 `GATEWAY_UPSTREAM_MODEL`（均为空时跳过注册或占位提示）
   - `timeoutMs`：`Number(GATEWAY_LOCAL_TIMEOUT_MS ?? 90_000)`
2. **云端备源 `cloud-primary`**：
   - 优先读 `CLOUD_UPSTREAM_URL` / `CLOUD_UPSTREAM_API_KEY` / `CLOUD_UPSTREAM_MODEL`；
   - 若未设置专用 `CLOUD_UPSTREAM_*`，则自动回退读取 `.env` 中的 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`；
   - **防自环护栏**：解析 `baseUrl` 的 `hostname` 与 `port`，若指向本网关监听地址（如 `127.0.0.1:${port}` 或 `localhost:${port}`），拒绝将其注册为 `cloud-primary` 并打印明确警告，彻底杜绝自环死循环！
3. **自动生成的逻辑模型路由表**：
   - `agent-auto`（作为 `defaultRoute`）：若本地与云端均存在，Priority 1 `local-qwen` → Priority 2 `cloud-primary`；若仅存在一个则指向该上游。
   - `agent-local`（若 `local-qwen` 存在）：仅 `local-qwen`。
   - `agent-cloud`（若 `cloud-primary` 存在）：仅 `cloud-primary`。
4. **参数环境变量覆盖**：`GATEWAY_CB_THRESHOLD`（默认 `3`）、`GATEWAY_CB_COOLDOWN_MS`（默认 `15000`）、`GATEWAY_MAX_RETRIES`（默认 `1`）、`GATEWAY_RETRY_BASE_MS`（默认 `250`）。

### 4.2 `--config <routes.json>` 自定义路由表
支持 JSON 文件定义任意多个 `upstreams`、`routes`（含 `priority` 与 `weight`）、`defaultRoute`、`retry`、`circuitBreaker`，加载时执行严格结构校验（唯一 `upstream.id`、所有 `route.targets[].upstreamId` 必须存在、`weight >= 1`、`priority >= 1`、防自环检查），同时支持 `${ENV_VAR}` 占位符解析 `apiKey`（避免密钥硬编码进 JSON 路由文件）。

---

## 5. 核心容灾不变量与算法

### 5.1 三态熔断器（`circuit-breaker.ts`）
每个上游拥有独立 `CircuitBreaker` 实例（通过 `CircuitBreakerRegistry` 管理），支持注入 `nowFn`：
- `closed`：`acquire()` 返回 `{ allowed: true, probe: false }`；
  - `recordSuccess()`：重置 `consecutiveFailures = 0`，累计 `totalSuccesses += 1`。
  - `recordFailure(reason)`：`consecutiveFailures += 1`，`totalFailures += 1`；若 `consecutiveFailures >= failureThreshold`，切换到 `open` 并记录 `openedAt = nowFn()`。
- `open`：
  - 若 `nowFn() - openedAt < cooldownMs`：`acquire()` 返回 `{ allowed: false, retryAfterMs }`。
  - 若冷却到期：自动进入 `half_open`，置 `halfOpenInFlight = true`，返回 `{ allowed: true, probe: true }`（**仅此 1 条并发请求获得探测权**）。
- `half_open`：
  - 若 `halfOpenInFlight === true`：其他并发请求调用 `acquire()` 返回 `{ allowed: false, retryAfterMs: 0 }`（被 Router 跳过走备源，防止惊群打垮刚恢复的上游）。
  - 探测请求调用 `recordSuccess()` → 恢复 `closed`，清零 `consecutiveFailures` 与 `halfOpenInFlight`。
  - 探测请求调用 `recordFailure(reason)` → 立刻重回 `open`，刷新 `openedAt = nowFn()`，清零 `halfOpenInFlight`。
  - 探测请求若因客户端主动断连而取消，必须调用 `releaseProbe()` 释放 `halfOpenInFlight`，避免上游永久卡死在半开锁定态！

### 5.2 路由与加权轮询（`router.ts`）
给定客户端请求的 `model`：
1. 查找 `routes` 中 `alias === model` 的规则；若未命中：
   - 若直接匹配某个 `upstream.defaultModel`，生成直连该上游的候选；
   - 否则回退到 `defaultRoute`（如 `agent-auto`）。
2. 将目标按 `priority` 升序分组（如 Priority 1 主组、Priority 2 备组）。
3. 每个优先级组内使用 **平滑加权轮询（Smooth Weighted Round-Robin，Nginx 算法）** 决定组内首个目标及后续顺序，确保流量按权重均匀交错分配而非连续扎堆。
4. 依次展平生成完整有序候选列表，并通过 `CircuitBreakerRegistry.peekState()` 标注哪些上游当前处于 `open` 跳过态；
   - 若某优先级的全部候选均 `open`，Router 自动跳到下一优先级（秒切备源）；
   - **全熔断快速失败**：若整条候选链的所有上游均处于 `open` / 半开探测占用，直接返回 OpenAI 规范的 `503 Service Unavailable`（附带最短 `Retry-After` 秒数），避免雪崩重试。

### 5.3 Pre-first-byte 重试、Fallback 与断连取消（`proxy.ts`）
对有序候选列表逐个执行：
1. **获取熔断许可**：`const permit = breakers.acquire(candidate.upstream.id)`；若 `!permit.allowed`，跳过该候选并记录跳过原因。
2. **单上游尝试循环（`attemptIndex = 0 .. maxRetriesPerTarget`）**：
   - 若客户端已断连（`clientAborted`），立刻中止循环；若持有 `permit.probe`，调用 `breakers.releaseProbe(...)`。
   - 为本次尝试创建独立 `attemptAbort`（绑定全局客户端断连 + 本次上游 `timeoutMs`）。
   - 发起 `fetchFn(${upstream.baseUrl}/chat/completions)`：
     - **情况 A：网络异常或超时（Headers 尚未发出）**：
       - 记录可重试错误；若还有剩余重试次数且非 `half_open` 探针（半开探针失败即刻重开熔断、不原地重试），等待 `computeBackoffDelay(attemptIndex)`（支持客户端断连即时唤醒中止等待！）后再试；
       - 否则调用 `breakers.recordFailure(upstreamId, reason)`，切换到下一个备选上游（Fallback）。
     - **情况 B：上游返回非 2xx**：
       - 读取错误体；
       - 若状态码属于**可重试集合**（`408 | 429 | 500 | 502 | 503 | 504`）：按情况 A 处理（支持重试/Fallback + 计入熔断失败）；
       - 若状态码属于**不可重试客户端错误**（`400 | 401 | 403 | 404 | 422` 等）：**绝不重试、绝不计入熔断失败**（若为 `half_open` 探针则 `releaseProbe`），原样透传给客户端并记录 `outcome: 'upstream_error'`。
     - **情况 C：上游返回 2xx**：
       - 立即锁定当前上游！响应头附带 `x-request-id`、`x-gateway-upstream`、`x-gateway-attempts`、`x-gateway-fallback`；
       - **SSE 流式**：`flushHeaders()` 后零缓冲透传 + `SseTapParser` 旁路观测；流一旦开始，即使中途 upstream 断流也不允许重试/Fallback（保证回复不拼接）；流正常完成调用 `breakers.recordSuccess()`；流中途因上游异常中断调用 `breakers.recordFailure()` 并结束响应；客户端主动断连则 `releaseProbe()`（若探针）且不计失败。
       - **非流式**：读完 JSON、解析 usage、`breakers.recordSuccess()`、返回给客户端。
3. **所有候选均失败**：返回标准 OpenAI `502` / `503` / `504` 错误 JSON，记录完整 `attemptErrors` 供排障。

---

## 6. 观测端点契约

| 路由 | 行为 |
| :--- | :--- |
| `GET /health` | 返回 `{ status: "ok", upstreams: N, healthyUpstreams: M, defaultRoute }` |
| `GET /v1/models` | 返回网关暴露的逻辑模型别名列表（`agent-auto`、`agent-local`、`agent-cloud` 等） |
| `POST /v1/chat/completions` | 逻辑模型路由 + 重试 + 熔断 + Fallback + 零缓冲 SSE 透传 |
| `GET /gateway/upstreams` | 返回所有上游的 `UpstreamHealthSnapshot[]`（熔断状态、连续失败数、剩余冷却时间、成功/失败统计） |
| `GET /gateway/routes` | 返回当前生效的逻辑模型路由表与 `defaultRoute` |
| `GET /gateway/metrics` | 返回总体指标（TTFT P50/P95、总 Token、Fallback 次数）+ 按 `upstreamId` 维度的聚合统计 |
| `GET /gateway/logs?limit=20` | 返回最近 N 条增强 `GatewayRequestLog` |

---

## 7. 测试与验收标准

1. **单元测试**：
   - `circuit-breaker.test.ts`：连续失败触发 `open` → 冷却内拒放 → 冷却到期转 `half_open` → 并发第 2 请求被挡（防惊群）→ 探测成功回 `closed` / 探测失败重开 `open` / 客户端取消释放探针锁。
   - `router.test.ts`：别名解析、未知模型回退 `defaultRoute`、平滑加权轮询（如 3:1 权重 4 次请求精确产出 `A, A, B, A` 分布）、按 `priority` 升序排列主备。
2. **端到端集成测试（`proxy.test.ts`）**：
   - 主上游挂掉（`ECONNREFUSED` / `503`）→ 指数退避重试后无缝 Fallback 至备上游，返回头带 `x-gateway-upstream=backup`、`x-gateway-fallback=true`、`x-gateway-attempts>=2`。
   - 上游返回 `400` / `401` → 立即透传客户端，不重试、不 Fallback、不触发熔断。
   - **Pre-first-byte 护栏验证**：主上游返回 `200 text/event-stream` 吐出第 1 个 chunk 后强行断开 TCP → 断言备上游 **0 次被调用**（绝不拼接两段不同模型回复）。
   - 熔断器触发 `open` 后新请求 0ms 跳过主上游直达备上游；注入可控时钟推进越过 `cooldownMs` → `half_open` 单探针命中主上游成功后恢复 `closed`，后续流量自动切回主上游。
   - 全上游均熔断 → 快速返回 `503` 与 `Retry-After`。
   - 真实 `openai` SDK 客户端使用逻辑模型名 `agent-auto` 完成流式 + 非流式调用。
3. **本机真实混合容灾实测**：
   - 启动 `npm run gateway:00`（本地 Qwen）+ `npm run gateway:02`（自动挂接本地 Qwen 主 + `.env` 云端备源）。
   - 实测：正常命中 `local-qwen` → 停掉 `gateway:00` 触发 Fallback 切云端 + 熔断 `open` → 重新拉起 `gateway:00` 冷却后 `half_open` 自动恢复回本地 → `harness:01` 以 `LLM_MODEL=agent-auto` 零代码体验容灾切换。
4. **文档与全量回归**：`docs/gateway/02-routing-resilience/index.md` + 侧边栏挂载 + `typecheck` + 全部测试 + `eval` + `docs:build` 100% 通过。
