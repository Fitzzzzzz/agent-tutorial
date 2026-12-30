# 第 2 篇第 02 章：多上游路由与容灾熔断（`gateway/02-routing-resilience`）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现零新增依赖、完全自包含的多上游路由与容灾熔断推理网关 `gateway/02-routing-resilience/`，开箱支持从 `.env` 自动组装「本地 Qwen 主 + 云端 API 备」混合容灾链路（并支持 `--config` JSON 自定义权重路由表），完成本机真实容灾切流实测与第 02 章主线教程。

**Architecture:** 采用严格分层模块：`types.ts` 定义契约，`config.ts` 负责 `.env` 自动混合装配与 `--config` JSON 校验及防自环护栏，`circuit-breaker.ts` 实现三态熔断器（`closed`/`open`/`half_open` 单探针并发锁），`router.ts` 实现逻辑别名解析、Nginx 平滑加权轮询与主备优先级排序，`proxy.ts` 落实 Pre-first-byte 指数退避重试、可重试错误分类、自动 Fallback 与断连级联取消，全部支持时钟/延迟/网络注入以实现毫秒级确定性 TDD 测试。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:http`, `node:test`, `node:fs`, `node:crypto`), OpenAI SDK (`openai` 用于集成测试), VitePress + Mermaid + `agent-console` Shiki grammar。零新增 npm 依赖。

---

## Task Overview

- **Task 1**: 注册 `package.json` 脚本（`gateway:02`、`test:gateway02`）、更新 `.env.example` 与 `agent-console.json` 语法高亮，并实现 `gateway/02-routing-resilience/types.ts`、`sse-tap.ts`、`logger.ts`
- **Task 2**: TDD 实现三态熔断器 `gateway/02-routing-resilience/circuit-breaker.ts` + `circuit-breaker.test.ts`
- **Task 3**: TDD 实现逻辑别名路由器与平滑加权轮询 `gateway/02-routing-resilience/router.ts` + `router.test.ts` 与配置加载器 `config.ts` + `config.test.ts`
- **Task 4**: TDD 实现容灾代理内核 `gateway/02-routing-resilience/proxy.ts` + `proxy.test.ts`（覆盖主挂切备、退避重试、400 不重试、流中绝不拼接、熔断秒切、半开恢复、全熔断 503、真实 `openai` SDK）
- **Task 5**: 实现 CLI 启动入口 `gateway/02-routing-resilience/index.ts` 并提供 `routes.example.json` 配置示例
- **Task 6**: 本机真实「本地 Qwen（`gateway:00`）主 + 云端 DeepSeek 备」混合容灾与熔断自动恢复端到端实测（含 `harness:01` 以 `LLM_MODEL=agent-auto` 零代码切流实测）
- **Task 7**: 撰写主线教程 `docs/gateway/02-routing-resilience/index.md`，挂载至 VitePress 侧边栏与第 0 篇路线表，并跑通全仓库回归与构建验收

---

### Task 1: 注册脚本、补充配置模板并创建 `types.ts`、`sse-tap.ts`、`logger.ts`

**Files:**
- Modify: `package.json`
- Modify: `.env.example`
- Modify: `docs/.vitepress/grammars/agent-console.json`
- Create: `gateway/02-routing-resilience/types.ts`
- Create: `gateway/02-routing-resilience/sse-tap.ts`
- Create: `gateway/02-routing-resilience/logger.ts`

- [ ] **Step 1**: 在 `package.json` 中注册 `"gateway:02": "tsx gateway/02-routing-resilience/index.ts"` 与 `"test:gateway02": "tsx --test gateway/02-routing-resilience/*.test.ts"`。
- [ ] **Step 2**: 在 `.env.example` 中补充 `CLOUD_UPSTREAM_URL`、`CLOUD_UPSTREAM_API_KEY`、`CLOUD_UPSTREAM_MODEL`、`GATEWAY_CB_THRESHOLD`、`GATEWAY_CB_COOLDOWN_MS`、`GATEWAY_MAX_RETRIES`、`GATEWAY_RETRY_BASE_MS` 可选注释。
- [ ] **Step 3**: 在 `docs/.vitepress/grammars/agent-console.json` 中补充 `Router|CircuitBreaker|Fallback` 运行时标签与 `路由表|上游状态|熔断` 状态键高亮。
- [ ] **Step 4**: 创建 `gateway/02-routing-resilience/types.ts`（含 `// #region routing-types`）：定义 `UpstreamTarget`、`RouteTargetRef`、`RouteRule`、`RetryPolicy`、`CircuitBreakerConfig`、`CircuitState`、`UpstreamHealthSnapshot`、`ResilientGatewayConfig`、`RequestOutcome`（新增 `'circuit_open'`）、`GatewayRequestLog`（新增 `routeAlias`, `upstreamId`, `attempts`, `fallbackUsed`, `attemptErrors?`）、`UpstreamMetrics`、`GatewayMetricsSummary`（含 `fallbackRequests` 与 `byUpstream: Record<string, UpstreamMetrics>`）。
- [ ] **Step 5**: 创建 `gateway/02-routing-resilience/sse-tap.ts`（自包含零缓冲 `SseTapParser` + `parseNonStreamResponse` + `computeLatencyMetrics`）。
- [ ] **Step 6**: 创建 `gateway/02-routing-resilience/logger.ts`（增强版 `AccessLogStore`，聚合总体指标、Fallback 次数与按 `upstreamId` 分组统计，落盘 `<logDir>/access.jsonl`）。
- [ ] **Step 7**: 运行 `npm run typecheck` 验证通过并提交 `feat(gateway-02): add routing types, SSE tap, enhanced logger, and scripts`。

