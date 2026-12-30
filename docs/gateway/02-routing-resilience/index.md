# 02. 多上游路由与容灾熔断

> 对应源码：`gateway/02-routing-resilience/types.ts`、`config.ts`、`circuit-breaker.ts`、`router.ts`、`proxy.ts`、`index.ts`、`routes.example.json`

## 在这章你会看到什么

在上一章我们跑通了单上游的零缓冲透明代理；本章我们把代理升级为**多上游逻辑路由与容灾熔断网关**：客户端只需向逻辑模型名 `agent-auto` 发起请求，网关会自动优先路由到本机 Apple Silicon 上运行的 Qwen 模型（`gateway:00`），一旦本机引擎崩溃或超时，立即在**首字节发出前**执行退避重试并无缝 Fallback 到云端 API；连续失败达到阈值后自动跳闸熔断，后续请求以 **0ms 本地探测开销**直奔云端备源，并在冷却期满且本地引擎恢复后通过单探测请求自动闭环自愈。

以下是 Apple Silicon 本机 Qwen（`gateway:00`）+ 云端 API 混合部署下的真实 5 请求完整容灾与自愈实录：

```agent-console
# 启动多上游容灾代理（零配置自动读取 .env 装配本地 + 云端混合路由，设置失败阈值=2、冷却=6000ms）
$ npm run gateway:02 -- --cb-threshold 2 --cb-cooldown-ms 6000 --max-retries 1 --retry-base-ms 200
Gateway 02 多上游容灾代理已启动：http://127.0.0.1:3100
  路由表:
    agent-auto: P1[local-qwen(w=1)] -> P2[cloud-primary(w=1)]
    agent-local: P1[local-qwen(w=1)]
    agent-cloud: P1[cloud-primary(w=1)]
  熔断: failureThreshold=2, cooldownMs=6000ms | 重试: maxRetries=1, baseDelay=200ms
  日志目录: .gateway-logs
  观测端点: GET /health | GET /v1/models | GET /gateway/upstreams | GET /gateway/routes | GET /gateway/metrics | GET /gateway/logs

# 1) 本机推理引擎健康：agent-auto 直接命中 P1 本地 local-qwen（attempts=1）
[Gateway] gwreq-my9mgmdl-9958ed 200 ok (stream) | route=agent-auto -> local-qwen (attempts=1) | TTFT=1571ms | total=2562ms | 60.54 tok/s | in=17 out=60

# 2) 手动停掉本机 gateway:00：本地尝试 1 次 + 退避重试 1 次均失败，无感 Fallback 到云端（attempts=3）
[Fallback] gwreq-my9mh3td-f95ed2: local-qwen -> cloud-primary (fetch failed)
[Gateway] gwreq-my9mh3td-f95ed2 200 ok (stream) | route=agent-auto -> cloud-primary (attempts=3, FALLBACK) | TTFT=624ms | total=948ms | 185.19 tok/s | in=39 out=60

# 3) 第 2 次连续失败：命中 failureThreshold=2，local-qwen 熔断器跳闸 closed -> open，同时仍 Fallback 云端成功
[CircuitBreaker] local-qwen: closed -> open (fetch failed)
[Fallback] gwreq-my9mh4k8-7a9a79: local-qwen -> cloud-primary (fetch failed)
[Gateway] gwreq-my9mh4k8-7a9a79 200 ok (stream) | route=agent-auto -> cloud-primary (attempts=3, FALLBACK) | TTFT=461ms | total=816ms | 169.01 tok/s | in=41 out=60

# 4) 熔断冷却期内：O(1) 直接跳过 local-qwen（circuit_open），attempts=1，TTFT 从 624ms 骤降至 198ms！
[Fallback] gwreq-my9mh573-f89aa5: local-qwen -> cloud-primary (circuit_open)
[Gateway] gwreq-my9mh573-f89aa5 200 ok (stream) | route=agent-auto -> cloud-primary (attempts=1, FALLBACK) | TTFT=198ms | total=545ms | 172.91 tok/s | in=39 out=60

# 5) 重新拉起本地 gateway:00 且 6s 冷却期满：open -> half_open 放行单探测成功，立刻恢复 closed！
[CircuitBreaker] local-qwen: open -> half_open
[CircuitBreaker] local-qwen: half_open -> closed
[Gateway] gwreq-my9mhwi7-65421a 200 ok (stream) | route=agent-auto -> local-qwen (attempts=1) | TTFT=3219ms | total=4215ms | 60.24 tok/s | in=22 out=60

# 6) 查看聚合指标：5 次请求 100% 成功，其中 3 次无缝降级到 cloud-primary，零用户感知中断
$ curl -s http://127.0.0.1:3100/gateway/metrics
{
  "totalRequests": 5,
  "okRequests": 5,
  "errorRequests": 0,
  "abortedRequests": 0,
  "circuitOpenRequests": 0,
  "fallbackRequests": 3,
  "streamRequests": 5,
  "ttftP50Ms": 624,
  "ttftP95Ms": 3219,
  "avgTokensPerSec": 129.58,
  "totalPromptTokens": 158,
  "totalCompletionTokens": 300,
  "totalCachedTokens": 0,
  "byUpstream": {
    "local-qwen": {
      "requests": 2,
      "successes": 2,
      "errors": 0,
      "fallbacksToHere": 0,
      "promptTokens": 39,
      "completionTokens": 120
    },
    "cloud-primary": {
      "requests": 3,
      "successes": 3,
      "errors": 0,
      "fallbacksToHere": 3,
      "promptTokens": 119,
      "completionTokens": 180
    }
  }
}
```

