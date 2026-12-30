# 05. 底层推理引擎实验室：KV Cache、调度物理与实测归因

> 对应源码：`gateway/05-inference-engine-lab/`

## 在这章你会看到什么

前 4 章我们围绕 OpenAI 兼容协议搭建了完整的服务端推理网关（`src/gateway/`），但网关看到的始终是 `TTFT`、`TPOT`、`cached_tokens` 等“外在指标”。本章作为第 2 篇与全书的收官之战，我们不再写代理层代码，而是打造一座**双模式推理引擎物理实验室（`gateway/05-inference-engine-lab`）**：

- **离线物理仿真器（`--mode sim`）**：无需 GPU 或 API 密钥，零依赖复现 **PagedAttention + Copy-on-Write**、**Continuous Batching** 与 **Prefill/Decode 分离（PD Disaggregation）** 三大底层机制的显存块图、槽位甘特图与长尾 ITL 分布；
- **在线实测压测套件（`--mode bench`）**：直连本地 `mlx_lm.server`（或 Ollama、vLLM 及第 4 章自建网关），通过 4 个对照实验量化 **Prefill Roofline 饱和、Prefix Cache 字节级对齐、并发扩展与 PD 干扰尖峰、Thinking 思考预算占比**。

以下是在 Apple Silicon 48GB 统一内存本机通过 `mlx_lm.server` 运行 `/models/Qwen4-35B-A3B-4bit` 实测得到的完整压测输出，以及离线物理仿真器的真实终端输出：

```agent-console
# 实验 A：在线实测本机 Qwen4-35B-A3B-4bit 推理引擎（4 套基准对照实验）
$ npm run gateway:05 -- --mode bench
Gateway 05 推理引擎实测压测报告（Live Benchmark）
[Engine] BaseURL=http://127.0.0.1:8080/v1 | Model=/models/Qwen4-35B-A3B-4bit | Suites=prefill,prefix,concurrency,thinking | Timestamp=2026-12-30T09:18:00.000Z

[Bench] Suite 1: Prefill Scaling（输入长度扩展 -> TTFT vs Decode 速率）
  Target     |  Status | PromptTok |  Cached |      TTFT |      Prefill |       Decode |     TPOT
  --------------------------------------------------------------------------------------------
  ~256tok    |      OK |       267 |       0 |   719.1ms |    371.3 t/s |     60.5 t/s |   16.5ms
  ~1024tok   |      OK |       852 |       0 |  1269.1ms |    671.3 t/s |     60.2 t/s |   16.6ms
  ~2048tok   |      OK |      1629 |       0 |  2294.9ms |    709.8 t/s |     59.1 t/s |   16.9ms
  ~4096tok   |      OK |      3179 |       0 |  4684.9ms |    678.6 t/s |     54.6 t/s |   18.3ms
[Bench] 结论: TTFT 增长倍率=6.51x | Decode 速率比=0.90x

[Bench] Suite 2: Prefix Cache（Cold Miss vs Warm Hit vs Prefix Bust）
  Case          |  Status | PromptTok | CachedTok | HitRatio |      TTFT |       Decode
  ------------------------------------------------------------------------------------
  cold_miss     |      OK |      1477 |         0 |     0.0% |  2116.2ms |     59.3 t/s
  warm_hit      |      OK |      1478 |      1457 |    98.6% |   123.2ms |     61.0 t/s
  prefix_bust   |      OK |      1502 |         0 |     0.0% |  2077.6ms |     59.2 t/s
  LCP (warm_hit vs cold_miss)   : ratio=99.2% | lcpChars=6886 | firstDiff@6886
    diffA: "Briefly summarize rule #1 of the Agent Harness i"
    diffB: "Briefly summarize rule #2 of the Inference Gatew"
  LCP (prefix_bust vs cold_miss): ratio=0.3% | lcpChars=20 | firstDiff@20
    diffA: "<|im_start|>system\n[run-nonce:6a855ee1]\nYou "
    diffB: "<|im_start|>system\n[current_time=2026-12-30T"
[Bench] 结论: Warm Hit 相对 Cold Miss 加速=17.18x | Prefix Bust 相对 Warm Hit 劣化=16.86x

[Bench] Suite 3: Concurrency Scaling & Prefill-Decode Interference
  Level    |    OK |    WallMs |   AvgTTFT |   MaxTTFT | AvgDec(t/s) | AggDec(t/s) |    MaxITL
  ----------------------------------------------------------------------------------------
  C=1      |   1/1 |  1560.9ms |   759.2ms |   759.2ms |        58.6 |        30.8 |    18.3ms
  C=2      |   2/2 |  2483.2ms |  1495.9ms |  1496.1ms |        47.6 |        38.7 |    25.2ms
  C=4      |   4/4 |  3916.3ms |  2498.1ms |  2498.2ms |        33.1 |        49.0 |    30.9ms

  Interference (injectDelay=150ms):
    baselineShort   : status=OK | TTFT=508.8ms | ITL P50=16.8ms | MaxITL=18.0ms
    interferedShort : status=OK | TTFT=499.4ms | ITL P50=17.3ms | MaxITL=2675.8ms
    longPrefill     : status=OK | prompt=2393 | TTFT=3838.4ms
[Bench] 结论: 长 Prefill 注入导致短流 Max ITL 放大倍率=148.40x

[Bench] Suite 4: Thinking / Output Budget（短输出 vs 长推理延迟结构）
  Mode       |   Status | MaxTok | OutTok | Reason/Content |      TTFT |  DecodeMs |   TotalMs | Prefill% |  Decode%
  ------------------------------------------------------------------------------------------------------------------
  concise    |       OK |     64 |     64 |          328/0 |   268.0ms |  1054.4ms |  1322.4ms |    20.3% |    79.7%
  deep       |       OK |    384 |    384 |         1362/0 |   342.6ms |  6770.3ms |  7112.9ms |     4.8% |    95.2%
[Bench] 结论: Deep 相对 Concise 总耗时倍率=5.38x（长输出阶段几乎全部由 Decode 显存带宽主导）
```

