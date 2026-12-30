# 01. 本地推理引擎与最小透明代理

> 对应源码：`gateway/01-minimal-proxy/types.ts`、`sse-tap.ts`、`logger.ts`、`proxy.ts`、`index.ts`

## 在这章你会看到什么

第 2 篇我们从服务端视角重新审视整条请求链路：先在本地拉起一个 OpenAI 兼容推理引擎（如 Apple Silicon 上的 `mlx_lm.server` 运行本地 Qwen MoE，或 Ollama / vLLM），再在客户端与推理引擎之间架起一层**零依赖、零缓冲的最小透明代理（Minimal Transparent Proxy）**。

第 1 篇的任意 Harness 客户端无需改动一行代码，只需把 `LLM_BASE_URL` 指向代理地址，就能无感获得**旁路 TTFT / TPOT / 吞吐观测、Prefix Cache 命中统计、客户端断连级联取消上游 GPU 推理**，以及结构化 JSONL 访问日志。

以下是 Apple Silicon 上实测 `mlx_lm.server`（本地 Qwen MoE 模型）+ `gateway:01` + `harness:01` 的真实运行实录：

```agent-console
# 启动最小透明代理，上游指向本地 mlx_lm.server
$ npm run gateway:01 -- --port 3100 --upstream http://127.0.0.1:8080/v1
Gateway 01 最小透明代理已启动：http://127.0.0.1:3100
  Upstream: http://127.0.0.1:8080/v1
  日志目录: .gateway-logs
  观测端点: GET /health | GET /v1/models | GET /gateway/metrics | GET /gateway/logs

# 1) 首次冷启动流式请求（全量 Prefill，TTFT=2636.64ms）
[Gateway] gwreq-my8op7qm-fe8674 200 ok (stream) | model=/models/Qwen3.5-35B-A3B-MLX | TTFT=2636.64ms | total=4702.96ms | 58.07 tok/s | in=52 out=120

# 2) 复用相同 System Prompt 前缀的二次请求（命中 Prefix KV Cache，TTFT 骤降 8.4x 至 312.17ms！）
[Gateway] gwreq-my8opbdb-1aa7f7 200 ok (stream) | model=/models/Qwen3.5-35B-A3B-MLX | TTFT=312.17ms | total=2301.75ms | 60.31 tok/s | in=49 out=120 cached=27

# 3) 客户端流式输出中途主动断连（代理触发 AbortController 级联取消，立即释放上游 GPU）
[Gateway] gwreq-my8opd5b-869dda 200 client_aborted (stream) | model=/models/Qwen3.5-35B-A3B-MLX | TTFT=244.34ms | total=263.36ms | - tok/s | in=- out=-

# 4) 第 1 篇 harness:01 零代码改动切流（LLM_BASE_URL=http://127.0.0.1:3100/v1）
[Gateway] gwreq-my8opwwu-fc62cf 200 ok (stream) | model=/models/Qwen3.5-35B-A3B-MLX | TTFT=564.41ms | total=9259.28ms | 58.89 tok/s | in=30 out=512

# 5) 查看网关实时聚合指标（TTFT P50/P95、平均吞吐与累计缓存命中）
$ curl -s http://127.0.0.1:3100/gateway/metrics
{
  "totalRequests": 4,
  "okRequests": 3,
  "errorRequests": 0,
  "abortedRequests": 1,
  "streamRequests": 4,
  "ttftP50Ms": 312.17,
  "ttftP95Ms": 2636.64,
  "avgTokensPerSec": 59.09,
  "totalPromptTokens": 131,
  "totalCompletionTokens": 752,
  "totalCachedTokens": 27
}
```

本章源码目录结构如下：