本章源码目录结构如下：

```text
gateway/02-routing-resilience/
├── types.ts                 # 上游定义、路由规则、重试策略、熔断快照与分上游指标类型
├── config.ts                # 零配置 .env 混合装配、JSON 路由配置加载与自环防护 (isSelfLoopUrl)
├── circuit-breaker.ts       # 三态熔断器状态机 (Closed/Open/Half-Open) 与单探测防惊群锁
├── router.ts                # 逻辑模型别名路由器、优先级分组与 Nginx SWRR 平滑加权轮询
├── sse-tap.ts               # 复用第 1 章零缓冲 SSE 旁路解析器
├── logger.ts                # 扩展分上游维度统计与 Fallback / 熔断计数日志存储
├── proxy.ts                 # 首字节前容错分发 (dispatchWithResilience) + 零缓冲流式透传
├── index.ts                 # CLI 入口、实时容灾事件日志与观测端点服务
├── routes.example.json      # 多本地权重节点 + 云端备源的标准 JSON 路由配置模板
├── config.test.ts           # 配置解析、环境变量占位符展开与自环防护单元测试
├── circuit-breaker.test.ts  # 熔断状态转换、冷却期、单探测并发锁与 releaseProbe 单元测试
├── router.test.ts           # 别名路由、直连物理模型、SWRR 权重分布与优先级分组单元测试
└── proxy.test.ts            # 退避重试、主备 Fallback、熔断跳闸自愈、4xx 不重试与流式不拼接集成测试
```

## 上一章的瓶颈是什么？

上一章的 `gateway/01-minimal-proxy` 已经实现了零缓冲观测与客户端断连级联取消，但在实际长期运行中暴露了 3 个核心生产瓶颈：

1. **单上游单点故障（SPOF），无法兼顾本地优势与云端弹性**：本地推理引擎具备数据隐私、低延迟和离线可用优势，但也受限于本机显存容量、开源模型能力上限以及单机维护重启窗口。当本地模型下线、显存 OOM 或上游临时返回 `429/503` 时，单通道代理只能把错误原样甩给 Agent，导致多步 ReAct 任务半途夭折。混合部署（**本地优先 + 云端兜底**）正是兼顾两者优势的务实解。
2. **客户端与底层物理模型名强耦合**：客户端必须硬编码 `/models/Qwen3.5-35B-A3B-MLX` 或 `deepseek-chat` 这类具体部署标识。一旦需要替换模型版本、在多台本机实例间分流，或临时把流量切去云端，所有客户端配置都要跟着改。必须引入一层**逻辑模型别名路由**（如 `agent-auto`、`agent-local`、`agent-cloud`），由网关动态改写上游请求体里的 `model` 字段。
3. **缺少熔断故障隔离，反复探测拖垮首字延迟**：注意看上面真实实录里**请求 #2 与请求 #4 的 TTFT 对比**——在请求 #2 中，熔断器尚未打开，网关对着已宕机的本地端口尝试并退避重试后再切去云端，最终 `attempts=3`、**`TTFT=624ms`**；而在请求 #4 中，`local-qwen` 已经进入 `open` 状态，网关以 `O(1)` 内存判断直接跳过本地、`attempts=1` 直发云端，**`TTFT` 直接从 `624ms` 降到 `198ms`**（如果本地故障形态是 TCP 黑洞超时而非立刻 `ECONNREFUSED`，这个差距会扩大到数十秒）。没有熔断隔离，单节点故障会把所有请求的尾延迟一起拖死。

## 核心架构与数据流

### 1. 三态熔断器状态机（`CircuitBreaker`）