再看离线物理仿真器的终端实录——不需要任何模型权重，直接把显存分页、连续批处理和 PD 分离的内部演化画在控制台上：

```agent-console
# 实验 B：离线物理仿真器（零硬件依赖，复现 KV Paging+CoW / Continuous Batching / PD 分离）
$ npm run gateway:05 -- --mode sim
Gateway 05 推理引擎与 Serving 物理实验室（Offline Simulation）
[Sim] Timestamp: 2026-12-30T09:39:09.584Z | 3 Core Mechanics: KV Paging+CoW / Continuous Batching / PD Disaggregation

[KV] 1. PagedAttention + CoW vs Contiguous KV Allocation (totalBlocks=96, blockSize=16 tok/block, capacity=1536 tok)
  图例: [S]=共享前缀块  [1..4]=请求私有块  [X]=预留浪费块  [.]=空闲块
  --- Contiguous Pre-Allocation (按 maxModelLen 连续预占) ---
  B00-15 | [1][1][1][1][1][1][1][1][1][1][1][1][1][1][1][1]
  B16-31 | [1][1][1][1][1][1][X][X][X][X][X][X][X][X][X][X]
  B32-47 | [2][2][2][2][2][2][2][2][2][2][2][2][2][2][2][2]
  B48-63 | [2][2][2][2][2][2][2][2][2][X][X][X][X][X][X][X]
  B64-79 | [3][3][3][3][3][3][3][3][3][3][3][3][3][3][3][3]
  B80-95 | [3][3][3][3][X][X][X][X][X][X][X][X][X][X][X][X]
  --- PagedAttention + Copy-on-Write (按需分页 + 前缀共享) ---
  B00-15 | [S][S][S][S][S][S][S][S][S][S][S][S][S][S][S][S]
  B16-31 | [1][1][1][1][1][1][2][2][2][2][2][2][2][2][2][3]
  B32-47 | [3][3][3][4][4][4][4][4][4][4][4][.][.][.][.][.]
  B48-63 | [.][.][.][.][.][.][.][.][.][.][.][.][.][.][.][.]
  B64-79 | [.][.][.][.][.][.][.][.][.][.][.][.][.][.][.][.]
  B80-95 | [.][.][.][.][.][.][.][.][.][.][.][.][.][.][.][.]

  策略                 | 准入/总数 | OOM拒接 |  物理块(逻辑) | 共享省块 |  浪费率 |  利用率
  --------------------------------------------------------------------------------------
  Contiguous           |       3/4 |       1 |        96(96) |        0 |   31.5% |   68.5%
  PagedAttention+CoW   |       4/4 |       0 |        43(91) |       48 |    3.5% |   96.5%
[KV] 结论: 物理显存块节省 55.2% | 共享节省 48 块 | CoW 分裂 0 次 | OOM 从 1 降至 0

[Scheduler] 2. Static Batching vs Continuous Batching (maxBatchSize=4, requests=6)
  图例: P=Prefill  D=Decode  .=Idle/Bubble
  --- Static Batching (steps=104, sampled to 72 cols) ---
  Slot 0 | PDDDDDDDD.................................................PDDDDDDDDDDDDD
  Slot 1 | PDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDPDDDDDDDDDDD..
  Slot 2 | PDDDDDDDDDDD............................................................
  Slot 3 | PDDDDDDDDDDDDDDDDDDDDDD.................................................
  --- Continuous Batching (steps=86, sampled to 72 cols) ---
  Slot 0 | PDDDDDDDDDPDDDDDDDDDDDDDDDDD............................................
  Slot 1 | PDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD
  Slot 2 | PDDDDDDDDDDDDDDPDDDDDDDDDDDD............................................
  Slot 3 | PDDDDDDDDDDDDDDDDDDDDDDDDDDDD...........................................

  批处理策略         |   Makespan |  吞吐(tok/s) |   平均排队 |   平均TTFT | 有效槽位率
  ------------------------------------------------------------------------------------
  Static Batch       |   2443.1ms |         73.7 |    606.5ms |    811.5ms |      43.3%
  Continuous Batch   |   1864.1ms |         96.6 |    125.0ms |    313.0ms |      52.3%
[Scheduler] 结论: Continuous Batching 吞吐提升 +31.1% | Makespan 缩短 23.7% | 空泡槽位步数 236 -> 164

[Scheduler] 3. Colocated vs PD Disaggregation (Prefill-Decode 干扰与长尾 ITL 隔离)
  ITL P50 (Colocated)      | #........................... |    21.0ms
  ITL P50 (Disagg)         | #........................... |    19.5ms
  ITL P99 (Colocated)      | ############################ |   409.6ms
  ITL P99 (Disagg)         | #........................... |    21.0ms
  Max ITL (Colocated)      | ############################ |   409.6ms
  Max ITL (Disagg)         | #........................... |    21.0ms

  Colocated     : makespan=1734.9ms | avgTTFT=376.1ms | kvTransfer=0.0ms
  Disaggregated : makespan=1336.1ms | avgTTFT=358.8ms | kvTransfer=159.1ms
[Sim] 结论: PD 分离将 Decode Max ITL 尖峰降低 94.9%（代价：额外 KV 跨节点传输开销 159.1ms）
```