---

### Task 2: TDD 实现三态熔断器 `circuit-breaker.ts`

**Files:**
- Create: `gateway/02-routing-resilience/circuit-breaker.test.ts`
- Create: `gateway/02-routing-resilience/circuit-breaker.ts`

- [ ] **Step 1**: 先编写 `circuit-breaker.test.ts`（使用注入虚拟时钟 `nowFn`）：
  - `closed` 状态下连续失败 < `failureThreshold` 时保持 `closed`，成功一次清零连续失败计数；
  - 达到 `failureThreshold` 时切换到 `open`，冷却期内 `acquire()` 返回 `{ allowed: false, retryAfterMs > 0 }`；
  - 冷却到期后首次 `acquire()` 切换到 `half_open` 并返回 `{ allowed: true, probe: true }`；
  - `half_open` 探测在途期间，第 2 个并发 `acquire()` 被拒绝（防惊群）；
  - 探针 `recordSuccess()` 恢复 `closed`；探针 `recordFailure()` 立刻重回 `open` 并重置冷却计时；
  - 探针 `releaseProbe()`（客户端断连场景）释放并发锁而不计失败，使下一个请求可继续探测；
  - `CircuitBreakerRegistry` 按 `upstreamId` 管理并输出 `UpstreamHealthSnapshot[]`。
- [ ] **Step 2**: 运行 `npx tsx --test gateway/02-routing-resilience/circuit-breaker.test.ts` 确认 TDD Red。
- [ ] **Step 3**: 实现 `gateway/02-routing-resilience/circuit-breaker.ts`（含 `// #region circuit-breaker`）。
- [ ] **Step 4**: 运行 `npx tsx --test gateway/02-routing-resilience/circuit-breaker.test.ts && npm run typecheck` 确认 100% PASS。
- [ ] **Step 5**: 提交 `feat(gateway-02): implement three-state circuit breaker with half-open probe lock`。

---

### Task 3: TDD 实现逻辑别名路由器 `router.ts` 与配置装配器 `config.ts`

**Files:**
- Create: `gateway/02-routing-resilience/router.test.ts`
- Create: `gateway/02-routing-resilience/router.ts`
- Create: `gateway/02-routing-resilience/config.test.ts`
- Create: `gateway/02-routing-resilience/config.ts`

- [ ] **Step 1**: 先编写 `router.test.ts`：
  - 逻辑别名 `agent-auto` 按 `priority` 升序产出主备候选链（标记 `isFallback: priority > minPriority`）；
  - 同优先级组内 Nginx 平滑加权轮询（如权重 `3:1`，连续 4 次解析首位为 `A, A, B, A`），且每次均包含组内剩余备选节点；
  - 传入物理模型名时直连匹配该 `defaultModel` 的上游；传入未知模型名时回退 `defaultRoute`；
  - `listLogicalModels()` 返回所有已注册的逻辑别名供 `/v1/models` 使用。