```text
gateway/01-minimal-proxy/
├── types.ts         # 网关配置、AccessLog 与指标汇总类型定义
├── sse-tap.ts       # 零缓冲 SSE 旁路解析器 + TTFT/TPOT/tok/s 指标计算
├── logger.ts        # AccessLogStore（内存环形缓冲 + P50/P95 + .gateway-logs/access.jsonl）
├── proxy.ts         # 原生 HTTP 透明代理、背压流式转发与双源级联取消
├── index.ts         # CLI 参数解析、环境变量加载与优雅退出入口
├── sse-tap.test.ts  # SseTapParser 跨 chunk 拆分 / UTF-8 多字节 / 指标单元测试
└── proxy.test.ts    # 透明代理集成测试（流式/非流式/断连级联取消/超时/错包透传）
```

## 为什么要自己搭本地推理与透明代理？

先说一个务实的结论：**客户端 Harness 直连上游云端 API 本身并不存在什么天然“瓶颈”。** 对绝大多数个人工具和常规业务而言，直接连成熟的云端大模型 API 已经足够快、足够稳，没必要为了“看起来像架构”强行多架一层服务。

我们之所以在第 2 篇选择**本地部署开源模型 + 自己手写推理网关**，首要动机是**打开黑盒、深入理解完整 Agent 的端到端工作原理**：
- 直连云端 API 时，请求发出去之后，Chat Template 渲染、Prefill / Decode 阶段划分、KV Cache 复用、流式分片与并发调度全都在黑盒里完成，客户端只能看到最终返回的文本，很难建立对底层推理链路的真实体感。
- 当我们把模型部署到本地、并在前面加上一层自己可控的透明代理后，每一次请求的 **TTFT、TPOT、`tok/s`、Prefix Cache 命中数、以及断连取消行为**全部变得透明、可观测、可做对照实验。

如果从工程落地角度看，私有化本地部署确实也有其独特的优势，但同样存在非常现实的双重约束：

- **私有化部署的真实优势**：数据完全不出本机或内网，**隐私与合规得到根本保障**；省去公网链路与云端排队抖动，**局域网/本机延迟更可控**；并且支持**完全断网离线使用**。
- **私有化部署的现实约束**：如果想在本地私有化部署的同时还保证**输出质量与推理性能**，会直接受限于两道硬天花板——**一方面受限于开源模型自身的能力上限**（在复杂推理、长链路工具调用稳定性上与顶级闭源模型仍有差距），**另一方面受限于本地拥有的算力与显存条件**（显存容量与内存带宽直接决定了能跑的参数规模、量化精度与并发吞吐）。

而一旦你在客户端与本地推理引擎之间立起这层透明代理，必须立刻解决好 3 个基础工程问题，才能既不拖慢体验、又不浪费本就宝贵的本地算力：

1. **绕开朴素代理的缓冲陷阱（Buffering Trap）**：如果为了统计 Token 指标而 `await upstreamRes.text()` 收齐整包再转发，流式打字机体验会被瞬间摧毁——客户端感知的 TTFT 会直接退化成全量耗时 `totalMs`。必须做到「主链路零缓冲直通，指标采集走旁路」。
2. **避免客户端断连造成僵尸 GPU 推理（Zombie Generation）**：本地算力资源紧俏，当用户在终端按 `Ctrl+C` 或关闭网页时，如果代理层没有把客户端断连实时级联成上游的 `AbortSignal`，本地推理引擎仍会占满显存带宽把无人接收的几百个 Token 全部算完。
3. **沉淀统一观测与后续治理入口**：有了这层透明代理底座后，无论是全局观测 TTFT P50/P95，还是下一章把**本地开源模型与云端旗舰模型做混合路由/主备 Fallback**（用云端兜底复杂任务或算力高峰），都无需改动第 1 篇客户端一行业务代码。

### 实测中的两个关键底层观察

从上面那组真实实录里，可以直接看到两个在推理网关设计中极容易踩坑的细节：

