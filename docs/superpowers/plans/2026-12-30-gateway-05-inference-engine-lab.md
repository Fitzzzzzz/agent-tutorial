# Gateway 05：底层推理引擎实验室 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `gateway/05-inference-engine-lab/` combining a live OpenAI-compatible inference engine benchmark harness (`prefill` / `prefix` / `concurrency` / `thinking`) with deterministic TypeScript engine-kernel simulators (`PagedAttention + CoW`, `Continuous Batching`, `PD Disaggregation`), verified against local Qwen4 and documented in `docs/gateway/05-inference-engine-lab/index.md`.

**Architecture:** Seven cohesive zero-dependency TypeScript modules (`types.ts`, `metrics.ts`, `kv-cache-sim.ts`, `scheduler-sim.ts`, `bench-suites.ts`, `renderer.ts`, `index.ts`) plus `lab.test.ts` using `node:test` + local mock SSE server. All key regions are wrapped with `// #region` / `// #endregion` markers for VitePress snippet inclusion.

**Tech Stack:** TypeScript 5.7, Node.js 22 (`node:test`, `node:http`, native `fetch`, `performance.now()`), `dotenv`, `tsx`, VitePress.

---

### Task 1: Project Scripts, Console Grammar, Types, and High-Precision SSE Probe (`metrics.ts`)

**Files:**
- Modify: `package.json`
- Modify: `docs/.vitepress/grammars/agent-console.json`
- Create: `gateway/05-inference-engine-lab/types.ts`
- Create: `gateway/05-inference-engine-lab/metrics.ts`
- Create: `gateway/05-inference-engine-lab/lab.test.ts`

- [ ] **Step 1: Register scripts and console highlight tags**
  - Add `"gateway:05": "tsx gateway/05-inference-engine-lab/index.ts"` and `"test:gateway05": "tsx --test gateway/05-inference-engine-lab/*.test.ts"` to `package.json`.
  - Add `Bench|Sim|KV|Scheduler` to `meta.runtime-event` and `Prefill|Decode|KV 块池|批处理策略|PD 分离` to `meta.status-kv` in `docs/.vitepress/grammars/agent-console.json`.

- [ ] **Step 2: Create `gateway/05-inference-engine-lab/types.ts`**
  - Define clean, strictly typed interfaces for:
    - `ChatMessage`, `ToolDefinition`, `ProbeRequestOptions`, `ProbeMetrics`
    - `PrefixAlignmentReport`
    - `PrefillScalingPoint`, `PrefillScalingReport`, `PrefixCacheCase`, `PrefixCacheReport`, `ConcurrencyLevelReport`, `InterferenceReport`, `ConcurrencyReport`, `ThinkingBudgetCase`, `ThinkingBudgetReport`, `BenchmarkSuiteName`, `BenchmarkRunReport`
    - `KvRequestSpec`, `KvAllocationSummary`, `KvBlockVisualCell`, `KvComparisonReport`
    - `SimWorkloadRequest`, `SchedulerPhysicsConfig`, `RequestScheduleTrace`, `BatchSlotTimelineRow`, `BatchMetricsSummary`, `BatchComparisonReport`, `PdMetricsSummary`, `PdComparisonReport`, `SimulationRunReport`

- [ ] **Step 3: Write failing tests for `metrics.ts` in `gateway/05-inference-engine-lab/lab.test.ts`**
  - Test `computePercentile` on empty, single-element, and sorted/unsorted arrays.
  - Test `analyzePrefixAlignment` with identical system+tools + different user turn (high LCP ratio, diff at user turn) vs dynamic timestamp injected at top of system prompt (LCP collapses near 0, `firstDiffOffset` near start).
  - Test `probeChatCompletion` against a local `node:http` Mock SSE server:
    - Case A: streams 5 chunks with a deliberate 110ms pause between chunk 2 and chunk 3, plus final `usage` with `prompt_tokens_details.cached_tokens`. Assert `ok === true`, `ttftMs > 0`, `maxItlMs >= 90`, `itlP50Ms < maxItlMs`, `cachedTokens`, `cacheHitRatio`, `reasoningChars`, `contentChars`, `decodeTokensPerSec > 0`.
    - Case B: returns HTTP 400 when `stream_options` is present and 200 SSE when omitted -> verify automatic one-time retry without `stream_options` and `tpotEstimated === true` when `usage` is absent.
    - Case C: returns HTTP 500 -> verify `ok === false`, `status === 500`, non-empty `error` without throwing.