从这 4 组本机 Qwen4 实测数字里，可以直接提炼出 4 个极具冲击力的底层真相：

1. **Roofline 两相撕裂（Suite 1）**：输入从 `267` Token 扩到 `3179` Token，首字延迟 `TTFT` 暴涨 **`6.51x`**（`719.1ms → 4684.9ms`），Prefill 吞吐在 ~`700 tok/s` 撞上算力天花板（Compute-bound）；而同一台机器上的 Decode 生成速度几乎纹丝不动（`60.5 → 54.6 tok/s`，比值 **`0.90x`**），只受统一内存带宽读取权重与 KV Cache 制约。
2. **头部多一行动态时间戳，毁掉 17 倍加速（Suite 2）**：携带 `~1500` Token System Prompt + 2 个 Tools 时，命中 Prefix Cache（`1457/1478 = 98.6%`）将 TTFT 从 `2116.2ms` 压至 **`123.2ms`（17.18x 加速）**；但在 System Prompt 最开头插入一句 `[current_time=2026-12-30T17:00:00Z]` 后，ChatML 渲染序列在第 20 个字符即发生分叉（`firstDiff@20`），公共前缀（LCP）从 `99.2%` 瞬间归零到 **`0.3%`**，缓存命中率跌至 `0.0%`，TTFT 立即劣化 **`16.86x`** 回到 `2077.6ms`！
3. **一次长 Prefill 让旁路流式吐字“卡死” 2.68 秒（Suite 3）**：单条短流在无干扰时 `MaxITL = 18.0ms`（丝滑 58 tok/s）；但在其吐字 150ms 后向同一台引擎注入一条 `2393` Token 的长上下文 Prefill（`TTFT = 3838.4ms`），短流的单字间隔尖峰 `MaxITL` 暴涨到 **`2675.8ms`（148.40x 卡顿尖峰）**——这就是共置（Colocated）引擎上最典型的 Prefill-Decode 抢占干扰。
4. **Thinking 模型的隐形陷阱（Suite 4）**：`concise (max_tokens=64)` 到 `deep (max_tokens=384)` 总耗时放大 **`5.38x`**，其中 `95.2%` 的时间全花在串行 Decode 上；更关键的是实测暴露出的 **`Reason/Content = 328/0` 与 `1362/0`**——像 Qwen4 这类自带深度思考链的模型，如果业务侧直接把 `max_tokens` 设得过小而不单独管理思考预算，模型会把 **100% 的 `max_tokens` 全部耗在 `reasoning_content` 里，最终向用户返回 0 个字符的 `content`！** 这在生产 Agent 里会直接表现为“空白回复”或“Tool Call JSON 被腰斩”。

本章实验代码的文件结构如下：

```text
gateway/05-inference-engine-lab/
├── types.ts             # 全套探针指标、Prefix LCP、KV 块池、批处理与 PD 分离类型定义
├── metrics.ts           # SSE 逐字计时探针（TTFT/TPOT/ITL 分位数/reasoning 统计）与 ChatML 前缀 LCP 分析
├── kv-cache-sim.ts      # Contiguous 连续预占 vs PagedAttention + Copy-on-Write 物理显存块仿真器
├── scheduler-sim.ts     # Static vs Continuous Batching 槽位甘特图 + Colocated vs PD Disaggregation 仿真器
├── bench-suites.ts      # 4 套实时压测套件（Prefill / Prefix Cache / Concurrency+Interference / Thinking）
├── renderer.ts          # 终端 ASCII 可视化块图/甘特图/柱状图与 Markdown 报告渲染器
├── index.ts             # 双模式 CLI 入口（--mode sim|bench|all, --suite, --save, --json）
└── lab.test.ts          # 29 项离线单元测试 + 本地 Mock SSE 引擎集成测试
```

## 上一章的瓶颈是什么？

> [!NOTE]
> 先厘清一个技术边界：对于个人使用或轻量应用，客户端 Harness 直连上游云端 API 本身并不存在所谓“固有瓶颈”。我们之所以在第 2 篇搭建本地部署 + 自建网关 + 本章推理引擎实验室，一方面是为了**亲手打开底层黑盒**，看懂每一毫秒延迟和每一兆显存的物理来源；另一方面是切身体验私有化部署在**数据隐私、本地低延迟与断网离线可用**上的优势，同时直面它在**开源模型能力上限**与**本地算力/显存条件**上的现实约束。

回到第 4 章末尾留下的 3 个“站在 HTTP 网关层只能看到症状、无法解释病因”的追问，本章将用实测与仿真给出精确的物理答案：