- **为什么第 2 次请求的 TTFT 暴降 8.4 倍（`2636.64ms → 312.17ms`）？**
  两次请求共用了相同的 System Prompt 前缀，`mlx_lm.server`（开启 `--prompt-cache-size 4`）命中了 **Prefix KV Cache**（日志中记录到 `cached=27`），直接复用显存中已算好的前缀 KV 状态，省去了重复 Prefill 计算。这也是第 1 篇第 3 章强调“静态 System Prompt 前缀不要塞动态时间戳”在底层推理引擎侧的真实收益。
- **为什么 `SseTapParser` 不能只盯着 `delta.content`？**
  像 Qwen3.5、DeepSeek-R1 这类推理思考模型（Thinking Models），流式输出的首批 Token 往往先落在 `delta.reasoning_content`（或 `delta.reasoning`）里，等思考结束才开始输出正文 `delta.content`。如果旁路解析器只检测 `delta.content`，TTFT 会被错误拉长成「完整思考耗时」，完全无法反映真实的 Prefill 首字延迟。

## 核心架构与数据流

### 1. 透明代理整体数据流

核心设计原则是 **“主链路零缓冲直通，观测走旁路（Side-Channel Tap）”**：每个上游到达的字节块立刻按原样写给客户端，同时把只读副本喂给 `SseTapParser` 提取首字时间戳、`usage` 与 `tool_calls`，请求结束后统一汇总写入 `AccessLogStore`：

```mermaid
flowchart LR
  C["客户端 Harness (harness/01~07)"] -- "OpenAI 兼容请求 (POST /v1/chat/completions)" --> P["最小透明代理 (proxy.ts)"]
  P -- "零缓冲原样转发 chunk" --> U["推理引擎 (mlx_lm.server / Ollama / vLLM)"]
  U -- "SSE ReadableStream 原始字节流" --> P
  P -- "res.write() 立即刷出给客户端" --> C
  P -. "旁路只读副本 tap.feed(chunk)" .-> T["SseTapParser (TTFT / Usage / ToolCalls)"]
  T -. "请求结束写入指标" .-> L["AccessLogStore (.gateway-logs/access.jsonl)"]
  L -. "GET /gateway/metrics & /gateway/logs" .-> O["运维观测端 (curl / 监控面板)"]
```

### 2. 零缓冲 SSE 转发与客户端断连级联取消时序

当客户端中途断连时，网关通过监听响应流 `res.on('close')` 立即触发 `AbortController.abort()`，向上游发送 TCP 断开/取消信号，同时在 `AccessLogStore` 中准确标记为 `client_aborted`：

```mermaid
sequenceDiagram
  participant C as 客户端 Harness
  participant G as Gateway Proxy (proxy.ts)
  participant Tap as SseTapParser (旁路)
  participant U as 本地推理引擎 (mlx_lm.server)

  C->>G: POST /v1/chat/completions (stream=true)
  Note over G: 自动补齐 stream_options.include_usage=true
  G->>U: fetch(upstream, signal=cascade.signal)
  U-->>G: 200 text/event-stream (chunk 1)
  G-->>C: flushHeaders() + res.write(chunk 1)
  G->>Tap: tap.feed(chunk 1) -> 记录首个 token TTFT
  U-->>G: chunk 2
  G-->>C: res.write(chunk 2)
  G->>Tap: tap.feed(chunk 2)
  Note over C: 用户按 Ctrl+C 主动断开连接
  C--xG: TCP FIN (触发 res.close 且 !res.writableEnded)
  G->>U: cascade.abort() + reader.cancel()
  Note over U: 推理引擎感知断连，立刻中止 GPU 解码
  G->>Tap: tap.flush() -> 记录 outcome=client_aborted
```

## 核心实现

### 1. 网关配置与观测数据结构

`types.ts` 定义了统一的配置模型、5 种标准请求终态（`ok`、`upstream_error`、`client_aborted`、`timeout`、`bad_request`），以及单条请求日志与聚合指标汇总结构：

<<< @/../gateway/01-minimal-proxy/types.ts#gateway-types