- [ ] **Step 2**: 先编写 `config.test.ts`：
  - 从 `.env` 环境变量自动装配 `local-qwen` + `cloud-primary` 及 `agent-auto` / `agent-local` / `agent-cloud`；
  - 防自环测试：当 `LLM_BASE_URL` 指向本网关 `127.0.0.1:3100/v1` 时自动跳过并给出告警，绝不注册成上游；
  - 加载 `--config` JSON 文件（含 `${ENV_VAR}` 密钥替换）与非法配置报错（不存在的 `upstreamId`、重复 ID、无效权重）。
- [ ] **Step 3**: 运行测试确认 TDD Red。
- [ ] **Step 4**: 实现 `gateway/02-routing-resilience/router.ts`（含 `// #region model-router`）与 `gateway/02-routing-resilience/config.ts`（含 `// #region hybrid-config`）。
- [ ] **Step 5**: 运行 `npx tsx --test gateway/02-routing-resilience/router.test.ts gateway/02-routing-resilience/config.test.ts && npm run typecheck` 确认 100% PASS。
- [ ] **Step 6**: 提交 `feat(gateway-02): add weighted alias router and hybrid env/JSON config loader`。

---

### Task 4: TDD 实现容灾代理内核 `proxy.ts` 与端到端集成测试

**Files:**
- Create: `gateway/02-routing-resilience/proxy.test.ts`
- Create: `gateway/02-routing-resilience/proxy.ts`

- [ ] **Step 1**: 先编写 `proxy.test.ts`（使用注入快速 `sleepFn` 与可控 `nowFn` 实现毫秒级全链路确定性测试）：
  1. 正常路由 `agent-auto` 命中 `local-qwen`，返回头 `x-gateway-upstream=local-qwen`、`x-gateway-fallback=false`、`x-gateway-attempts=1`；
  2. 主上游先返回一次 `503` 再恢复 `200` → 同上游退避重试成功（`x-gateway-upstream=local-qwen`、`x-gateway-attempts=2`、`x-gateway-fallback=false`）；
  3. 主上游持续 `503` / 宕机 → 重试耗尽后无缝 Fallback 到 `cloud-primary`（`x-gateway-upstream=cloud-primary`、`x-gateway-fallback=true`）；
  4. 主上游返回 `400 invalid_request_error` → 立即透传客户端，不重试、不 Fallback、不增加熔断失败计数；
  5. **Pre-first-byte 安全边界证明**：主上游返回 `200 text/event-stream` 吐出第 1 个 chunk 后强行断开 TCP → 备上游调用次数严格为 `0`（绝不把两段模型回复拼在一起）；
  6. 熔断开启 + 冷却恢复全周期：主上游连续失败达阈值进入 `open` → 下一次请求 0 次触达主上游直接秒切备源 → 推进虚拟时钟越过 `cooldownMs` → 下一请求 `half_open` 单探针命中恢复后的主上游成功 → `GET /gateway/upstreams` 显示 `state: "closed"`；
  7. 全上游均处于 `open` 状态 → 快速返回 `503` 与 `Retry-After` 头，记录 `outcome: 'circuit_open'`；
  8. 真实 `openai` SDK 客户端使用逻辑模型 `agent-auto` 完成流式对话 + 查询 `/v1/models`、`/gateway/upstreams`、`/gateway/routes`、`/gateway/metrics`、`/gateway/logs`。
- [ ] **Step 2**: 运行 `npx tsx --test gateway/02-routing-resilience/proxy.test.ts` 确认 TDD Red。
- [ ] **Step 3**: 实现 `gateway/02-routing-resilience/proxy.ts`（含 `// #region resilient-dispatch` 聚焦重试/Fallback/熔断核心循环，保持括号语法完整平衡便于 VitePress 直连）。
- [ ] **Step 4**: 运行 `npm run test:gateway02 && npm run typecheck`（localhost 测试需要 `BypassSandbox: true`）确认 100% PASS。
- [ ] **Step 5**: 提交 `feat(gateway-02): implement resilient routing proxy with backoff retry, fallback, and circuit breaker`。