1. **为什么 Prefix Cache 命中后 Prefill TTFT 能骤降 7.4x（控制实验下高达 17.18x），而 Decode 速度几乎纹丝不动？**
   - **Prefill** 是一次性对整段输入 Prompt 做矩阵-矩阵乘（GEMM），算术强度高、属于**计算密集型（Compute-bound）**。命中 Prefix Cache 后，引擎跳过已缓存前缀的 Attention 与 FFN 前向计算，只需对新增后缀 Token 做 Prefill，因此 TTFT 呈数量级下降；
   - **Decode** 每次只生成 1 个新 Token，退化为矩阵-向量乘（GEMV），每步都必须把整份模型激活权重（以及当前上下文全部 KV Cache）从显存/统一内存搬进计算单元一次，属于**显存带宽密集型（Memory-bandwidth-bound）**。缓存前文并不能免除读取权重，因此 Decode 速率稳定停留在 `55~61 tok/s`。
2. **当 4 个并发子 Agent 同时冲向一台引擎时，显存和调度队列内部究竟发生了什么？**
   - **显存层**：传统按 `maxModelLen` 连续预占会造成 `31.5%` 内部预留浪费且无法共享相同 System Prompt，第 4 个子 Agent 直接 OOM 拒接；**PagedAttention + CoW** 将 KV 切成固定 16-Token 物理块按需映射并共享前缀块，同样 96 块显存容量下 4 个子 Agent 全部准入，物理块用量直降 `55.2%`。
   - **调度层**：**Static Batching** 必须等同一批次里最长的请求吐完最后一个 Token 才释放槽位，短请求留下大量空泡（236 步）；**Continuous Batching** 按 Iteration 粒度动态插槽，让吞吐提升 `+31.1%`、平均 TTFT 砍半。但只要 Prefill 与 Decode 共用同一块 GPU，突发的 3K Token Prefill 仍会独占算力打断正在流式输出的短请求（实测 `MaxITL` 暴涨 **148.40x**），这正是工业界引入 **PD 分离（Prefill/Decode Disaggregation）** 的根本动因。
3. **Chat Template、Tokenizer 边界与思考模式（Thinking Budget）如何悄悄改变 Prefix Cache 与端到端延迟？**
   - 底层引擎并非按 JSON 结构匹配缓存，而是按 **Chat Template 渲染并分词后的 Token ID 序列做严格前缀匹配**。哪怕在 System Prompt 头部加一个动态时间戳（offset=20），或者工具定义数组顺序飘移，都会导致从首个差异字节起后面全部缓存失效；
   - 对于默认输出思考链（`reasoning_content`）的模型，不区分“思考预算”与“可见回答预算”直接截断 `max_tokens`，既会把 `95%` 耗时锁死在串行 Decode 上，又极易导致思考占满配额、正文返回空串的线上事故。

## 核心架构与数据流

### 1. Prefill vs Decode Roofline 物理分界与 Prefix Cache 复用路径

同一笔 LLM 请求在推理引擎内部会被拆成截然不同的两个物理阶段：Prefill 受限于算力（FLOPs），Decode 受限于显存带宽（GB/s）。Prefix Cache 通过在 Prefill 之前按 Token 前缀哈希查表，直接短路掉绝大部分重复计算：

```mermaid
flowchart TB
  Req["OpenAI 请求 (messages + tools)"] --> Tpl["Chat Template 渲染 + Tokenizer 分词"]
  Tpl --> Lookup{"Prefix Cache 前缀树查表"}

  Lookup -- "全前缀命中 (Warm Hit, 98.6%)" --> Delta["仅计算增量后缀 Delta Prefill (123ms)"]
  Lookup -- "头部变更失效 (Prefix Bust, offset=20)" --> Full["整段 Prompt 全量 Prefill (2078ms)"]
  Lookup -- "首次冷启动 (Cold Miss)" --> Full

  subgraph PStage["Prefill 阶段 (Compute-bound 算力密集)"]
    Full --> GEMM["大矩阵乘法 GEMM (并行生成全部 KV)"]
    Delta --> GEMM
  end

  GEMM --> KVPool[("KV Cache 显存块池")]
  KVPool --> FirstTok["产出第 1 个 Token (TTFT 计时终点)"]

  subgraph DStage["Decode 阶段 (Memory-Bandwidth-bound 带宽密集)"]
    FirstTok --> GEMV["逐 Token 矩阵向量乘 GEMV (每步读取全量激活权重 + KV)"]
    GEMV --> NextTok["追加 1 个 Token KV 并推送 SSE chunk (记录 ITL)"]
    NextTok --> Done{"达到 EOS 或 max_tokens?"}
    Done -- "否" --> GEMV
  end

  Done -- "是" --> End["输出最终 usage 与 cached_tokens"]
```

### 2. PagedAttention 逻辑-物理块表与 Copy-on-Write（CoW）前缀共享

模拟第 1 篇第 6 章的 4 个并发子 Agent（共享同一套 `256` Token 的 System Prompt + Tools 前缀）。每个子 Agent 拥有各自独立的**逻辑块表（Block Table）**，前 16 个逻辑块全部指向同一组物理块（`refCount = 4`），而各自的私有 Prompt 与 Decode 生成则按需向空闲池申请离散物理块；如果某个未满的共享尾块将要被追加私有 Token，分配器先触发 **Copy-on-Write** 拷贝出一份独占副本再写入，绝不污染其他并发请求：