### 2. 零缓冲 SSE 旁路解析器（`SseTapParser`）

真实网络传输中，TCP/HTTP 分包永远不会恰好对齐 SSE 的换行边界，甚至可能把一个 3 字节的中文 UTF-8 字符从中间劈开在两个相邻的 `Uint8Array` 里。`SseTapParser` 通过 4 处细节保证旁路解析既精确又绝对安全：

- **跨 chunk UTF-8 安全解码**：持有有状态的 `new TextDecoder('utf-8')` 并传入 `{ stream: true }`，自动暂存跨包截断的多字节尾巴，绝不出现乱码替换符 `U+FFFD`。
- **行缓冲重组**：用 `lineBuffer` 按 `\n` 切片并兼容 `\r\n`，跳过注释行（`:`）与空行。
- **全形态首字判定**：同时监听 `delta.content`、`delta.reasoning_content`、`delta.reasoning` 与 `delta.tool_calls` 增量，保证思考模型和纯 Tool Calling 首字都能准确落点 TTFT。
- **故障绝对隔离**：解析 JSON 失败时静默忽略，绝不向主数据流抛异常。

<<< @/../gateway/01-minimal-proxy/sse-tap.ts#sse-tap-parser

### 3. 访问日志与实时指标聚合（`AccessLogStore`）

`AccessLogStore` 同时承担三份职责：定长内存环形缓冲（服务 `/gateway/logs` 倒序查询）、1000 样本滚动窗口（实时计算 TTFT P50/P95 与平均吞吐 `avgTokensPerSec`），以及追加写入 `<logDir>/access.jsonl` 持久化落盘：

<<< @/../gateway/01-minimal-proxy/logger.ts#access-log-store

### 4. 零缓冲透传、背压处理与级联取消（`proxy.ts`）

透明代理真正考验 Node.js HTTP 工程功底的地方都在这不到 90 行的核心函数里：

- **自动补齐 `stream_options: { include_usage: true }`（在 `handleChatCompletions` 中完成）**：OpenAI 协议的流式响应默认不在末尾附带 Token 用量；代理在客户端未显式指定 `stream_options` 时自动注入该字段，让旁路解析器稳定拿到 `prompt_tokens`、`completion_tokens` 与 `cached_tokens`。
- **`res.on('close')` 而不是 `req.on('close')`**：在 Node.js HTTP 服务端，对于 `POST` 请求，一旦请求体读取完成，`req` 就会立刻触发 `close` 事件——此时 SSE 响应甚至还没开始！因此客户端中途断连**必须**监听 `res.on('close')` 并校验 `!res.writableEnded`。
- **先刷出、再旁路 + 下游背压保护**：响应头显式设置 `cache-control: no-cache, no-transform` 并立即 `res.flushHeaders()` 禁止中间层缓冲；循环中先通过 `writeChunkWithBackpressure(res, value)`（遇到内核发送缓冲区满时等待 `drain`）把原始字节发给客户端，再把副本喂给 `tap.feed(value)`。一旦写入侧断开，立刻触发 `onClientDisconnect()` 级联取消上游。

<<< @/../gateway/01-minimal-proxy/proxy.ts#sse-passthrough-core

### 5. CLI 启动入口与实时日志输出（`index.ts`）

入口文件支持环境变量与命令行参数双向覆盖（`--port`、`--upstream`、`--model`、`--force-model`、`--log-dir`、`--timeout`），注册 `onLog` 回调实时打印单行可观测摘要，并在收到 `SIGINT`/`SIGTERM` 时执行优雅停机：

<<< @/../gateway/01-minimal-proxy/index.ts#gateway-cli-entry

## 动手运行与实验

### 步骤 1：准备本地 OpenAI 兼容推理引擎