每个上游节点各自维护一台独立的三态熔断器。关键设计在于 `half_open` 阶段引入 `halfOpenInFlight` 单探测锁（防止冷却期结束瞬间涌入的并发请求把刚恢复的节点再次打挂），以及客户端主动断连时调用 `releaseProbe()` 释放探测锁而不误杀上游：

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> closed : 请求成功 -> consecutiveFailures 归零
  closed --> open : 连续上游故障达到 failureThreshold -> 记录 openedAt
  open --> open : 冷却期内直接拒绝 -> 返回 retryAfterMs
  open --> half_open : 冷却期已满 -> 首个请求加锁 halfOpenInFlight=true
  half_open --> half_open : 探测在途拒绝其他并发 / 客户端取消调用 releaseProbe 解锁
  half_open --> closed : 单次探测成功 -> 清零故障计数并解除熔断
  half_open --> open : 单次探测失败 -> 刷新 openedAt 重新冷却
```

### 2. 首字节前容错分发与零拼接流式透传时序

推理网关与普通 REST API 网关最大的区别在于**流式 SSE 响应的不可拼接性**：一旦网关向客户端写出了任意一个字节（`res.writeHead(200)` + 首包 Token），本次请求就永久锁定到当前上游，**严禁**在流式输出中途断流时再去 Fallback 另一个模型并把两段 Token 拼在一起。所有重试、退避与主备切换必须严格收敛在「收到上游 2xx 响应头之前」：

```mermaid
sequenceDiagram
  participant C as 客户端 Harness
  participant R as ModelRouter & Breakers
  participant P as ResilientProxy (proxy.ts)
  participant U1 as P1 本地引擎 (local-qwen)
  participant U2 as P2 云端备源 (cloud-primary)

  C->>P: POST /v1/chat/completions (model="agent-auto", stream=true)
  P->>R: resolve("agent-auto") -> [local-qwen(P1), cloud-primary(P2)]
  P->>R: breakers.acquire("local-qwen") -> allowed (closed)

  rect rgb(245, 240, 235)
    Note over P,U2: 首字节前安全容错窗口 (Pre-First-Byte Safe Window)
    P->>U1: 尝试 #1 (重写 model 为本地路径)
    U1--xP: 503 / 连接失败 (可重试错误)
    Note over P: 指数退避 + 抖动 sleep(baseDelay * 2^0)
    P->>U1: 尝试 #2 (重试)
    U1--xP: 依然失败 -> breakers.recordFailure("local-qwen")
    Note over P: 触发 onFallback: local-qwen -> cloud-primary
    P->>R: breakers.acquire("cloud-primary") -> allowed
    P->>U2: 尝试 #3 (重写 model 为云端模型 + 注入云端 apiKey)
    U2-->>P: 200 text/event-stream (响应头就绪!)
  end

  Note over P,C: 一旦发出首字节，永久锁定 U2，严禁中途拼接其他上游
  P-->>C: flushHeaders() + x-gateway-upstream: cloud-primary + x-gateway-fallback: true
  U2-->>P: SSE chunks...
  P-->>C: 零缓冲透传 chunk + 旁路 SseTapParser 统计 TTFT/Usage
  P->>R: 流式结束 -> breakers.recordSuccess("cloud-primary")
```

## 核心实现

### 1. 路由、熔断与观测数据结构（`types.ts`）

`types.ts` 扩展了上游定义（含独立 `apiKey`、`defaultModel` 与单上游 `timeoutMs`）、优先级+权重路由规则、`RetryPolicy`、`CircuitBreakerConfig`，以及带 `attempts`、`fallbackUsed`、`byUpstream` 的多上游观测指标模型：

<<< @/../gateway/02-routing-resilience/types.ts#routing-types

### 2. 零配置混合装配与自环防护（`config.ts`）

为了兼顾“开箱即用”与“生产精细编排”，`config.ts` 同时支持两种加载路径：
- **零配置模式（`buildConfigFromEnv`）**：直接读取 `.env`，发现本地推理配置（`LOCAL_MODEL_PATH` / `GATEWAY_UPSTREAM_URL`）与云端配置（`CLOUD_UPSTREAM_URL` / `LLM_BASE_URL`），自动合成 `agent-auto`（P1 本地 → P2 云端）、`agent-local`、`agent-cloud` 三条逻辑路由。
- **JSON 编排模式（`loadConfigFromFile`）**：支持 `--config routes.example.json` 配置多本地节点加权负载均衡，并安全展开 `${ENV_VAR}` 占位符，避免密钥硬编码进配置文件。

其中极易踩坑的一处工程细节是 **对称自环防护（`isSelfLoopUrl`）**：读者在测试第 1 篇 Harness 时，常常会把 `.env` 里的 `LLM_BASE_URL` 改成 `http://127.0.0.1:3100/v1`；如果此时直接启动监听在 `localhost:3100` 或 `0.0.0.0:3100` 的网关，`buildConfigFromEnv` 就会把网关自己当成云端上游，引发无限递归请求风暴。`isSelfLoopUrl` 把 `127.0.0.1`、`localhost`、`::1`、`0.0.0.0`、`::` 统一归类为本机等价地址，并在端口相同时主动剔除并告警（JSON 配置模式则直接 fail-fast 报错）：