- [ ] **Step 4: Run tests to verify RED**
  - Run: `npm run test:gateway05`
  - Expected: FAIL (`metrics.ts` does not exist yet).

- [ ] **Step 5: Implement `gateway/05-inference-engine-lab/metrics.ts`**
  - Wrap core probe loop in `// #region sse-probe` and LCP diagnostic in `// #region prefix-lcp`.
  - Implement `computePercentile`, `renderChatMlApprox`, `analyzePrefixAlignment`, `probeChatCompletion`, and `resolveEngineModel`.

- [ ] **Step 6: Run tests and typecheck to verify GREEN**
  - Run: `npm run typecheck && npm run test:gateway05`
  - Expected: PASS.

- [ ] **Step 7: Commit Task 1**
  - Commit message: `feat(gateway-05): add types, SSE latency probe, and LCP prefix analyzer`

---

### Task 2: Engine Kernel Simulators (`kv-cache-sim.ts` & `scheduler-sim.ts`)

**Files:**
- Create: `gateway/05-inference-engine-lab/kv-cache-sim.ts`
- Create: `gateway/05-inference-engine-lab/scheduler-sim.ts`
- Modify: `gateway/05-inference-engine-lab/lab.test.ts`

- [ ] **Step 1: Append failing tests for KV Cache and Scheduler simulators in `lab.test.ts`**
  - `kv-cache-sim`:
    - Default 4-subagent shared-prefix workload under tight physical pool (`totalBlocks = 96`, `blockSize = 16`, `maxModelLen = 512`):
      - Assert `contiguous.admittedRequests < workload.length` and `contiguous.oomRejected > 0` and `contiguous.wasteRatioPct > 30`.
      - Assert `pagedCow.admittedRequests === workload.length`, `pagedCow.oomRejected === 0`, `pagedCow.sharedBlocksSaved > 0`, `pagedCow.physicalBlocksUsed < pagedCow.logicalBlocksUsed`, and `pagedCow.wasteRatioPct < contiguous.wasteRatioPct`.
    - Explicit CoW write-split & release test:
      - Two requests share prefix blocks (`refCount === 2`); request A appends to a partially-filled shared tail block -> triggers `cowCopies === 1`, A gets a new physical block while B keeps original block; after `release(A)` and `release(B)`, `freeBlockCount === totalBlocks` (zero leak).
  - `scheduler-sim`:
    - `runBatchingComparison`:
      - Assert `continuousBatch.makespanMs < staticBatch.makespanMs`.
      - Assert `continuousBatch.activeSlotRatio > staticBatch.activeSlotRatio`.
      - Assert `continuousBatch.totalThroughputTokPerSec > staticBatch.totalThroughputTokPerSec`.
      - Assert `staticBatch.bubbleSlotSteps > continuousBatch.bubbleSlotSteps`.
      - Assert all requests in both modes complete with exact expected `outputTokens`.
    - `runPdComparison`:
      - Assert `colocated.maxItlMs > disaggregated.maxItlMs * 3` (colocated suffers huge Prefill-induced Decode stall spike).
      - Assert `colocated.itlP99Ms > disaggregated.itlP99Ms`.
      - Assert `disaggregated.kvTransferOverheadMs > 0` (honest accounting of KV transfer cost).
      - Assert all requests complete cleanly in both modes.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `npm run test:gateway05`
  - Expected: FAIL (`kv-cache-sim.ts` / `scheduler-sim.ts` missing).

- [ ] **Step 3: Implement `gateway/05-inference-engine-lab/kv-cache-sim.ts`**
  - Wrap PagedAttention + CoW allocator in `// #region paged-kv-allocator`.
  - Implement `ContiguousKvAllocator`, `PagedKvAllocator`, `DEFAULT_KV_WORKLOAD`, and `runKvCacheComparison`.
  - Provide `getPhysicalBlockMap()` for ASCII visualization (`S` shared prefix, `1..9` request-owned, `.` free, `X` contiguous reserved waste).

