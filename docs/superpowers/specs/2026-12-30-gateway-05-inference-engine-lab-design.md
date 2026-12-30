# Gateway 05：底层推理引擎实验室（Inference Engine Lab）设计文档

> 日期：2026-12-30  
> 目录：`gateway/05-inference-engine-lab/` + `docs/gateway/05-inference-engine-lab/`  
> 目标：穿透 HTTP 代理层，通过「真机实测实验台 + 纯 TS 引擎内核模拟器」双轨实验，定量拆解 Prefill vs Decode 物理瓶颈、Prefix KV Cache 与 Chat Template 边界、并发干扰、PagedAttention KV 块表（含 CoW）、Continuous Batching 与 PD 分离（Prefill/Decode Disaggregation），完成全栈教程收官。

---

## 1. 设计目标与原则

1. **双轨互补、零新增依赖**：
   - 保持全仓纯 TypeScript + OpenAI 兼容协议 + 零新增 npm 依赖，不要求读者安装额外的 Python 依赖即可运行离线内核模拟器与全部测试；同时只要本地启动任意 OpenAI 兼容引擎（`npm run gateway:00` 启动的 `mlx_lm.server`、Ollama、vLLM，或自建 `gateway:04` 网关），即可一键跑出真机实测数据。
2. **实验严谨、无作弊与诚实权衡**：
   - `prefill` 长度缩放套件为每档输入注入唯一 nonce 前缀，防止上一档请求意外命中引擎 Prefix Cache 污染 TTFT 曲线。
   - `prefix` 套件严格区分 `cold_miss`、`warm_hit` 与 `prefix_bust`（在 System Prompt 头部插入动态时间戳），并结合 ChatML 文本级最长公共前缀（LCP）切分点定位原因。
   - `scheduler-sim` 中 PD 分离模型如实计入 `kvTransferMs`（KV 跨节点传输成本），客观呈现“大幅压平 Decode ITL 尖刺、略增单次 TTFT 与互联开销”的工程权衡。
3. **契合教程源码切片规范**：
   - 所有核心逻辑使用清晰的 `// #region ...` 与 `// #endregion` 标记，供 `docs/gateway/05-inference-engine-lab/index.md` 通过 VitePress `<<< @/../gateway/05-inference-engine-lab/...#region` 直接引用。

---

## 2. 目录结构与模块边界

```text
gateway/05-inference-engine-lab/
├── types.ts            # 探针指标、LCP 诊断、实验套件结果、KV 模拟器与调度模拟器核心类型
├── metrics.ts          # 高精度 SSE 流式探针（逐 chunk 时间戳 -> TTFT/TPOT/ITL 分位数/cached_tokens）与 ChatML LCP 诊断
├── kv-cache-sim.ts     # Contiguous 连续预分配基线 vs PagedAttention KV 块表 + Copy-on-Write 共享前缀模拟器
├── scheduler-sim.ts    # Static vs Continuous Batching 与 Colocated vs PD Disaggregation 离散步模拟器
├── bench-suites.ts     # 4 组真机受控实验（prefill / prefix / concurrency / thinking）与引擎探测
├── renderer.ts         # ASCII 时间线、KV 块占用图、ITL 尖刺对比图与 Markdown 报告渲染器
├── index.ts            # CLI 入口（--mode sim|bench|all, --suite ..., --base-url, --api-key, --model, --save, --json）
└── lab.test.ts         # 离线单元测试 + 本地 Mock SSE Server 集成测试
```

---

## 3. 核心模块规格

### 3.1 `types.ts`

定义两大域的数据契约：