<<< @/../gateway/02-routing-resilience/config.ts#hybrid-config

### 3. 三态熔断器与单探测防惊群（`circuit-breaker.ts`）

`CircuitBreaker` 不依赖任何后台定时器轮询——冷却期是否到期由惰性时间戳差值 `now - openedAt >= cooldownMs` 实时判定，既零 timer 泄漏又方便单元测试注入虚拟时钟 `nowFn`：

<<< @/../gateway/02-routing-resilience/circuit-breaker.ts#circuit-breaker

### 4. 逻辑模型别名路由与 Nginx SWRR 平滑加权轮询（`router.ts`）

`ModelRouter` 按三层优先级解析客户端传入的 `model`：
1. 精确命中逻辑别名（如 `agent-auto`）→ 按 `priority` 升序分主组与备源组；
2. 命中任意上游的物理 `defaultModel` → 兼容直连该上游（`routeAlias: 'direct'`）；
3. 空字符串或未知模型名 → 回落到 `defaultRoute`。

同优先级多节点负载分流采用 **Nginx Smooth Weighted Round-Robin（SWRR）** 算法而非普通加权轮询：对于 `5:1:1` 权重组合，普通轮询会连续把 5 个请求全部砸到节点 A（`A, A, A, A, A, B, C`）造成瞬时热点，而 SWRR 每轮累加 `effectiveWeight`、选中 `currentWeight` 最大者并减去 `totalWeight`，生成平滑交错的 **`A, A, B, A, C, A, A`** 序列，同时保留同组其余节点作为组内次选，确保整份候选列表不漏节点：

<<< @/../gateway/02-routing-resilience/router.ts#model-router

### 5. 首字节前容错分发核心（`proxy.ts`）

`dispatchWithResilience` 将路由候选列表、熔断许可、指数退避重试与超时/断连信号编织成闭环：

<<< @/../gateway/02-routing-resilience/proxy.ts#resilient-dispatch

### 6. CLI 入口与多维度实时可观测输出（`index.ts`）

入口文件把 `AccessLogStore`、`CircuitBreakerRegistry` 的 `onStateChange` 与 `onFallback` 三个事件钩子统一串接到控制台输出，同时暴露 `/health`、`/v1/models`、`/gateway/upstreams`、`/gateway/routes`、`/gateway/metrics`、`/gateway/logs` 六个观测接口：

<<< @/../gateway/02-routing-resilience/index.ts#gateway02-cli

### 必须守住的 4 条关键工程不变量

回顾上述源码，多上游容灾代理之所以能在生产流量下稳定工作，靠的是以下 4 条严格不变量：

1. **首字节前安全容错边界（绝不中途拼接 SSE）**：一旦上游返回 `200 OK` 并向客户端执行 `flushHeaders()` 写出首字节，代理就退出 `dispatchWithResilience` 容错循环、进入直通透传。哪怕流式输出到一半上游断开，也只能记录失败并结束响应，绝对不能去调另一个模型把上下文风格截然不同的后半段 Token 强行拼接给客户端。
2. **可重试错误与客户端错误的严格边界 + 断连隔离**：只有网络异常、超时以及 `408 / 429 / 500 / 502 / 503 / 504` 会触发退避重试、故障计数和 Fallback；而 `400 / 401 / 403 / 404 / 422` 属于客户端参数或凭证错误，换到备源往往同样无解，因此直接透传不重试、不计入上游熔断故障。同理，用户主动 `Ctrl+C` 断连（`client_aborted`）会立刻终止退避睡眠并向上游取消请求，绝不把客户端取消误判成上游故障。
3. **`half_open` 单探测锁与 `releaseProbe()` 防死锁**：冷却期满后，`halfOpenInFlight` 确保并发到达的 N 个请求里**只有 1 个**去探测恢复中的上游，其余请求立刻 Fallback 到备源，避免“惊群效应”。更关键的是：如果这唯一一个探测请求在等待上游响应时被客户端主动取消，必须调用 `breakers.releaseProbe()` 释放探测锁（不记故障也不重开熔断），否则该上游将永久卡死在 `half_open` 无法再被探测。
4. **SWRR 平滑分流与对称自环防护**：同组多节点用 SWRR 消除高权重突发热点；配置加载阶段用 `isSelfLoopUrl` 在 `localhost / 127.0.0.1 / ::1 / 0.0.0.0 / ::` 之间做对称判定，彻底杜绝把网关自身错配为上游导致的死循环。