```mermaid
flowchart LR
  subgraph Logical["各子 Agent 独立逻辑块表 (Block Tables)"]
    S1["Subagent-1 逻辑块: L0..L15 (共享) + L16..L21 (私有)"]
    S2["Subagent-2 逻辑块: L0..L15 (共享) + L16..L24 (私有)"]
    S3["Subagent-3 逻辑块: L0..L15 (共享) + L16..L19 (私有)"]
    S4["Subagent-4 逻辑块: L0..L15 (共享) + L16..L23 (私有)"]
  end

  subgraph Physical["物理显存块池 (96 Blocks x 16 tok = 1536 tok)"]
    PShared["物理块 B00..B15 (16 块, refCount=4, 省下 48 块)"]
    P1["物理块 B16..B21 (Subagent-1 私有 6 块)"]
    P2["物理块 B22..B30 (Subagent-2 私有 9 块)"]
    P3["物理块 B31..B34 (Subagent-3 私有 4 块)"]
    P4["物理块 B35..B42 (Subagent-4 私有 8 块)"]
    PFree["空闲物理块 B43..B95 (剩余 53 块可供新请求或 CoW 分裂)"]
  end

  S1 -- "共享映射" --> PShared
  S2 -- "共享映射" --> PShared
  S3 -- "共享映射" --> PShared
  S4 -- "共享映射" --> PShared

  S1 -- "按需分配" --> P1
  S2 -- "按需分配" --> P2
  S3 -- "按需分配" --> P3
  S4 -- "按需分配" --> P4
  PShared -. "未满共享块写入时触发 CoW 拷贝" .-> PFree
```

### 3. 三代推理调度架构演进：Static Batch → Continuous Batch → PD Disaggregation

离线调度仿真器与在线并发压测共同验证了推理调度从“波次等待”到“按步插槽”再到“算力/带宽物理拆池”的演进逻辑：

```mermaid
flowchart TB
  subgraph Gen1["第 1 代: Static Batching (波次批处理)"]
    G1Q["请求队列"] --> G1W["凑满 4 条后锁定波次 -> 短请求吐完原地空转 (Bubble=236 步)"]
    G1W --> G1Out["整批最慢请求完成后才放行下一波 (AvgTTFT=811.5ms)"]
  end

  subgraph Gen2["第 2 代: Continuous Batching + Colocated (连续批处理共置)"]
    G2Q["请求队列"] --> G2S["单 GPU Iteration 级调度: 任意槽位完成立即补位 (吞吐 +31.1%)"]
    G2S --> G2Pit["隐痛: 突发 3K 长 Prefill 独占 GPU -> 在跑 Decode 出现 409.6ms~2675.8ms ITL 尖峰"]
  end

  subgraph Gen3["第 3 代: PD Disaggregation (Prefill / Decode 物理分离)"]
    G3Q["请求队列"] --> G3P["专用 Prefill 算力池 (Compute-optimized)"]
    G3P -- "高速互联传输 KV Cache (额外开销 159.1ms)" --> G3D["专用 Decode 带宽池 (Bandwidth-optimized)"]
    G3D --> G3Res["Decode Max ITL 稳在 21.0ms (-94.9% 尖峰消除)"]
  end

  Gen1 --> Gen2 --> Gen3
```

## 核心实现

### 1. 零缓冲 SSE 精密计时探针（`gateway/05-inference-engine-lab/metrics.ts`）

`probeChatCompletion` 直接使用原生 `fetch` 读取 SSE 字节流，精确记录首个有效 delta（含 `content`、`reasoning_content`、`reasoning` 与 `tool_calls`）到达时间作为 `TTFT`，记录相邻有效 chunk 的时间差形成完整 `itlMsList` 并计算 P50/P95/P99/Max ITL；同时兼容 `stream_options: { include_usage: true }` 在部分引擎报错 400 时的自动降级重试，以及 `prompt_tokens_details.cached_tokens` / `prompt_cache_hit_tokens` 双口径缓存解析：

<<< @/../gateway/05-inference-engine-lab/metrics.ts#sse-probe

### 2. ChatML 前缀最长公共子串（LCP）诊断器（`gateway/05-inference-engine-lab/metrics.ts`）

为什么线上改了一行代码就让 Prefix Cache 命中率从 98% 跌成 0%？`analyzePrefixAlignment` 先把两次请求的 `messages` 与 `tools` 按确定性 ChatML 格式渲染成线性序列，再逐字符比对最长公共前缀，精准定位**第一个分叉偏移量（`firstDiffOffset`）与上下文窗口**，把黑盒缓存失效变成一眼可见的 diff：

<<< @/../gateway/05-inference-engine-lab/metrics.ts#prefix-lcp

### 3. PagedAttention + Copy-on-Write 物理显存分配器（`gateway/05-inference-engine-lab/kv-cache-sim.ts`）

`PagedKvAllocator` 用约 350 行清晰 TypeScript 实现了现代推理引擎显存管理的全部核心原语：以 16 Token 为粒度维护物理块池与 `prefixIndex` 哈希表；通过 `refCount` 实现多子 Agent 零拷贝共享前缀块；在向 `refCount > 1` 的未满尾块追加私有 Token 前执行 **Copy-on-Write 分裂**；任何一步遇到显存不足时执行**全量原子回滚**（释放已申请块并恢复计数器），绝不泄漏孤儿物理块：