- **真机探针与实验套件类型**：
  - `ChatMessage`、`ToolDefinition`、`ProbeRequestOptions`
  - `ProbeMetrics`：`ok`、`status`、`error?`、`model`、`ttftMs`、`totalMs`、`decodeMs`、`promptTokens`、`completionTokens`、`cachedTokens`、`cacheHitRatio`、`tpotMs`、`tpotEstimated`、`prefillTokensPerSec`、`decodeTokensPerSec`、`itlMsList`、`itlP50Ms`、`itlP95Ms`、`itlP99Ms`、`maxItlMs`、`chunkCount`、`reasoningChars`、`contentChars`、`outputPreview`
  - `PrefixAlignmentReport`：`renderedLenA`、`renderedLenB`、`lcpChars`、`lcpRatio`、`firstDiffOffset`、`diffContextA`、`diffContextB`
  - `PrefillScalingReport`、`PrefixCacheReport`、`ConcurrencyReport`（含 `levels` 并发度阶梯 + `interference` 长短混跑干扰）、`ThinkingBudgetReport`、`BenchmarkRunReport`
- **引擎内核模拟器类型**：
  - `KvRequestSpec`、`KvAllocationResult`、`KvComparisonReport`（`contiguous` vs `pagedCow`）
  - `SimWorkloadRequest`、`SchedulerPhysicsConfig`、`RequestScheduleTrace`、`BatchComparisonReport`（`staticBatch` vs `continuousBatch`）、`PdComparisonReport`（`colocated` vs `disaggregated`）、`SimulationRunReport`

### 3.2 `metrics.ts`

- **`computePercentile(values: number[], p: number): number | null`**
  - 对升序数组使用 nearest-rank（`Math.ceil((p / 100) * n) - 1`）计算 P50/P95/P99，空数组返回 `null`。
- **`probeChatCompletion(options: ProbeRequestOptions): Promise<ProbeMetrics>`**
  - 使用原生 `fetch` 向 `${baseUrl}/chat/completions` 发送 `stream: true` 请求，默认携带 `stream_options: { include_usage: true }`（可通过 `includeUsage: false` 关闭；若引擎因不支持 `stream_options` 返回 400 且未显式禁用，则自动不带 `stream_options` 重试一次）。
  - 通过 `AbortController` 控制 `timeoutMs`（默认 `120_000` ms）。
  - 使用 `performance.now()` 记录请求发出时刻 `startMs` 与每一个携带非空 `delta.content` / `delta.reasoning_content` / `delta.reasoning` / `delta.tool_calls` 的 SSE data 事件时间戳：
    - 首个有效增量到达时间差记为 `ttftMs`；
    - 连续有效增量之间的时间差追加到 `itlMsList`；
    - 分别累计 `reasoningChars` 与 `contentChars`，截取前 120 字符作为 `outputPreview`；
    - 解析 `usage`（兼容 `prompt_tokens_details.cached_tokens` 与 `prompt_cache_hit_tokens`）。
  - 计算 `decodeMs = Math.max(0, totalMs - ttftMs)`：
    - 当 `completionTokens > 1` 且 `decodeMs > 0` 时：`tpotMs = decodeMs / (completionTokens - 1)`，`decodeTokensPerSec = ((completionTokens - 1) / decodeMs) * 1000`；
    - 当上游未返回 `usage` 但收到多个内容 chunk 时：用 `chunkCount` 回退估算并标记 `tpotEstimated = true`；
    - 当 `promptTokens > 0` 且 `ttftMs > 0` 时：`prefillTokensPerSec = (promptTokens / ttftMs) * 1000`。
  - 非 2xx 或网络异常时不抛出未捕获异常，而是返回 `ok: false` 与完整错误信息。
- **`renderChatMlApprox(messages, tools?)` & `analyzePrefixAlignment(messagesA, messagesB, toolsA?, toolsB?)`**
  - 将消息数组与可选工具定义按标准 ChatML 边界序列化为确定性字符串（`<|im_start|>role\ncontent<|im_end|>\n`），逐字符比对最长公共前缀，返回 `lcpChars`、`lcpRatio`、`firstDiffOffset` 以及首个分歧点前后各 24 字符的上下文摘录。

### 3.3 `kv-cache-sim.ts`