- [ ] **Step 4: Implement `gateway/05-inference-engine-lab/scheduler-sim.ts`**
  - Wrap Continuous Batching loop in `// #region continuous-batching` and PD Disaggregation step in `// #region pd-disaggregation`.
  - Implement `DEFAULT_PHYSICS_CONFIG`, `DEFAULT_BATCH_WORKLOAD`, `DEFAULT_PD_WORKLOAD`, `runBatchingComparison`, `runPdComparison`, and `runAllSimulations`.
  - Ensure deterministic step-by-step slot timeline recording for ASCII Gantt rendering.

- [ ] **Step 5: Run tests and typecheck to verify GREEN**
  - Run: `npm run typecheck && npm run test:gateway05`
  - Expected: PASS.

- [ ] **Step 6: Commit Task 2**
  - Commit message: `feat(gateway-05): add PagedAttention CoW and Continuous Batching / PD simulators`

---

### Task 3: Live Benchmark Suites (`bench-suites.ts`), ASCII/Markdown Renderer (`renderer.ts`), and CLI (`index.ts`)

**Files:**
- Create: `gateway/05-inference-engine-lab/bench-suites.ts`
- Create: `gateway/05-inference-engine-lab/renderer.ts`
- Create: `gateway/05-inference-engine-lab/index.ts`
- Modify: `gateway/05-inference-engine-lab/lab.test.ts`

- [ ] **Step 1: Append failing integration tests for `bench-suites.ts`, `renderer.ts`, and CLI args in `lab.test.ts`**
  - Spin up a local Mock OpenAI-compatible SSE Engine server that:
    - Responds to `GET /v1/models` with `{ data: [{ id: "mock-qwen4-local" }] }`.
    - Tracks a real in-memory prefix cache of the previous request's rendered messages (`cached_tokens` computed from common prefix length) and scales artificial prefill latency with `uncachedTokens`, while streaming `max_tokens` (capped to a fast test bound) with a simulated colocated prefill stall when 2+ requests overlap with a long prompt.
  - Run `runBenchmarkSuites` across all 4 suites (`prefill`, `prefix`, `concurrency`, `thinking`) against this mock engine:
    - Assert `prefill.points.length === 4` and each point uses a unique nonce (so `cachedTokens === 0` across scaling points).
    - Assert `prefix.warmHit.probe.cachedTokens > 0` while `prefix.prefixBust.probe.cachedTokens === 0`, and `prefix.hitVsColdAlignment.lcpRatio > 0.7`, `prefix.bustVsColdAlignment.lcpRatio < 0.1`.
    - Assert `concurrency.levels.map(l => l.concurrency)` equals `[1, 2, 4]` and `concurrency.interference.interferedShort.ok === true`.
    - Assert `thinking.deep.probe.completionTokens > thinking.concise.probe.completionTokens`.
  - Test `renderSimulationConsole`, `renderBenchmarkConsole`, and `renderMarkdownReport` return non-empty, well-formed outputs containing expected section headers and `[Sim]`/`[Bench]`/`[KV]`/`[Scheduler]` tags.
  - Test `parseCliArgs` for `--mode`, `--suite`, `--base-url`, `--model`, `--save`, `--json`, `--help`.

- [ ] **Step 2: Run tests to verify RED**
  - Run: `npm run test:gateway05`
  - Expected: FAIL (`bench-suites.ts` / `renderer.ts` / `index.ts` missing).

- [ ] **Step 3: Implement `gateway/05-inference-engine-lab/bench-suites.ts`**
  - Wrap `runPrefillScalingSuite` in `// #region bench-prefill`, `runPrefixCacheSuite` in `// #region bench-prefix`, `runConcurrencySuite` in `// #region bench-concurrency`, and `runThinkingBudgetSuite` in `// #region bench-thinking`.
  - Include deterministic corpus generator (`buildTokenPaddedText`) with unique per-request nonces for `prefill` and `concurrency`, and realistic Agent system prompt + tool schema for `prefix`.
  - Support optional progress callback `onProgress` so CLI prints live `[Bench]` updates as each probe finishes.

- [ ] **Step 4: Implement `gateway/05-inference-engine-lab/renderer.ts`**
  - Render clean ASCII Batching Gantt charts (`P` / `D` / `.`), KV physical block maps (`S` / `1..4` / `.` / `X`), ITL spike bar charts, and structured console/Markdown tables.