<<< @/../gateway/05-inference-engine-lab/kv-cache-sim.ts#paged-kv-allocator

### 4. Static Batching vs Continuous Batching 离散事件仿真（`gateway/05-inference-engine-lab/scheduler-sim.ts`）

`simulateStaticBatching` 与 `simulateContinuousBatching` 在完全相同的物理耗时模型（`prefillBaseMs + promptTokens * prefillMsPerToken`、`decodeBaseStepMs + activeCount * decodePerSeqMs`）下运行同一批错峰请求，并逐 Iteration 记录每个槽位的 `P` / `D` / `.` 状态，直观量化“波次木桶效应”带来的空泡浪费与连续批处理的插槽收益：

<<< @/../gateway/05-inference-engine-lab/scheduler-sim.ts#continuous-batching

### 5. Colocated 共置干扰 vs PD Disaggregation 物理分离仿真（`gateway/05-inference-engine-lab/scheduler-sim.ts`）

`simulateColocatedPd` 直接复用共置连续批处理模型，暴露长 Prefill 插入时所有在跑 Decode 流被迫同步停顿的物理现实；`simulateDisaggregatedPd` 则将请求拆入独立的 Prefill 算力池与 Decode 带宽池，并如实计入跨节点 KV 传输延迟（`kvTransferDurationMs`），清晰展示“用可控的首字 KV 传输换取 94.9% 吐字尖峰消除”的架构权衡：

<<< @/../gateway/05-inference-engine-lab/scheduler-sim.ts#pd-disaggregation

### 6. 四大在线实测压测套件（`gateway/05-inference-engine-lab/bench-suites.ts`）

四个套件全部为每轮实验注入唯一 `run-nonce`，确保跨次实验不被引擎残留缓存污染，让对照组结论可重复、可归因：

**Suite 1 — Prefill Scaling**：按 `~256 / 1024 / 2048 / 4096` Token 四档阶梯扩展输入，同步观测 `TTFT` 线性攀升与 `Decode` 速率平台期：

<<< @/../gateway/05-inference-engine-lab/bench-suites.ts#bench-prefill

**Suite 2 — Prefix Cache 对齐实验**：以 `~1500` Token System Prompt + 2 个标准工具 Schema 为基准，依次发送 `cold_miss`、`warm_hit` 与头部注入动态时间戳的 `prefix_bust`，结合 `analyzePrefixAlignment` 输出字节级根因诊断：

<<< @/../gateway/05-inference-engine-lab/bench-suites.ts#bench-prefix

**Suite 3 — 并发扩展与 Prefill-Decode 抢占干扰**：先测试 `C=1 / 2 / 4` 下单路 Decode 退化与总吞吐爬坡，再通过“基线短流”对比“启动 150ms 后注入 `~3072` Token 长 Prefill”精准测量 `Max ITL` 尖峰放大倍率：

<<< @/../gateway/05-inference-engine-lab/bench-suites.ts#bench-concurrency

**Suite 4 — Thinking / Output Budget**：固定相同架构问题，对比 `concise (max_tokens=64)` 与 `deep (max_tokens=384)` 下的 Prefill/Decode 时间占比，以及 `reasoningChars / contentChars` 比例，直观暴露思考模型配额耗尽正文为空的实战风险：

<<< @/../gateway/05-inference-engine-lab/bench-suites.ts#bench-thinking

### 必须守住的 4 条实验室工程不变量

上述 4 条不变量在 `gateway/05-inference-engine-lab/lab.test.ts` 的 **29 项自动化测试**（含离线算法断言与本地 Mock SSE 引擎集成测试）中均有覆盖：

1. **实验隔离防缓存污染**：Prefill Scaling、Concurrency 与 Thinking 套件每次请求都携带唯一 `[run-nonce:...]`，防止上一次实验的 Prefix Cache 伪造出虚低 TTFT；Prefix Cache 套件则仅在同组 `cold_miss / warm_hit / prefix_bust` 内共享同一次 nonce。
2. **PagedAttention OOM 原子回滚与 CoW 安全隔离**：`PagedKvAllocator` 在 `admitAndDecode` 任一阶段块数不足时，必须完整回滚本请求占用的全部物理块与统计计数，保证物理块总数守恒、无孤儿块泄漏；修改共享尾块前必须执行 CoW 分裂并摘除 `prefixIndex`，防止脏写其他并发请求。
3. **跨引擎 SSE 协议鲁棒性**：探针同时兼容 `prompt_tokens_details.cached_tokens`（OpenAI / vLLM / `mlx_lm.server`）与 `prompt_cache_hit_tokens`（部分兼容服务），遇到不支持 `stream_options` 的后端返回 `400` 时自动去掉该字段重试，并将 `reasoning_content` / `reasoning` 与 `content` 分开计数。
4. **诚实呈现架构代价**：PD 分离仿真不隐藏网络开销，明确统计并展示 `kvTransferOverheadMs`；离线仿真与在线压测均支持 `--save <dir>` 导出结构化 `lab-report.json` 与 `lab-report.md`，便于横向对比不同模型、量化精度或不同引擎（`mlx_lm.server` vs Ollama vs vLLM）。

## 动手运行