模拟物理显存池 `totalBlocks`（默认 `96` 块，每块 `blockSize = 16` tokens，总物理容量 `1536` tokens），对比两种 KV Cache 分配策略处理同一组多子 Agent 并发负载（例如 4 个并发子 Agent 共享 256-token 公共前缀，各自再追加独有 prompt 与 decode tokens，最大上下文窗口 `maxModelLen = 512`）：

1. **`ContiguousKvAllocator`**（连续预分配基线）：
   - 维护长度为 `totalBlocks` 的槽位数组；每个请求接纳时按 `Math.ceil(maxModelLen / blockSize)` 寻找连续空闲段。
   - 若找不到足够长的连续块，则触发 `oomRejected++` 拒单；接纳后哪怕实际只用了 300 tokens，剩余预留槽位也全被锁死计为内部浪费（`internalWasteTokens`）。
2. **`PagedKvAllocator`**（PagedAttention + CoW 共享前缀）：
   - 维护 `freeBlocks: number[]` 物理块池、每个物理块的 `{ refCount, contentHash, tokenCount, immutablePrefix }` 元数据、全局 `prefixIndex: Map<string, number>` 以及每个请求的页表 `blockTable: number[]`。
   - **按需分配 + CoW 共享前缀**：
     - 对请求中以完整 `blockSize` 对齐的公共前缀块按 `blockHash` 查表：命中则直接把已有物理块 ID 写入页表并 `refCount++`（累计 `sharedBlocksSaved`），未命中则从 `freeBlocks` 分配新物理块并写入 `prefixIndex`。
     - 对非共享独有 prompt 块与逐 token Decode 增长：仅在当前末尾块满时按需从 `freeBlocks` 申请新块；若尝试向 `refCount > 1` 的共享块追加写入，则触发 **Copy-on-Write**（分配新物理块复制内容，原块 `refCount--`，`cowCopies++`）。
   - **确定性回收（`release(requestId)`）**：遍历请求页表对每个物理块 `refCount--`，仅当 `refCount === 0` 时清出 `prefixIndex`（若不再保留）并归还 `freeBlocks`，确保单测可断言释放后空闲块 100% 恢复、零泄漏。

### 3.4 `scheduler-sim.ts`

确定性离散步物理仿真模型（默认参数贴近本地 Qwen4 实测数量级）：
- `prefillBaseMs = 20`、`prefillMsPerToken = 0.12`（Compute-bound，与未命中 prompt tokens 线性相关）
- `decodeBaseStepMs = 15`、`decodePerSeqMs = 1.5`（Memory-bandwidth-bound，单步由权重读取主导，批量并发摊薄成本）
- `kvTransferMs = 25`（PD 分离时 Prefill Pool 向 Decode Pool 传输 KV 的固定+按长度开销 `kvTransferBaseMs + promptTokens * kvTransferMsPerToken`）

提供两个核心对比函数：

1. **`runBatchingComparison(workload?, config?)`**：
   - 默认 6 条长短悬殊、错峰到达的 Agent 请求（`outputTokens` 跨度从 `12` 到 `80`），`maxBatchSize = 4`。
   - **`simulateStaticBatching`**：每轮从已到达队列取最多 `maxBatchSize` 条请求打包；批内所有请求统一做 Prefill，然后同步 Decode 直到**本批最长请求完成**才整体释放槽位；短请求提前完成后在每个剩余 Decode 步计入 `idleSlotSteps`（气泡），队列中后续请求必须等到整个批次结束才能启动。
   - **`simulateContinuousBatching`**：每个迭代步（Iteration）检查是否有空闲槽位与等待队列请求；短请求一旦吐完最后一个 token 立即释放槽位，下一迭代步新请求立刻补位（做增量 Prefill 后汇入活跃批次），几乎消除尾部空转气泡。
   - 输出两者完整的 `makespanMs`、`totalThroughputTokPerSec`、`avgQueueWaitMs`、`avgTtftMs`、`activeSlotRatio`、`bubbleSlotSteps` 以及每条请求的起止时间线（供 `renderer.ts` 渲染 ASCII 甘特图）。