## 动手运行与实验

### 步骤 1：运行 35 项自动化单元与集成测试

本章配套了覆盖配置解析、熔断状态机、SWRR 路由算法、退避重试、主备 Fallback、熔断自愈与防流式拼接的完整确定性测试集：

```bash
npm run test:gateway02
```

### 步骤 2：启动本地模型引擎与多上游容灾代理

**方式 A：零配置混合容灾（推荐，直接复用 `.env` 里的本地模型与云端 API 配置）**

```bash
# 终端 1：启动第 0 章的本机 Qwen 推理服务（默认监听 127.0.0.1:8080）
npm run gateway:00

# 终端 2：启动多上游容灾代理（调小阈值与冷却期，方便现场观察熔断与自愈）
npm run gateway:02 -- --cb-threshold 2 --cb-cooldown-ms 6000 --max-retries 1 --retry-base-ms 200
```

**方式 B：使用 JSON 路由文件编排多本地权重节点 + 云端备源**

参考仓库中的 `gateway/02-routing-resilience/routes.example.json`，支持配置多台本地引擎按权重分流（如 `3:1`）并设置云端 P2 兜底：

```bash
npm run gateway:02 -- --config gateway/02-routing-resilience/routes.example.json
```

### 步骤 3：把第 1 篇 Harness 接入 `agent-auto` 体验零停机故障切换

另开终端 3，把 `harness:01` 指向网关的逻辑别名 `agent-auto`（无需关心底层物理模型路径）：

```bash
LLM_BASE_URL=http://127.0.0.1:3100/v1 \
LLM_API_KEY=local-dummy \
LLM_MODEL=agent-auto \
npm run harness:01
```

按以下 4 步动手做一次完整的故障演练：

1. **正常对话**：在 `harness:01` 中提问，观察终端 2 日志命中 `route=agent-auto -> local-qwen (attempts=1)`。
2. **制造本地宕机**：切到终端 1 按 `Ctrl+C` 停掉 `gateway:00`，立刻在 `harness:01` 继续连续提问两次——你会看到对话完全没有报错中断，网关先输出 `[Fallback] ... local-qwen -> cloud-primary`，并在第 2 次失败后打印 `[CircuitBreaker] local-qwen: closed -> open`。
3. **验证熔断加速与状态端点**：再提问一次，确认请求直接以 `attempts=1` 跳过本地直发云端，同时查询实时健康与指标：
   ```bash
   curl -s http://127.0.0.1:3100/gateway/upstreams
   curl -s http://127.0.0.1:3100/gateway/metrics
   ```
4. **验证半开探测自愈**：回到终端 1 重新运行 `npm run gateway:00`，等待超过 6 秒冷却期后再发一次提问，观察网关打印 `open -> half_open` → `half_open -> closed`，流量自动切回 `local-qwen`。

## 本节暴露的新问题

到这里，我们的推理网关已经具备高可用路由、主备降级与熔断自愈能力——但当你把这层网关真正开放给多个 Agent 实例、子 Agent 并发任务或团队成员共用时，会立刻面临 3 个严峻的**治理与成本失控风险**：

1. **零鉴权裸奔，无法区分调用方身份**：当前任何能访问 `3100` 端口的进程都可以直接消耗网关背后托管的真实云端 API Key，既无法按团队/应用隔离凭证，也无法随时吊销某个泄露客户端的权限。
2. **缺少 RPM / TPM 限流保护**：一旦某个 Agent 陷入工具报错死循环，或者像第 1 篇第 6 章那样并发派发多个子 Agent，瞬时突发请求会把本地 GPU 队列打爆，甚至触发云端供应商的账号级限流并连累其他正常业务。
3. **缺少多租户成本账本与预算硬熔断**：本地 Fallback 到云端虽然保住了可用性，但云端按 Token 计费。如果没有针对每个虚拟 Key 的实时 Token/美元账本和预算硬上限（Hard Cap），一次夜间无人值守的故障降级就可能烧穿整月预算。

下一章 `gateway/03-auth-ratelimit-budget`，我们将为网关补齐**虚拟 API Key 鉴权、令牌桶 RPM/TPM 限流、多租户成本账本与预算卡控**。