### 步骤 1：运行 29 项离线与 Mock 引擎自动化测试

```bash
npm run test:gateway05
```

### 步骤 2：零硬件依赖运行离线物理仿真器（`--mode sim`）

无需下载模型或启动推理服务，1 秒内即可看到 PagedAttention 显存块图、Continuous Batching 甘特图与 PD 分离 ITL 对比：

```bash
# 终端可视化报告
npm run gateway:05 -- --mode sim

# 导出机器可读 JSON + Markdown 报告到临时目录
npm run gateway:05 -- --mode sim --save /tmp/gateway05-sim-report
```

### 步骤 3：直连本地推理引擎运行实时压测（`--mode bench`）

先按第 0 章方式启动本地引擎（默认 `mlx_lm.server` 监听 `127.0.0.1:8080`，也支持 Ollama `http://127.0.0.1:11434/v1` 或 vLLM `http://127.0.0.1:8000/v1`）：

```bash
# 终端 1：启动第 0 章本地 Qwen 推理引擎
npm run gateway:00

# 终端 2：运行全部 4 套基准实验并保存完整报告
npm run gateway:05 -- --mode bench --save /tmp/gateway05-bench-report

# 只运行指定套件（例如快速验证 Prefix Cache 对齐或 Thinking 预算）
npm run gateway:05 -- --mode bench --suite prefix,thinking

# 一次同时输出离线仿真 + 在线压测全量报告
npm run gateway:05 -- --mode all --save /tmp/gateway05-all-report
```

### 步骤 4：穿过第 4 章 Agent-Aware 网关对比端到端开销

把 `--base-url` 指向第 4 章自建网关（`http://127.0.0.1:3100/v1`），即可在真实流量下验证网关零缓冲 SSE 透传、虚拟 Key 鉴权与粘性亲和几乎不增加 TTFT / ITL 额外开销：

```bash
# 终端 1：本地引擎（8080）
npm run gateway:00

# 终端 2：第 4 章 Agent-Aware 网关（3100）
npm run gateway:04 -- --admin-key gw-admin-demo-local

# 终端 3：从终端 2 横幅复制 demo-local-only 的虚拟 Key，穿过网关运行压测
export LOCAL_KEY="gw-从终端2横幅复制的demo-local-only密钥"
npm run gateway:05 -- \
  --mode bench \
  --suite prefill,prefix \
  --base-url http://127.0.0.1:3100/v1 \
  --api-key "$LOCAL_KEY" \
  --model agent-local
```

对比直连 `127.0.0.1:8080` 与经过 `127.0.0.1:3100` 的 `TTFT` 和 `TPOT`，你会直观验证第 1~4 章坚持“零缓冲流式旁路解析”的工程价值。

## 全栈收官：把 13 章拼回一张完整的 Agent 工程师心智地图

走到这里，我们已经完成了全部 **13 个递进式实战章节**（第 1 篇 Harness `01~07` + 第 2 篇 Gateway `00~05`），加上第 0 篇总览，亲手把 AI Agent 从最表层的终端对话框一路拆解到了最底层的显存物理块：

```mermaid
flowchart TB
  subgraph L1["第 1 篇：客户端 Agent Harness (src/mini-agent/ & harness/01~07)"]
    H1["01~02: 流式 Chatbot -> ReAct Agent Loop + Tool Calling"]
    H2["03~04: 上下文压缩 + 会话持久化 + 工具 Schema 与审批边界"]
    H3["05~06: 长期记忆 + 按需 Skill/MCP + 子 Agent 上下文隔离"]
    H4["07: 无头事件流 SDK + CLI/Web GUI + Trace 与离线/在线 Eval"]
    H1 --> H2 --> H3 --> H4
  end

  subgraph L2["第 2 篇：服务端推理网关 (src/gateway/ & gateway/01~04)"]
    G1["01: 零缓冲 SSE 透传代理 + TTFT/TPOT/Token 观测"]
    G2["02: 模型别名路由 + SWRR 权重 + 重试/Fallback/熔断状态机"]
    G3["03: 虚拟 API Key + RPM/TPM 双令牌桶 + 并发预占预算账本"]
    G4["04: Session/Prefix 粘性亲和 + 输入/输出安全护栏 + 双端 Trace 拼合"]
    G1 --> G2 --> G3 --> G4
  end

  subgraph L3["底层推理引擎物理层 (gateway/00 & gateway/05)"]
    E1["00: 量化权重剖析 + 本地 mlx_lm.server / Ollama / vLLM 部署"]
    E2["05: Prefill/Decode Roofline + Prefix Cache 对齐 + PagedAttention/CoW + Continuous Batching + PD 分离"]
    E1 --> E2
  end

  L1 -- "OpenAI 兼容协议 + 虚拟 Key + x-trace-id / x-session-id" --> L2
  L2 -- "真实凭证 + 粘性亲和 + 熔断容灾" --> L3
```

### 线上问题全栈归因速查表

当你真正把一套 AI Agent 系统推向生产，遇到慢、贵、错、卡顿或安全告警时，不再需要盲猜“是不是模型抽风了”。顺着下面这张跨三层归因表，可以直接定位到具体的架构层级与对应章节：