2. **`runPdComparison(workload?, config?)`**：
   - 默认 3 条 `t=0` 进入流式 Decode 的中长请求（`outputTokens = 40`）+ 期间在 `t=120ms`、`t=280ms` 突袭 2 条 `3072`-token 长 Prefill 请求。
   - **`simulateColocated`**：单池混部，新到达的长 Prefill 抢占算力执行整个 Prefill（约 `388ms`），期间所有正在吐字的 Decode 请求暂停，在恢复吐字时记入一次巨大的 ITL 尖刺。
   - **`simulatePdDisaggregated`**：Prefill Pool 独立执行长 Prefill，完成后叠加 `kvTransferMs` 移交 Decode Pool；Decode Pool 仅受少量 `batchSize` 增加影响，全程无长停顿尖刺。
   - 输出两者的 Decode 流 `itlP50Ms`、`itlP95Ms`、`itlP99Ms`、`maxItlMs`、`avgTtftMs`（诚实展示 PD 分离的 `kvTransferMs` 代价）及逐请求 ITL 尖刺列表。

### 3.5 `bench-suites.ts`

支持 4 个独立可选或全量执行的真机实验套件（统一返回可序列化 JSON 结果对象）：

1. **`runPrefillScalingSuite(ctx)`**：
   - 目标梯度：`[256, 1024, 2048, 4096]` 估算 tokens（用确定性英文技术段落循环填充，并每档头部附加唯一 `[run-nonce:<uuid>]` 确保零 Prefix Cache 干扰）。
   - 固定 `maxTokens: 48`、`temperature: 0`。
   - 汇总每档的实测 `promptTokens`、`ttftMs`、`prefillTokensPerSec`、`tpotMs`、`decodeTokensPerSec` 及首末档倍率（`ttftRatio` vs `decodeSpeedRatio`）。
2. **`runPrefixCacheSuite(ctx)`**：
   - 构造一段 ~1500 tokens 的固定 Agent System Prompt + 2 个标准工具定义（`read_file` / `run_command`），按顺序执行 3 个探针：
     - `cold_miss`：全新唯一 nonce 锚定本次实验，首次建立前缀缓存；
     - `warm_hit`：完全相同的 System Prompt + Tools + nonce，仅修改最后的 user 提问；
     - `prefix_bust`：在 System Prompt 第一行插入动态时间戳 `[current_time=2026-12-30T17:00:00Z]`，其余完全相同。
   - 同步计算 `warm_hit` 相对 `cold_miss`、以及 `prefix_bust` 相对 `cold_miss` 的 `analyzePrefixAlignment` LCP 报告，并汇总 `ttftSpeedupHitVsMiss` 与 `cachedTokens`。
3. **`runConcurrencySuite(ctx)`**：
   - **并发度阶梯（`levels: [1, 2, 4]`）**：每档并发 `N` 个携带唯一 nonce 的请求（~512 prompt tokens，`maxTokens: 48`），记录 `wallClockMs`、`avgTtftMs`、`maxTtftMs`、`avgDecodeTokPerSec`、`maxItlMs` 与 `aggregateDecodeTokPerSec`。
   - **长短混跑干扰（`interference`）**：
     - 先单独测一次短请求（~128 prompt tokens，`maxTokens: 80`）作为基线 `baselineShort`（取其 `itlP50Ms` / `maxItlMs`）；
     - 再启动一条相同短请求，延迟 `150ms`（待其进入 Decode 阶段）并发注入一条 ~3072-token 长 Prefill 请求，对比短请求在受干扰下的 `itlP50Ms` / `itlP95Ms` / `maxItlMs` 与尖刺放大倍数。