- [ ] **Step 5: Implement `gateway/05-inference-engine-lab/index.ts`**
  - Load `.env` via `dotenv/config`, parse CLI arguments (`parseCliArgs`), resolve default local engine URL (`http://${LOCAL_ENGINE_HOST}:${LOCAL_ENGINE_PORT}/v1`), run `sim`, `bench`, or `all`, optionally persist `lab-report.json` + `lab-report.md` when `--save <dir>` is passed, and guard main entry with `isDirectRun` so importing `parseCliArgs` in tests has no side effects.

- [ ] **Step 6: Run tests, typecheck, and smoke-run offline CLI**
  - Run: `npm run typecheck && npm run test:gateway05 && npm run gateway:05 -- --mode sim`
  - Expected: All tests PASS and clean ASCII simulation output prints cleanly.

- [ ] **Step 7: Commit Task 3**
  - Commit message: `feat(gateway-05): add live benchmark suites, ASCII renderer, and CLI`

---

### Task 4: Live Local Qwen4 Verification

- [ ] **Step 1: Start local inference engine (`npm run gateway:00`) in background**
  - Wait for `/v1/models` to return HTTP 200.

- [ ] **Step 2: Run live benchmark suite against local Qwen4**
  - Run: `npm run gateway:05 -- --mode all --save /tmp/gateway05-live-report`
  - Inspect authentic numbers for all 4 live suites (`prefill`, `prefix`, `concurrency`, `thinking`) and offline simulators.
  - Also run a quick sanity probe through `gateway:04` (optional spot-check if helpful) or verify engine overhead directly.

- [ ] **Step 3: Clean up**
  - Terminate the temporary local engine daemon cleanly and remove `/tmp/gateway05-live-report`.

---

### Task 5: Author Chapter 05 Tutorial, Wire Navigation, and Full Repo Verification

**Files:**
- Create: `docs/gateway/05-inference-engine-lab/index.md`
- Modify: `docs/.vitepress/config.ts`
- Modify: `docs/00-mental-model/index.md`

- [ ] **Step 1: Write `docs/gateway/05-inference-engine-lab/index.md`**
  - Strictly follow `AGENTS.md`:
    - Opening source index (`> 对应源码：gateway/05-inference-engine-lab/`)
    - `## 在这章你会看到什么` with authentic `agent-console` terminal output from local Qwen4 live run + offline simulator ASCII visualizations + file tree
    - `## 上一章的瓶颈是什么？` (answering the Chapter 04 7.4x TTFT drop vs flat Decode speed mystery)
    - `## 核心架构与数据流` (Mermaid diagrams with quoted labels, zero HTML tags: Prefill vs Decode Roofline, PagedAttention + CoW Block Table, Static vs Continuous Batching vs PD Disaggregation)
    - `## 核心实现` using ONLY VitePress snippet inclusions (`<<< @/../gateway/05-inference-engine-lab/...#region`)
    - `## 动手运行` (offline `--mode sim`, live local engine `--mode bench`, `--suite` subsets, `--save` report)
    - `## 全栈收官：把 13 章拼回一张完整的 Agent 工程师心智地图` (end-to-end troubleshooting attribution matrix tying Part 1 Harness + Part 2 Gateway + Inference Engine together)
  - Never mention any proprietary app names or personal local paths.

- [ ] **Step 2: Update `docs/.vitepress/config.ts` and `docs/00-mental-model/index.md`**
  - Add `{ text: '05. 底层推理引擎实验室', link: '/gateway/05-inference-engine-lab/' }` to VitePress sidebar.
  - Link Chapter 05 in `docs/00-mental-model/index.md` table.

- [ ] **Step 3: Full repository verification**
  - Run `npm run typecheck`
  - Run all test suites (`test:harness04`, `test:harness05`, `test:harness06`, `test:harness07`, `test:sdk`, `test:gateway01`, `test:gateway02`, `test:gateway03`, `test:gateway-sdk`, `test:gateway04`, `test:gateway05`)
  - Run `npm run eval`
  - Run `npm run docs:build`
  - Verify `git status` is clean of temporary artifacts.

- [ ] **Step 4: Commit tutorial & navigation**
  - Commit message: `docs(gateway-05): add inference engine lab tutorial and full-stack finale`

- [ ] **Step 5: Dispatch final `code-reviewer` subagent across entire Chapter 05 implementation & docs**
  - Fix any Critical / Important findings, re-verify, and commit fixes cleanly.