| 线上典型症状 | 最可能的根因 | 归属层级 | 回查章节与排查动作 |
| :--- | :--- | :--- | :--- |
| **首字极慢（TTFT 飙升），但开始吐字后速度正常** | Prompt 头部混入时间戳/随机数或工具顺序抖动导致 Prefix Cache 失效；或多副本轮询未开会话亲和 | 客户端 / 网关 / 引擎 | 用 `gateway/05` `analyzePrefixAlignment` 查首次分叉偏移；检查 `gateway/04` `affinity=hit` 与 `harness/03` 上下文前缀稳定性 |
| **Agent 多步工具调用后越跑越慢、越跑越贵** | 长输出工具（如整文件读取、全量搜索）未截断或未压缩，历史上下文线性膨胀撑爆 Prefill | 客户端 Harness | 检查 `harness/03` Token 预算与 Compaction 策略；将脏搜索隔离进 `harness/06` 只读子 Agent |
| **流式输出突然停顿 2~4 秒，随后又恢复丝滑** | 同机共置引擎上突发长上下文 Prefill 抢占算力（Suite 3 实测 148x ITL 尖峰）；或上游发生重试切换 | 底层引擎 / 网关 | 排查 `gateway/05` 并发与 PD 干扰（生产考虑 PD 分离或限制单机并发）；查 `gateway/02` 日志确认是否触发了 Fallback |
| **Thinking 模型返回空字符串或 JSON 参数被腰斩** | `max_tokens` 设置过小，模型将全部配额耗在 `reasoning_content`（Suite 4 实测 `328/0`），未留预算给 `content` / `tool_calls` | 客户端 / 引擎 | 调大 `max_tokens` 或通过模型推理预算参数控制思考深度；并在 `harness/02` / `harness/07` 分别记录 `reasoningChars` 与 `contentChars` |
| **同一时段多个子 Agent 并发直接触发 OOM 或 503** | KV Cache 块池耗尽、未开启前缀块共享，或无并发限流保护打垮单机引擎 | 底层引擎 / 网关 | 确认引擎启用 PagedAttention + Prefix Caching（`gateway/05`）；在 `gateway/03` 配置租户 RPM/TPM 限流与 `gateway/02` 熔断降级 |
| **工具输出包含公司密钥、用户手机号或外链注入指令** | `role: "tool"` 结果直接回喂模型且未做边界防护 | 客户端 / 网关 | 客户端启用 `harness/04` 沙箱与人工审批；网关开启 `gateway/04` 输入密钥/PII 脱敏、间接注入拦截与流式输出密钥审计 |
| **线上某个复杂任务花了一大笔钱却不知道花在哪一步** | 缺少跨客户端工具执行与服务端模型计费的统一关联 ID | 客户端 + 网关 | 对齐 `harness/07` `.traces/<traceId>.jsonl` 与 `gateway/04` `GET /gateway/traces/:traceId` 与 `gateway/03` `ledger.jsonl` 账本 |
| **改完 Prompt 或换模型后看似变好了，线上却悄悄退化** | 依赖手工“聊两句”验收非确定性系统，缺乏回归基线 | 客户端 Harness | 在 `harness/07` 与 `evals/` 沉淀离线确定性单测 + 在线评分集，每次改动跑通回归再发布 |

### 本地部署 vs 云端 API：一份务实的混合架构反思

完成全栈 13 章后，一个值得带走的清醒判断是：**本地部署开源模型与调用云端前沿 API 不是二选一的站队，而是互补的工程权衡**。

- **本地推理引擎真正擅长什么**：
  - **教学与排障的透明实验室**：能把 Chat Template、KV Cache 命中率、Prefill/Decode 抢占尖峰和 Thinking 配额全过程暴露在眼皮底下；
  - **数据不出域的隐私合规**：敏感代码库、内部文档和含 PII 的工具输出无需离开内网；
  - **可预期的本地低延迟与断网离线可用**：局域网/本机毫秒级网络开销，没有公网抖动，且零边际 Token 计费。
- **本地部署必须直面的现实边界**：
  - **开源模型能力上限**：30B 级量化开源模型在简单工具调用、代码检索和总结上已足够流畅，但在复杂长链路规划、疑难跨仓库重构等高难任务上，仍与云端顶级闭源模型存在代差；
  - **显存容量与并发天花板**：如 Suite 3 实测所示，单台 48GB 统一内存设备在 `C=4` 并发下 `AvgTTFT` 就已从 `759ms` 爬升至 `2498ms`，且单卡共置存在显著的 PD 干扰。

这正是为什么本教程的最终形态不是“只跑本地”或“只连云端”，而是 **「客户端 `src/mini-agent/` + 服务端 `src/gateway/` + 本地与云端混合上游」**：把简单、高频、涉及隐私的日常步骤（如本地文件摘要、子 Agent 粗筛）路由给 `agent-local`，把高难推理与突发洪峰自动路由或兜底给 `agent-cloud`，用同一套 OpenAI 兼容协议、同一套虚拟 Key 预算体系和同一条 `x-trace-id` 链路掌控全局。

至此，从一行 `fetch('/v1/chat/completions')` 到完整的全栈 Agent 工程拼图全部闭合。你可以继续沿着这套架构往外生长——接入新的 MCP 生态、把 `src/gateway/` 接入真实多机 vLLM / SGLang 集群，或者用 `gateway/05` 评测下一代开源模型。祝你构建出真正可靠、可观测、自己完全掌控的 AI Agent！