4. **`runThinkingBudgetSuite(ctx)`**：
   - 同一道架构分析问题分别以两档预算运行：
     - `concise`：`maxTokens: 64` + 指令要求“仅用 3 行要点直接给结论”；
     - `deep`：`maxTokens: 384` + 指令要求“逐步推导底层原理、对比指标并给出完整结论”。
   - 汇总 `prefillSharePct`（`ttftMs / totalMs`）、`decodeSharePct`（`decodeMs / totalMs`）、`completionTokens`、`reasoningChars`、`contentChars` 与总耗时倍率。

### 3.6 `renderer.ts` 与 `index.ts`

- **`renderer.ts`**：
  - 将 `SimulationRunReport` 渲染为直观的终端 ASCII 视图：
    - Static vs Continuous Batching 的槽位甘特时间线（`P` = Prefill, `D` = Decode, `.` = Idle Bubble）+ 关键指标对比表；
    - Contiguous vs PagedAttention+CoW 的物理块占用网格（`[S]` 共享前缀块、`[1..4]` 请求独有块、`[.]` 空闲、`[X]` 浪费预留）+ 显存节省率汇总；
    - Colocated vs PD Disaggregation 的 ITL 尖刺对比条形图与 P50/P99/Max ITL 指标表。
  - 将 `BenchmarkRunReport` 渲染为带 `[Bench]` / `[Engine]` 标签的终端输出，并可导出标准 Markdown 报告与原始 JSON（`--save <dir>`）。
- **`index.ts`**：
  - CLI 参数：
    - `--mode sim|bench|all`（默认 `sim`，零门槛离线可直接运行并立刻看到结果；传 `bench` 跑真机实验；传 `all` 两者串联）
    - `--suite prefill|prefix|concurrency|thinking|all`（默认 `all`，支持逗号分隔如 `--suite prefill,prefix`）
    - `--base-url <url>`（默认读取 `.env` 的 `LOCAL_ENGINE_HOST`/`LOCAL_ENGINE_PORT` 组装 `http://127.0.0.1:8080/v1`）
    - `--api-key <key>`（默认 `local-dev-key` 或读取 `GATEWAY_UPSTREAM_API_KEY`）
    - `--model <id>`（默认读取 `GATEWAY_UPSTREAM_MODEL`，或通过 `GET /v1/models` 自动探测首个模型）
    - `--save <dir>`（可选，写入 `lab-report.json` 与 `lab-report.md`）
    - `--json`（纯 JSON 输出便于脚本消费）
    - `--help`

---

## 4. 配套更新与验证计划

1. **`package.json`**：新增 `gateway:05` 与 `test:gateway05` 脚本。
2. **`docs/.vitepress/grammars/agent-console.json`**：在 `meta.runtime-event` 补充 `Bench|Sim|KV|Scheduler` 标签，在 `meta.status-kv` 补充 `Engine|Prefill|Decode|KV 块池|批量策略` 等键高亮。
3. **`lab.test.ts`**：覆盖探针指标计算（含模拟卡顿尖刺与 `stream_options` 400 降级重试）、LCP 前缀分歧诊断、PagedAttention+CoW 分配/写时拷贝/零泄漏回收、Static vs Continuous Batching 不变量、Colocated vs PD 分离不变量，以及本地 Mock SSE Server 驱动全部 4 个 Benchmark 套件与 CLI 渲染。
4. **真机实测验证**：启动本地 `npm run gateway:00` 推理引擎，实跑 `npm run gateway:05 -- --mode all`，将真实指标采集进 `docs/gateway/05-inference-engine-lab/index.md`，完成后关闭临时守护进程并清理临时报告文件。
5. **教程与全仓回归**：编写 `docs/gateway/05-inference-engine-lab/index.md`，更新 `docs/.vitepress/config.ts` 侧边栏与 `docs/00-mental-model/index.md` 链接；运行全量 `typecheck`、所有 `test:*`、`eval` 与 `docs:build` 验证通过。