如果尚未在本地下载并部署 Qwen 模型，请先阅读前置章节 [00. 下载与本地部署 Qwen 模型](/gateway/00-local-model-deploy/)。已准备就绪后，任选一种本地（或远端）OpenAI 兼容推理后端启动（以 Apple Silicon 上使用 `mlx-lm` 运行本地 Qwen 模型为例）：

```bash
# 方式 A：Apple Silicon 本地 mlx_lm.server（开启 Prefix KV Cache）
python3 -m mlx_lm server \
  --model /path/to/qwen-mlx \
  --host 127.0.0.1 \
  --port 8080 \
  --prompt-cache-size 4

# 方式 B：Ollama（默认兼容端口 11434）
# 上游地址填 http://127.0.0.1:11434/v1

# 方式 C：vLLM（默认兼容端口 8000）
# 上游地址填 http://127.0.0.1:8000/v1
```

### 步骤 2：运行自动化测试并启动最小透明代理

```bash
# 1) 运行 SseTapParser 单元测试 + 透明代理端到端集成测试
npm run test:gateway01

# 2) 启动最小透明代理（默认监听 127.0.0.1:3100，转发到 127.0.0.1:8080/v1）
npm run gateway:01 -- --port 3100 --upstream http://127.0.0.1:8080/v1
```

### 步骤 3：把第 1 篇 Harness 零代码切流到网关并观察指标

另开一个终端，无需修改第 1 篇任何源码，直接通过环境变量将 `harness:01` 指向本地网关：

```bash
# 1) 零代码改动把 harness:01 接入自建推理网关
LLM_BASE_URL=http://127.0.0.1:3100/v1 \
LLM_API_KEY=local-dummy \
LLM_MODEL=/models/Qwen3.5-35B-A3B-MLX \
npm run harness:01

# 2) 查询网关聚合指标（TTFT P50/P95、吞吐、Token 与缓存命中）
curl -s http://127.0.0.1:3100/gateway/metrics

# 3) 查看最近 5 条结构化请求日志
curl -s "http://127.0.0.1:3100/gateway/logs?limit=5"
```

推荐动手验证的 3 个小实验：
1. **Prefix Cache 对比**：连续发送两条共享相同较长 System Prompt 的流式请求，观察网关终端第二条日志的 `TTFT` 下降幅度以及 `cached=` 命中数。
2. **级联取消验证**：用 `curl` 发起一个让模型写 500 字长文的流式请求，吐出前几行后立刻按 `Ctrl+C`，观察网关打印 `client_aborted` 且本地推理引擎 GPU 占用瞬间回落。
3. **非流式与错误处理**：分别发送 `"stream": false` 与畸形 JSON 请求体，确认 `/gateway/logs` 完整区分了 `sync` 模式与 `bad_request`。

## 本节暴露的新问题

最小透明代理已经让我们看清了每一条推理请求的真实延迟、吞吐和生命周期，但它依然只是一个“单通道透明管子”，很快会暴露 3 个生产可用性瓶颈：

1. **单上游单点故障（SPOF）**：只要本地 `mlx_lm.server` 进程崩溃、显存 OOM 或上游临时返回 503/429，所有请求就会直接报错失败，没有任何自动重试或主备降级（例如本地 GPU 忙时自动 Fallback 到云端 API）。
2. **客户端强耦合底层物理模型名**：现在客户端必须硬编码 `/models/Qwen3.5-35B-A3B-MLX` 这类具体部署路径；一旦底层升级模型或切换供应商，所有客户端配置都得跟着改，缺少 `agent-smart` / `agent-fast` 这样的逻辑模型别名路由层。
3. **缺少故障隔离与熔断保护**：当某个上游持续超时或大面积 5xx 时，如果继续把新流量不断打上去，只会把所有调用方一起拖死，需要指数退避重试与熔断器状态机。

下一章 `gateway/02-routing-resilience`，我们将引入**多上游路由表、逻辑模型别名映射、主备 Fallback、指数退避重试与熔断器（Circuit Breaker）**，把单点代理升级为高可用推理入口。