---

### Task 5: 实现 CLI 入口 `index.ts` 与路由表配置样例 `routes.example.json`

**Files:**
- Create: `gateway/02-routing-resilience/index.ts`
- Create: `gateway/02-routing-resilience/routes.example.json`

- [ ] **Step 1**: 创建 `gateway/02-routing-resilience/index.ts`（含 `// #region gateway02-cli`），支持 `--config`、`--host`、`--port`、`--log-dir`、`--help`，启动时打印上游清单、逻辑路由表和观测端点，请求完成输出包含 `route=... upstream=... attempts=... [FALLBACK]` 的单行 `[Gateway]` 日志，支持 `SIGINT`/`SIGTERM` 优雅退出。
- [ ] **Step 2**: 创建 `gateway/02-routing-resilience/routes.example.json`（展示多本地副本权重 3:1 + 云端 Fallback `${LLM_API_KEY}` 配置模板，零真实密钥、零私密路径）。
- [ ] **Step 3**: 验证 `npm run typecheck && npm run gateway:02 -- --help && npm run test:gateway02`。
- [ ] **Step 4**: 提交 `feat(gateway-02): add CLI entrypoint and example routes config`。

---

### Task 6: 本机真实混合容灾与熔断恢复端到端实测

- [ ] **Step 1**: 启动 `npm run gateway:00`（本地 Qwen `127.0.0.1:8080`）与 `npm run gateway:02`（自动读取 `.env` 挂载 `local-qwen` 主 + `cloud-primary` DeepSeek 备，调小 `--cb-threshold 2 --cb-cooldown-ms 8000` 便于现场观察完整熔断与恢复周期）。
- [ ] **Step 2**: 实测 4 步完整容灾剧本并记录真实日志与 `/gateway/upstreams` 快照：
  1. 正常状态请求 `agent-auto` → 命中 `local-qwen`（`fallback=false`）；
  2. 停掉 `gateway:00`，连续请求 `agent-auto` → 自动 Fallback 至 `cloud-primary`（`fallback=true`），第 2 次失败后 `local-qwen` 熔断 `open`，第 3 次请求 0ms 跳过本地秒切云端；
  3. 重新拉起 `gateway:00`，等待 8s 冷却到期后发请求 → `half_open` 单探针探测成功，`local-qwen` 恢复 `closed`，流量回归本地；
  4. 用第 1 篇 `harness:01`（`LLM_BASE_URL=http://127.0.0.1:3100/v1`、`LLM_MODEL=agent-auto`）完成零代码切流对话。
- [ ] **Step 3**: 关闭全部临时后台进程并清理 `.gateway-logs/`。

---

### Task 7: 撰写第 02 章主线教程、更新导航并全量回归验收

**Files:**
- Create: `docs/gateway/02-routing-resilience/index.md`
- Modify: `docs/.vitepress/config.ts`
- Modify: `docs/00-mental-model/index.md`

- [ ] **Step 1**: 撰写 `docs/gateway/02-routing-resilience/index.md`（严格遵循 `AGENTS.md`：真实本机混合容灾 `agent-console` 实录 + 目录树 → 上一章暴露的问题 → Mermaid 路由与熔断状态机 `stateDiagram-v2` + Pre-first-byte 容灾时序图 → VitePress 源码直连 `types.ts#routing-types`、`circuit-breaker.ts#circuit-breaker`、`router.ts#model-router`、`config.ts#hybrid-config`、`proxy.ts#resilient-dispatch`、`index.ts#gateway02-cli` → 动手运行与 3 个容灾实验 → 引出下一章 `gateway/03-auth-ratelimit-budget`）。
- [ ] **Step 2**: 更新 `docs/.vitepress/config.ts` 侧边栏与 `docs/00-mental-model/index.md` 第 2 篇总表链接。
- [ ] **Step 3**: 运行全仓库回归验收（`typecheck` + `test:harness04~07` + `test:sdk` + `test:gateway01` + `test:gateway02` + `eval` + `docs:build`），确认 100% PASS。
- [ ] **Step 4**: 提交 `docs(gateway-02): add G2 routing, fallback, and circuit breaker tutorial`。
