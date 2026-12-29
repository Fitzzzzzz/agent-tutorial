# 第 2 篇推理网关重构与 G1 最小透明代理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将仓库平滑重构为 `harness/` 与 `gateway/` 完全对称的双篇全栈结构、升级第 0 篇全栈架构与 ADR-0002，并实现可运行、零缓冲、支持本地 Qwen（`mlx-lm`）实测的 `gateway/01-minimal-proxy` 推理网关及其主线教程。

**Architecture:** 物理上将 `stages/` 迁至 `harness/`、`docs/01~07` 迁至 `docs/harness/01~07`，新增对称的 `gateway/01-minimal-proxy/` 与 `docs/gateway/01-minimal-proxy/`。`gateway/01-minimal-proxy` 使用零外部框架的原生 Node `http` + `fetch`，在流式转发循环旁挂载纯内存增量解析器 `SseTapParser` 提取 TTFT/TPOT/Usage，并将客户端 `res.on('close')` 级联映射到上游 `AbortController`；同时用 `AccessLogStore` 将每条请求落盘 JSONL 并暴露 `/gateway/metrics` 与 `/gateway/logs`。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:http`, `node:test`, `node:fs`, `node:crypto`), OpenAI SDK (`openai` 用于测试与 Harness 端对接), VitePress + Mermaid + `agent-console` Shiki grammar, 本地 Apple Silicon `mlx_lm.server`（OpenAI 兼容本地 Qwen 推理引擎）。零新增 npm 依赖。

---

## File Map

| 动作 | 路径 | 职责 |
| :--- | :--- | :--- |
| Move | `stages/*` → `harness/*` | 第 1 篇 Harness 客户端 7 阶段源码 |
| Move | `docs/01~07/*` → `docs/harness/01~07/*` | 第 1 篇 7 章主线教程 |
| Modify | `harness/05-memory-skills/skills.test.ts` | 修正 `stages/05-memory-skills` 路径为 `harness/05-memory-skills` |
| Modify | `package.json`, `tsconfig.json`, `.gitignore`, `.env.example` | 统一 `harness:0X` / `gateway:01` 脚本、TS 编译范围与网关配置 |
| Modify | `AGENTS.md`, `README.md`, `docs/index.md`, `docs/.vitepress/config.ts`, `docs/.vitepress/grammars/agent-console.json` | 升级双篇架构规范、侧边栏分组与 `[Gateway]` 语法高亮 |
| Modify | `docs/harness/01~07/index.md` | 更新 `<<< @/../harness/...` 源码直连路径与 `npm run harness:0X` 命令 |
| Modify | `docs/00-mental-model/index.md`, `docs/00-mental-model/architecture.md` | 升级为五层全栈 Agent 架构与双篇路线表 |
| Create | `docs/adr/0002-harness-gateway-separation.md` + update `docs/adr/index.md` | 沉淀客户端 Harness 与推理网关边界决策 |
| Create | `gateway/01-minimal-proxy/types.ts` | 配置、访问日志与汇总指标类型定义 |
| Create | `gateway/01-minimal-proxy/sse-tap.ts` + `sse-tap.test.ts` | 零缓冲 SSE 旁路解析器 + 非流式解析器 + 完整单元测试 |
| Create | `gateway/01-minimal-proxy/logger.ts` | JSONL 访问日志落盘 + 环形缓冲 + TTFT p50/p95 统计 |
| Create | `gateway/01-minimal-proxy/proxy.ts` + `proxy.test.ts` | 原生 HTTP 代理内核（零缓冲转发、级联取消、错误包装）+ 端到端测试 |
| Create | `gateway/01-minimal-proxy/index.ts` | CLI 入口（`npm run gateway:01`） |
| Create | `docs/gateway/01-minimal-proxy/index.md` | 第 2 篇第 1 章主线教程（含真实本地 Qwen 实测实录与源码直连） |

---

### Task 1: 目录对称迁移与工程配置统一

**Files:**
- Move: `stages/` → `harness/`
- Move: `docs/01-llm-and-chat` ~ `docs/07-ui-and-observability` → `docs/harness/01-llm-and-chat` ~ `docs/harness/07-ui-and-observability`
- Modify: `harness/05-memory-skills/skills.test.ts`
- Modify: `package.json`
- Modify: `tsconfig.json`
- Modify: `.gitignore`
- Modify: `.env.example`

- [ ] **Step 1: 用 `git mv` 迁移 `stages/` 与 `docs/01~07`**

```bash
git mv stages harness
mkdir -p docs/harness
git mv docs/01-llm-and-chat docs/harness/01-llm-and-chat
git mv docs/02-agent-loop docs/harness/02-agent-loop
git mv docs/03-context-and-session docs/harness/03-context-and-session
git mv docs/04-tools-and-safety docs/harness/04-tools-and-safety
git mv docs/05-memory-and-extensions docs/harness/05-memory-and-extensions
git mv docs/06-subagents docs/harness/06-subagents
git mv docs/07-ui-and-observability docs/harness/07-ui-and-observability
```

- [ ] **Step 2: 修正 `harness/05-memory-skills/skills.test.ts` 中的测试目录路径**

将第 100 行：
```ts
path.resolve(process.cwd(), 'stages/05-memory-skills/demo-skills'),
```
修改为：
```ts
path.resolve(process.cwd(), 'harness/05-memory-skills/demo-skills'),
```

- [ ] **Step 3: 更新 `tsconfig.json` 编译包含路径**

将 `include` 改为：
```json
  "include": [
    "harness/**/*.ts",
    "gateway/**/*.ts",
    "src/**/*.ts",
    "evals/**/*.ts",
    "docs/.vitepress/**/*.ts"
  ],
```

- [ ] **Step 4: 更新 `package.json` 的 `scripts` 与描述**

```json
  "scripts": {
    "docs:dev": "vitepress dev docs",
    "docs:build": "vitepress build docs",
    "docs:preview": "vitepress preview docs",
    "harness:01": "tsx harness/01-chatbot/index.ts",
    "harness:02": "tsx harness/02-mini-agent/index.ts",
    "harness:03": "tsx harness/03-session-context/index.ts",
    "harness:04": "tsx harness/04-tools-safety/index.ts",
    "test:harness04": "tsx --test harness/04-tools-safety/*.test.ts",
    "harness:05": "tsx harness/05-memory-skills/index.ts",
    "test:harness05": "tsx --test harness/05-memory-skills/*.test.ts",
    "harness:06": "tsx harness/06-subagents/index.ts",
    "test:harness06": "tsx --test harness/06-subagents/*.test.ts",
    "harness:07": "tsx harness/07-event-stream-ui/cli.ts",
    "harness:07:web": "tsx harness/07-event-stream-ui/web-server.ts",
    "test:sdk": "tsx --test src/mini-agent/*.test.ts",
    "test:harness07": "tsx --test harness/07-event-stream-ui/*.test.ts",
    "gateway:01": "tsx gateway/01-minimal-proxy/index.ts",
    "test:gateway01": "tsx --test gateway/01-minimal-proxy/*.test.ts",
    "eval": "tsx evals/offline.eval.ts",
    "eval:live": "tsx evals/live.eval.ts",
    "typecheck": "tsc --noEmit"
  }
```

- [ ] **Step 5: 更新 `.gitignore` 与 `.env.example`**

`.gitignore` 在 `.traces/` 后追加：
```text
.gateway-logs/
```

`.env.example` 更新为：
```dotenv
# 复制为 .env 后填写真实配置（支持任何 OpenAI 兼容协议服务：OpenAI / DeepSeek / 通义千问 / 本地推理网关 / mlx-lm / Ollama）
LLM_API_KEY=sk-your-api-key-here
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini

# --- 第 2 篇：本地推理网关配置（gateway/01-minimal-proxy 及后续阶段）---
# GATEWAY_HOST=127.0.0.1
# GATEWAY_PORT=3100
# GATEWAY_UPSTREAM_URL=http://127.0.0.1:8080/v1
# GATEWAY_UPSTREAM_API_KEY=
# GATEWAY_UPSTREAM_MODEL=
# GATEWAY_FORCE_MODEL=false
# GATEWAY_LOG_DIR=.gateway-logs
```

- [ ] **Step 6: 运行既有 Harness 测试与类型检查验证迁移零回归**

Run:
```bash
npm run typecheck && npm run test:harness04 && npm run test:harness05 && npm run test:harness06 && npm run test:harness07 && npm run test:sdk && npm run eval
```
Expected: 全部 PASS，退出码 0。

- [ ] **Step 7: 提交迁移 Commit**

```bash
git add -A
git commit -m "refactor: align harness/ and docs/harness/ layout with gateway/ track"
```

---

### Task 2: 同步更新第 1 篇文档引用、导航配置与工程规范文档

**Files:**
- Modify: `docs/harness/01-llm-and-chat/index.md` ~ `docs/harness/07-ui-and-observability/index.md`
- Modify: `docs/.vitepress/config.ts`
- Modify: `docs/.vitepress/grammars/agent-console.json`
- Modify: `docs/index.md`
- Modify: `README.md`
- Modify: `AGENTS.md`

- [ ] **Step 1: 批量更新 `docs/harness/01~07/index.md` 中的 `stages/` 与 `stage:0X` 引用**

将 7 篇教程中的：
- `<<< @/../stages/` → `<<< @/../harness/`
- 正文与目录树中的 `stages/0X-...` → `harness/0X-...`
- 命令示例中的 `npm run stage:0X` → `npm run harness:0X`、`test:stage0X` → `test:harness0X`
- 跨章站内链接（如有 `/01-llm-and-chat/` 等）更新为 `/harness/01-llm-and-chat/` 等，并验证无残留 `stages/` 或断裂内链。

- [ ] **Step 2: 更新 `docs/.vitepress/grammars/agent-console.json`**

在 `meta.runtime-event.agent-console` 正则标签集合中补充 `Gateway`、`Engine`，在 `meta.status-kv.agent-console` 中补充 `Upstream|TTFT|TPOT|吞吐|日志目录`，在 `comment.line.banner.agent-console` 中补充 `Gateway\\s+\\d+.*|Harness\\s+\\d+.*`。

- [ ] **Step 3: 更新 `docs/.vitepress/config.ts`**

将侧边栏 `/` 重组为三段（第 2 篇先保留占位说明或待 Task 8 挂入 `/gateway/01-minimal-proxy/`，确保此时 `docs:build` 零死链）：
- `第 0 篇：认知与架构`（`/00-mental-model/`、`/00-mental-model/architecture`）
- `第 1 篇：Harness 客户端渐进实战`（`/harness/01-llm-and-chat/` ~ `/harness/07-ui-and-observability/`）
- `/adr/` 侧边栏预留或同步在 Task 3 挂载 `0002`。

- [ ] **Step 4: 更新 `docs/index.md`、`README.md`、`AGENTS.md`**

- `docs/index.md`：更新首页副标题、features（体现客户端 Harness + 推理网关全栈双篇演进）及第二按钮链接为 `/harness/01-llm-and-chat/`。
- `README.md`：更新目录树与快速开始命令（`npm run harness:01`、`npm run gateway:01`）。
- `AGENTS.md`：更新目录边界表（`harness/`、`gateway/`、`src/mini-agent/`、`src/gateway/`、`docs/harness/`、`docs/gateway/`）与 Commit 前缀规范（`feat(harness-0X):`、`feat(gateway-0X):`）。

- [ ] **Step 5: 构建 VitePress 验证零报错与零死链**

Run:
```bash
npm run docs:build
```
Expected: `build complete`，无 missing snippet、无 dead link 错误。

- [ ] **Step 6: 提交文档同步 Commit**

```bash
git add docs/harness docs/.vitepress docs/index.md README.md AGENTS.md
git commit -m "docs: update harness tutorial links, VitePress sidebar, and repo guidelines"
```

---

### Task 3: 升级第 0 篇全栈架构并沉淀 ADR-0002

**Files:**
- Modify: `docs/00-mental-model/index.md`
- Modify: `docs/00-mental-model/architecture.md`
- Create: `docs/adr/0002-harness-gateway-separation.md`
- Modify: `docs/adr/index.md`
- Modify: `docs/.vitepress/config.ts`

- [ ] **Step 1: 更新 `docs/00-mental-model/index.md`**

补充「第 4 个关键认知边界：客户端 Harness 不是完整系统，生产级 Agent 还需要服务端推理网关与推理引擎」，清晰区分：
- **客户端 Harness**：Agent Loop、上下文工程、工具沙箱、记忆/Skills、子 Agent、UI 事件流与客户端 Trace/Eval
- **服务端推理网关**：统一 OpenAI 协议入口、零缓冲 SSE 透传与 TTFT/TPOT 观测、多上游路由与熔断容灾、虚拟 Key 鉴权与 RPM/TPM 限流、预算计费、Prompt Cache 亲和与安全护栏
- **底层推理引擎**：本地 `mlx-lm` / Ollama / vLLM 等（Chat Template、Prefill/Decode、KV Cache / Prefix Cache、Continuous Batching）

并将路线总表拆为两张并列表格：
- **第 1 篇：Harness 客户端渐进实战（`harness/01` ~ `harness/07`）**
- **第 2 篇：推理网关渐进实战（`gateway/01` ~ `gateway/05`）**

- [ ] **Step 2: 更新 `docs/00-mental-model/architecture.md`**

将原四层架构 Mermaid 图升级为 **五层全栈架构图**（`UI ↔ 客户端 Harness ↔ 推理网关 ↔ 推理引擎 ↔ 模型权重`），增加「Harness vs 推理网关 vs 推理引擎 职责边界矩阵表」与双端协议解耦说明（客户端只需修改 `LLM_BASE_URL` 即可从直连模型无缝切换至本地推理网关）。

- [ ] **Step 3: 编写 `docs/adr/0002-harness-gateway-separation.md` 并更新索引与侧边栏**

记录背景、决策（客户端 Harness 与服务端推理网关物理解耦、对外与对上统一沿用 OpenAI 兼容协议、以本地开源推理引擎运行 Qwen 模型完成全栈闭环验证）及影响与取舍。同步更新 `docs/adr/index.md` 与 `docs/.vitepress/config.ts` 的 `/adr/` 侧边栏。

- [ ] **Step 4: 验证 VitePress 构建**

Run:
```bash
npm run docs:build
```
Expected: 构建成功。

- [ ] **Step 5: 提交第 0 篇升级与 ADR-0002**

```bash
git add docs/00-mental-model docs/adr docs/.vitepress/config.ts
git commit -m "docs: upgrade Part 0 to full-stack Harness + Gateway architecture and add ADR-0002"
```

---

### Task 4: 实现 `gateway/01-minimal-proxy/types.ts` 与 `sse-tap.ts`（TDD）

**Files:**
- Create: `gateway/01-minimal-proxy/types.ts`
- Create: `gateway/01-minimal-proxy/sse-tap.test.ts`
- Create: `gateway/01-minimal-proxy/sse-tap.ts`

- [ ] **Step 1: 创建 `gateway/01-minimal-proxy/types.ts`**

```ts
// #region gateway-types
export interface GatewayConfig {
  host: string;
  port: number;
  upstreamUrl: string;
  upstreamApiKey?: string;
  defaultUpstreamModel?: string;
  forceUpstreamModel?: boolean;
  requestTimeoutMs: number;
  maxBodyBytes: number;
  logDir?: string;
}

export type RequestOutcome =
  | 'ok'
  | 'upstream_error'
  | 'client_aborted'
  | 'timeout'
  | 'bad_request';

export interface TokenUsageSnapshot {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
}

export interface GatewayRequestLog {
  requestId: string;
  timestamp: string;
  method: string;
  path: string;
  clientModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: RequestOutcome;
  ttftMs: number | null;
  totalMs: number;
  tpotMs: number | null;
  tokensPerSec: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  toolCallCount: number;
  finishReason: string | null;
  errorMessage?: string;
}

export interface GatewayMetricsSummary {
  totalRequests: number;
  okRequests: number;
  errorRequests: number;
  abortedRequests: number;
  streamRequests: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  avgTokensPerSec: number | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
}
// #endregion gateway-types
```

- [ ] **Step 2: 编写失败单元测试 `gateway/01-minimal-proxy/sse-tap.test.ts`**

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SseTapParser,
  computeLatencyMetrics,
  parseNonStreamResponse,
} from './sse-tap.js';

describe('SseTapParser', () => {
  it('handles split UTF-8 multibyte chars and split SSE lines across chunks', () => {
    let clock = 1000;
    const tap = new SseTapParser(clock, () => clock);

    const payload =
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"你好，网关"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"！"},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":6,"total_tokens":26,"prompt_tokens_details":{"cached_tokens":12}}}\n\n' +
      'data: [DONE]\n\n';
    const bytes = new TextEncoder().encode(payload);

    // 刻意在中文 UTF-8 字节中间切分 chunk
    const split1 = payload.indexOf('好') + 1;
    const rawPrefix = new TextEncoder().encode(payload.slice(0, split1));
    const cutPoint = rawPrefix.length - 1; // 切在 3 字节汉字中间

    clock = 1050;
    tap.feed(bytes.subarray(0, cutPoint));
    assert.equal(tap.getSnapshot().firstTokenAt, null);

    clock = 1120;
    tap.feed(bytes.subarray(cutPoint));
    tap.flush();

    const snap = tap.getSnapshot();
    assert.equal(snap.firstTokenAt, 1120);
    assert.equal(snap.done, true);
    assert.equal(snap.finishReason, 'stop');
    assert.equal(snap.usage.promptTokens, 20);
    assert.equal(snap.usage.completionTokens, 6);
    assert.equal(snap.usage.totalTokens, 26);
    assert.equal(snap.usage.cachedTokens, 12);
    assert.equal(snap.contentChars, '你好，网关！'.length);
  });

  it('records TTFT on reasoning_content and tracks tool_calls indices', () => {
    let clock = 2000;
    const tap = new SseTapParser(clock, () => clock);
    const enc = new TextEncoder();

    clock = 2080;
    tap.feed(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"先思考"}}]}\r\n\r\n'));

    clock = 2150;
    tap.feed(
      enc.encode(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\""}}]}}]}\r\n\r\n',
      ),
    );
    tap.feed(
      enc.encode(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"a.txt\\"}"}},{"index":1,"id":"call_2","function":{"name":"list_dir","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\r\n\r\n',
      ),
    );
    tap.flush();

    const snap = tap.getSnapshot();
    assert.equal(snap.firstTokenAt, 2080);
    assert.equal(snap.toolCallCount, 2);
    assert.equal(snap.finishReason, 'tool_calls');
  });

  it('ignores SSE comments and malformed JSON lines without throwing', () => {
    const tap = new SseTapParser(0, () => 42);
    const enc = new TextEncoder();

    tap.feed(enc.encode(': keep-alive\n\ndata: {not-valid-json}\n\ndata: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
    tap.flush();

    const snap = tap.getSnapshot();
    assert.equal(snap.firstTokenAt, 42);
    assert.equal(snap.contentChars, 2);
  });

  it('computes TTFT, TPOT, and tokensPerSec accurately', () => {
    const metrics = computeLatencyMetrics({
      stream: true,
      startedAt: 1000,
      endedAt: 2100,
      firstTokenAt: 1100,
      completionTokens: 21,
      hasOutput: true,
    });
    assert.equal(metrics.totalMs, 1100);
    assert.equal(metrics.ttftMs, 100);
    assert.equal(metrics.tpotMs, 50); // (1100 - 100) / (21 - 1)
    assert.equal(metrics.tokensPerSec, 21); // 21 / 1.0s
  });

  it('parses non-streaming OpenAI JSON response cleanly', () => {
    const parsed = parseNonStreamResponse(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'hello world' },
          },
        ],
        usage: {
          prompt_tokens: 15,
          completion_tokens: 4,
          total_tokens: 19,
          prompt_tokens_details: { cached_tokens: 5 },
        },
      }),
    );
    assert.equal(parsed.hasOutput, true);
    assert.equal(parsed.finishReason, 'stop');
    assert.equal(parsed.toolCallCount, 0);
    assert.equal(parsed.usage.promptTokens, 15);
    assert.equal(parsed.usage.completionTokens, 4);
    assert.equal(parsed.usage.cachedTokens, 5);
  });
});
```

- [ ] **Step 3: 运行测试确认红灯失败**

Run: `tsx --test gateway/01-minimal-proxy/sse-tap.test.ts`
Expected: FAIL（`Cannot find module './sse-tap.js'`）

- [ ] **Step 4: 实现 `gateway/01-minimal-proxy/sse-tap.ts`**

```ts
import type { TokenUsageSnapshot } from './types.js';

export interface SseTapSnapshot {
  startedAt: number;
  firstTokenAt: number | null;
  done: boolean;
  usage: TokenUsageSnapshot;
  toolCallCount: number;
  finishReason: string | null;
  contentChars: number;
}

export interface NonStreamParsed {
  hasOutput: boolean;
  usage: TokenUsageSnapshot;
  toolCallCount: number;
  finishReason: string | null;
}

interface RawUsage {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
  prompt_tokens_details?: {
    cached_tokens?: unknown;
  };
}

function toNumberOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function extractUsage(raw: RawUsage | undefined): TokenUsageSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const promptTokens = toNumberOrNull(raw.prompt_tokens);
  const completionTokens = toNumberOrNull(raw.completion_tokens);
  const totalTokens = toNumberOrNull(raw.total_tokens);
  const cachedTokens = toNumberOrNull(raw.prompt_tokens_details?.cached_tokens);
  if (
    promptTokens === null &&
    completionTokens === null &&
    totalTokens === null &&
    cachedTokens === null
  ) {
    return null;
  }
  return { promptTokens, completionTokens, totalTokens, cachedTokens };
}

// #region sse-tap-parser
export class SseTapParser {
  private readonly decoder = new TextDecoder('utf-8');
  private readonly now: () => number;
  private readonly startedAt: number;
  private lineBuffer = '';
  private firstTokenAt: number | null = null;
  private done = false;
  private usage: TokenUsageSnapshot = {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
  };
  private readonly toolCallIndices = new Set<number>();
  private finishReason: string | null = null;
  private contentChars = 0;

  constructor(startedAt: number, now: () => number = () => Date.now()) {
    this.startedAt = startedAt;
    this.now = now;
  }

  /**
   * 旁路喂入上游原始字节分片：不修改原数据、不抛解析异常、绝不阻塞主转发路径。
   */
  feed(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    this.consumeText(text);
  }

  flush(): void {
    const tail = this.decoder.decode();
    if (tail) this.consumeText(tail);
    if (this.lineBuffer.trim()) {
      this.processLine(this.lineBuffer);
      this.lineBuffer = '';
    }
  }

  private consumeText(text: string): void {
    this.lineBuffer += text;
    let nlIndex = this.lineBuffer.indexOf('\n');
    while (nlIndex !== -1) {
      const line = this.lineBuffer.slice(0, nlIndex).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(nlIndex + 1);
      this.processLine(line);
      nlIndex = this.lineBuffer.indexOf('\n');
    }
  }

  private processLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) return;
    if (!trimmed.startsWith('data:')) return;

    const payload = trimmed.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') {
      this.done = true;
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      // 旁路解析遇到脏 JSON 直接忽略，绝不破坏客户端流
      return;
    }

    const usage = extractUsage(parsed.usage as RawUsage | undefined);
    if (usage) {
      this.usage = usage;
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    if (!firstChoice || typeof firstChoice !== 'object') return;

    if (typeof firstChoice.finish_reason === 'string' && firstChoice.finish_reason) {
      this.finishReason = firstChoice.finish_reason;
    }

    const delta = firstChoice.delta as Record<string, unknown> | undefined;
    if (!delta || typeof delta !== 'object') return;

    let producedToken = false;

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this.contentChars += delta.content.length;
      producedToken = true;
    }

    const reasoning =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';
    if (reasoning.length > 0) {
      producedToken = true;
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      for (const tc of delta.tool_calls) {
        if (tc && typeof tc === 'object') {
          const item = tc as Record<string, unknown>;
          const idx = typeof item.index === 'number' ? item.index : this.toolCallIndices.size;
          this.toolCallIndices.add(idx);
          const fn = item.function as Record<string, unknown> | undefined;
          if (
            typeof item.id === 'string' ||
            (typeof fn?.name === 'string' && fn.name.length > 0) ||
            (typeof fn?.arguments === 'string' && fn.arguments.length > 0)
          ) {
            producedToken = true;
          }
        }
      }
    }

    if (producedToken && this.firstTokenAt === null) {
      this.firstTokenAt = this.now();
    }
  }

  getSnapshot(): SseTapSnapshot {
    return {
      startedAt: this.startedAt,
      firstTokenAt: this.firstTokenAt,
      done: this.done,
      usage: { ...this.usage },
      toolCallCount: this.toolCallIndices.size,
      finishReason: this.finishReason,
      contentChars: this.contentChars,
    };
  }
}
// #endregion sse-tap-parser

export function parseNonStreamResponse(bodyText: string): NonStreamParsed {
  const empty: NonStreamParsed = {
    hasOutput: false,
    usage: {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cachedTokens: null,
    },
    toolCallCount: 0,
    finishReason: null,
  };

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    return empty;
  }

  const usage = extractUsage(parsed.usage as RawUsage | undefined) ?? empty.usage;
  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const firstChoice = choices[0] as Record<string, unknown> | undefined;
  if (!firstChoice || typeof firstChoice !== 'object') {
    return { ...empty, usage };
  }

  const finishReason =
    typeof firstChoice.finish_reason === 'string' ? firstChoice.finish_reason : null;
  const message = firstChoice.message as Record<string, unknown> | undefined;
  const content = typeof message?.content === 'string' ? message.content : '';
  const reasoning =
    typeof message?.reasoning_content === 'string' ? message.reasoning_content : '';
  const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];

  return {
    hasOutput: content.length > 0 || reasoning.length > 0 || toolCalls.length > 0,
    usage,
    toolCallCount: toolCalls.length,
    finishReason,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeLatencyMetrics(params: {
  stream: boolean;
  startedAt: number;
  endedAt: number;
  firstTokenAt: number | null;
  completionTokens: number | null;
  hasOutput: boolean;
}): { totalMs: number; ttftMs: number | null; tpotMs: number | null; tokensPerSec: number | null } {
  const totalMs = Math.max(0, params.endedAt - params.startedAt);
  const ttftMs = params.stream
    ? params.firstTokenAt !== null
      ? Math.max(0, params.firstTokenAt - params.startedAt)
      : null
    : params.hasOutput
      ? totalMs
      : null;

  let tpotMs: number | null = null;
  if (
    params.stream &&
    ttftMs !== null &&
    params.completionTokens !== null &&
    params.completionTokens > 1 &&
    totalMs > ttftMs
  ) {
    tpotMs = round2((totalMs - ttftMs) / (params.completionTokens - 1));
  }

  let tokensPerSec: number | null = null;
  if (params.completionTokens !== null && params.completionTokens > 0) {
    const decodeMs =
      params.stream && ttftMs !== null && totalMs > ttftMs ? totalMs - ttftMs : totalMs;
    if (decodeMs > 0) {
      tokensPerSec = round2(params.completionTokens / (decodeMs / 1000));
    }
  }

  return { totalMs, ttftMs, tpotMs, tokensPerSec };
}
```

- [ ] **Step 5: 运行单元测试确认绿灯**

Run: `tsx --test gateway/01-minimal-proxy/sse-tap.test.ts && npm run typecheck`
Expected: 5/5 PASS，`typecheck` 零错误。

- [ ] **Step 6: 提交 Commit**

```bash
git add gateway/01-minimal-proxy/types.ts gateway/01-minimal-proxy/sse-tap.ts gateway/01-minimal-proxy/sse-tap.test.ts
git commit -m "feat(gateway-01): add gateway types and zero-buffer SSE tap parser"
```

---

### Task 5: 实现 `logger.ts` 与 `proxy.ts` 代理内核（TDD）

**Files:**
- Create: `gateway/01-minimal-proxy/logger.ts`
- Create: `gateway/01-minimal-proxy/proxy.test.ts`
- Create: `gateway/01-minimal-proxy/proxy.ts`

- [ ] **Step 1: 创建 `gateway/01-minimal-proxy/logger.ts`**

```ts
import fs from 'node:fs';
import path from 'node:path';
import type { GatewayMetricsSummary, GatewayRequestLog } from './types.js';

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

// #region access-log-store
export class AccessLogStore {
  private readonly maxBufferSize: number;
  private readonly logFilePath: string | null;
  private readonly onLog?: (entry: GatewayRequestLog) => void;
  private readonly ring: GatewayRequestLog[] = [];
  private readonly ttftSamples: number[] = [];
  private readonly tpsSamples: number[] = [];

  private totalRequests = 0;
  private okRequests = 0;
  private errorRequests = 0;
  private abortedRequests = 0;
  private streamRequests = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  private totalCachedTokens = 0;

  constructor(options?: {
    logDir?: string;
    maxBufferSize?: number;
    onLog?: (entry: GatewayRequestLog) => void;
  }) {
    this.maxBufferSize = options?.maxBufferSize ?? 200;
    this.onLog = options?.onLog;

    if (options?.logDir) {
      fs.mkdirSync(options.logDir, { recursive: true });
      this.logFilePath = path.join(options.logDir, 'access.jsonl');
    } else {
      this.logFilePath = null;
    }
  }

  record(entry: GatewayRequestLog): void {
    this.totalRequests += 1;
    if (entry.outcome === 'ok') this.okRequests += 1;
    else if (entry.outcome === 'client_aborted') this.abortedRequests += 1;
    else this.errorRequests += 1;

    if (entry.stream) this.streamRequests += 1;
    if (entry.promptTokens !== null) this.totalPromptTokens += entry.promptTokens;
    if (entry.completionTokens !== null) this.totalCompletionTokens += entry.completionTokens;
    if (entry.cachedTokens !== null) this.totalCachedTokens += entry.cachedTokens;

    if (entry.ttftMs !== null) {
      this.ttftSamples.push(entry.ttftMs);
      if (this.ttftSamples.length > 1000) this.ttftSamples.shift();
    }
    if (entry.tokensPerSec !== null) {
      this.tpsSamples.push(entry.tokensPerSec);
      if (this.tpsSamples.length > 1000) this.tpsSamples.shift();
    }

    this.ring.push(entry);
    if (this.ring.length > this.maxBufferSize) {
      this.ring.shift();
    }

    if (this.logFilePath) {
      fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf-8');
    }

    this.onLog?.(entry);
  }

  getRecent(limit = 20): GatewayRequestLog[] {
    const safeLimit = Math.min(Math.max(1, limit), this.maxBufferSize);
    return this.ring.slice(-safeLimit).reverse();
  }

  getSummary(): GatewayMetricsSummary {
    const sortedTtft = [...this.ttftSamples].sort((a, b) => a - b);
    const avgTps =
      this.tpsSamples.length > 0
        ? Math.round(
            (this.tpsSamples.reduce((sum, n) => sum + n, 0) / this.tpsSamples.length) * 100,
          ) / 100
        : null;

    return {
      totalRequests: this.totalRequests,
      okRequests: this.okRequests,
      errorRequests: this.errorRequests,
      abortedRequests: this.abortedRequests,
      streamRequests: this.streamRequests,
      ttftP50Ms: percentile(sortedTtft, 50),
      ttftP95Ms: percentile(sortedTtft, 95),
      avgTokensPerSec: avgTps,
      totalPromptTokens: this.totalPromptTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      totalCachedTokens: this.totalCachedTokens,
    };
  }
}
// #endregion access-log-store
```

- [ ] **Step 2: 编写端到端失败集成测试 `gateway/01-minimal-proxy/proxy.test.ts`**

覆盖 6 个核心场景：
1. **零缓冲证明**：Mock 上游发完第 1 个 chunk 后挂起等待 Promise 放行；客户端必须收到第 1 个 chunk 才放行第 2 个 chunk（若代理缓冲整包会直接死锁）。
2. **真实 `openai` SDK 兼容测试（流式 + 非流式）**：用 `new OpenAI({ apiKey: 'dummy', baseURL })` 验证自动注入 `include_usage`、Usage/TTFT/TPOT 统计与 `.gateway-logs/access.jsonl` 落盘。
3. **客户端中途断连级联取消**：客户端收到首包后 `controller.abort()`，断言 Mock 上游端立刻收到 `close` 中断且日志记录 `outcome: 'client_aborted'`。
4. **上游 500 透传与上游不可达 502**。
5. **请求体非法 JSON 返回 400**。
6. **`/health`、`/v1/models`、`/gateway/metrics`、`/gateway/logs` 端点契约**。

```ts
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { createMinimalProxyServer } from './proxy.js';
import { AccessLogStore } from './logger.js';

function startServer(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

function stopServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('createMinimalProxyServer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-01-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('forwards SSE chunks with zero buffering before upstream completes', async () => {
    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((r) => {
      releaseSecondChunk = r;
    });
    let seenIncludeUsage = false;

    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions') {
        const reqChunks: Buffer[] = [];
        for await (const c of req) reqChunks.push(c as Buffer);
        const reqBody = JSON.parse(Buffer.concat(reqChunks).toString('utf-8')) as {
          stream_options?: { include_usage?: boolean };
        };
        seenIncludeUsage = reqBody.stream_options?.include_usage === true;

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"role":"assistant","content":"第一段"}}]}\n\n',
        );
        // 刻意挂起，只有客户端真正收到“第一段”后才会放行
        await secondChunkGate;
        res.write(
          'data: {"id":"cmpl-1","object":"chat.completion.chunk","created":1,"model":"qwen-local","choices":[{"index":0,"delta":{"content":"第二段"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const logStore = new AccessLogStore({ logDir: tmpDir });
    const proxy = createMinimalProxyServer(
      {
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `${upstreamBase}/v1`,
        requestTimeoutMs: 10_000,
        maxBodyBytes: 1024 * 1024,
        logDir: tmpDir,
      },
      { logStore },
    );
    const proxyBase = await startServer(proxy);

    try {
      const client = new OpenAI({ apiKey: 'local-test', baseURL: `${proxyBase}/v1` });
      const stream = await client.chat.completions.create({
        model: 'qwen-local',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      });

      const chunks: string[] = [];
      for await (const part of stream) {
        const text = part.choices[0]?.delta?.content ?? '';
        if (text) {
          chunks.push(text);
          if (chunks.length === 1) {
            releaseSecondChunk();
          }
        }
      }

      assert.equal(chunks.join(''), '第一段第二段');
      assert.equal(seenIncludeUsage, true);
      const logs = logStore.getRecent(5);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].outcome, 'ok');
      assert.equal(logs[0].stream, true);
      assert.equal(logs[0].promptTokens, 10);
      assert.equal(logs[0].completionTokens, 8);
      assert.notEqual(logs[0].ttftMs, null);

      const jsonlLines = fs
        .readFileSync(path.join(tmpDir, 'access.jsonl'), 'utf-8')
        .trim()
        .split('\n');
      assert.equal(jsonlLines.length, 1);
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('injects stream_options.include_usage and supports non-stream + observability endpoints', async () => {
    let seenStreamOptions: unknown = null;

    const mockUpstream = http.createServer(async (req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'qwen-local', object: 'model' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
        seenStreamOptions = body.stream_options ?? null;

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'cmpl-2',
            object: 'chat.completion',
            created: 1,
            model: 'qwen-local',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '非流式回复' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const proxy = createMinimalProxyServer({
      host: '127.0.0.1',
      port: 0,
      upstreamUrl: `${upstreamBase}/v1`,
      requestTimeoutMs: 10_000,
      maxBodyBytes: 1024 * 1024,
    });
    const proxyBase = await startServer(proxy);

    try {
      const health = await fetch(`${proxyBase}/health`).then((r) => r.json());
      assert.equal(health.status, 'ok');

      const models = await fetch(`${proxyBase}/v1/models`).then((r) => r.json());
      assert.equal(models.data[0].id, 'qwen-local');

      const client = new OpenAI({ apiKey: 'test', baseURL: `${proxyBase}/v1` });
      const resp = await client.chat.completions.create({
        model: 'qwen-local',
        messages: [{ role: 'user', content: 'ping' }],
      });
      assert.equal(resp.choices[0].message.content, '非流式回复');
      assert.equal(seenStreamOptions, null); // 非流式不注入 stream_options

      const metrics = await fetch(`${proxyBase}/gateway/metrics`).then((r) => r.json());
      assert.equal(metrics.totalRequests, 1);
      assert.equal(metrics.okRequests, 1);
      assert.equal(metrics.totalCompletionTokens, 5);

      const recentLogs = await fetch(`${proxyBase}/gateway/logs?limit=5`).then((r) => r.json());
      assert.equal(recentLogs.logs.length, 1);
      assert.equal(recentLogs.logs[0].clientModel, 'qwen-local');
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('cascades client disconnect to abort upstream generation', async () => {
    let upstreamAbortedResolve!: () => void;
    const upstreamAborted = new Promise<void>((r) => {
      upstreamAbortedResolve = r;
    });

    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"start"}}]}\n\n');
        req.on('close', () => {
          if (!res.writableEnded) upstreamAbortedResolve();
        });
        res.on('close', () => {
          if (!res.writableEnded) upstreamAbortedResolve();
        });
        return;
      }
      res.writeHead(404).end();
    });

    const upstreamBase = await startServer(mockUpstream);
    const logStore = new AccessLogStore();
    const proxy = createMinimalProxyServer(
      {
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `${upstreamBase}/v1`,
        requestTimeoutMs: 10_000,
        maxBodyBytes: 1024 * 1024,
      },
      { logStore },
    );
    const proxyBase = await startServer(proxy);

    try {
      const ac = new AbortController();
      const res = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-local',
          stream: true,
          messages: [{ role: 'user', content: 'write a very long story' }],
        }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);

      // 客户端中途断开，应立刻级联取消上游
      ac.abort();
      await Promise.race([
        upstreamAborted,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('upstream was not aborted in time')), 2000),
        ),
      ]);

      // 等日志落账
      await new Promise((r) => setTimeout(r, 50));
      const logs = logStore.getRecent(5);
      assert.equal(logs[0].outcome, 'client_aborted');
    } finally {
      await stopServer(proxy);
      await stopServer(mockUpstream);
    }
  });

  it('handles 400 malformed JSON, 500 upstream errors, and 502 unreachable upstream', async () => {
    const mockUpstream = http.createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'upstream boom', type: 'server_error' } }));
    });
    const upstreamBase = await startServer(mockUpstream);
    const proxy = createMinimalProxyServer({
      host: '127.0.0.1',
      port: 0,
      upstreamUrl: `${upstreamBase}/v1`,
      requestTimeoutMs: 5_000,
      maxBodyBytes: 1024 * 1024,
    });
    const proxyBase = await startServer(proxy);

    try {
      // 400 非法 JSON
      const badRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      });
      assert.equal(badRes.status, 400);

      // 500 上游错误原样透传
      const errRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(errRes.status, 500);
      const errJson = (await errRes.json()) as { error: { message: string } };
      assert.equal(errJson.error.message, 'upstream boom');

      // 停掉上游触发 502
      await stopServer(mockUpstream);
      const downRes = await fetch(`${proxyBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(downRes.status, 502);
    } finally {
      await stopServer(proxy);
    }
  });
});
```

- [ ] **Step 3: 运行测试确认红灯失败**

Run: `tsx --test gateway/01-minimal-proxy/proxy.test.ts`
Expected: FAIL（`Cannot find module './proxy.js'`）

- [ ] **Step 4: 实现 `gateway/01-minimal-proxy/proxy.ts`**

```ts
import http from 'node:http';
import crypto from 'node:crypto';
import type { GatewayConfig, GatewayRequestLog } from './types.js';
import {
  SseTapParser,
  computeLatencyMetrics,
  parseNonStreamResponse,
} from './sse-tap.js';
import { AccessLogStore } from './logger.js';

export interface ProxyDeps {
  logStore?: AccessLogStore;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds limit of ${limit} bytes`);
  }
}

function sendOpenAIError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  type: string,
  requestId: string,
): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': requestId,
  });
  res.end(
    JSON.stringify({
      error: {
        message,
        type,
        code: null,
      },
    }),
  );
}

async function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function generateRequestId(req: http.IncomingMessage): string {
  const incoming = req.headers['x-request-id'];
  if (typeof incoming === 'string' && incoming.trim().length > 0 && incoming.length <= 128) {
    return incoming.trim();
  }
  return `gwreq-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function buildUpstreamHeaders(
  req: http.IncomingMessage,
  config: GatewayConfig,
  requestId: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-request-id': requestId,
  };
  if (config.upstreamApiKey) {
    headers.authorization = `Bearer ${config.upstreamApiKey}`;
  } else if (typeof req.headers.authorization === 'string' && req.headers.authorization) {
    headers.authorization = req.headers.authorization;
  }
  return headers;
}

async function writeChunkWithBackpressure(
  res: http.ServerResponse,
  chunk: Uint8Array,
): Promise<boolean> {
  if (res.writableEnded || res.destroyed) return false;
  const ok = res.write(chunk);
  if (ok) return true;
  return new Promise<boolean>((resolve) => {
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
    };
    res.on('drain', onDrain);
    res.on('close', onClose);
  });
}

// #region minimal-proxy-server
export function createMinimalProxyServer(
  rawConfig: GatewayConfig,
  deps: ProxyDeps = {},
): http.Server {
  const config: GatewayConfig = {
    ...rawConfig,
    upstreamUrl: rawConfig.upstreamUrl.replace(/\/+$/, ''),
  };
  const logStore = deps.logStore ?? new AccessLogStore({ logDir: config.logDir });
  const fetchFn = deps.fetchFn ?? fetch;
  const nowFn = deps.nowFn ?? (() => Date.now());

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname;
    const requestId = generateRequestId(req);

    // 1. 网关健康检查与只读观测端点
    if (method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', upstream: config.upstreamUrl }));
      return;
    }

    if (method === 'GET' && pathname === '/gateway/metrics') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(logStore.getSummary(), null, 2));
      return;
    }

    if (method === 'GET' && pathname === '/gateway/logs') {
      const limitParam = Number(url.searchParams.get('limit') ?? '20');
      const limit = Number.isFinite(limitParam) ? limitParam : 20;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ logs: logStore.getRecent(limit) }, null, 2));
      return;
    }

    // 2. OpenAI 兼容模型列表透传
    if (method === 'GET' && pathname === '/v1/models') {
      try {
        const upstreamRes = await fetchFn(`${config.upstreamUrl}/models`, {
          headers: buildUpstreamHeaders(req, config, requestId),
          signal: AbortSignal.timeout(10_000),
        });
        if (upstreamRes.ok) {
          const text = await upstreamRes.text();
          res.writeHead(200, {
            'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
            'x-request-id': requestId,
          });
          res.end(text);
          return;
        }
      } catch {
        // 下方尝试用 defaultUpstreamModel 兜底
      }
      if (config.defaultUpstreamModel) {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'x-request-id': requestId,
        });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: config.defaultUpstreamModel, object: 'model', owned_by: 'local' }],
          }),
        );
        return;
      }
      sendOpenAIError(res, 502, 'Failed to query upstream /models', 'gateway_error', requestId);
      return;
    }

    // 3. 核心 OpenAI Chat Completions 零缓冲透明代理
    if (method === 'POST' && pathname === '/v1/chat/completions') {
      await handleChatCompletions(req, res, { config, logStore, fetchFn, nowFn, requestId });
      return;
    }

    sendOpenAIError(
      res,
      404,
      `Route ${method} ${pathname} not found`,
      'invalid_request_error',
      requestId,
    );
  });

  return server;
}

async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: {
    config: GatewayConfig;
    logStore: AccessLogStore;
    fetchFn: typeof fetch;
    nowFn: () => number;
    requestId: string;
  },
): Promise<void> {
  const { config, logStore, fetchFn, nowFn, requestId } = ctx;
  const startedAt = nowFn();
  const timestamp = new Date(startedAt).toISOString();

  let rawBody: string;
  try {
    rawBody = await readRequestBody(req, config.maxBodyBytes);
  } catch (err) {
    const status = err instanceof BodyTooLargeError ? 413 : 400;
    const message = err instanceof Error ? err.message : 'Failed to read request body';
    sendOpenAIError(res, status, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: '',
        upstreamModel: '',
        stream: false,
        statusCode: status,
        outcome: 'bad_request',
        totalMs: Math.max(0, nowFn() - startedAt),
        errorMessage: message,
      }),
    );
    return;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON request body';
    sendOpenAIError(res, 400, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: '',
        upstreamModel: '',
        stream: false,
        statusCode: 400,
        outcome: 'bad_request',
        totalMs: Math.max(0, nowFn() - startedAt),
        errorMessage: message,
      }),
    );
    return;
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    const message = '"messages" must be a non-empty array';
    sendOpenAIError(res, 400, message, 'invalid_request_error', requestId);
    logStore.record(
      buildBaseLog({
        requestId,
        timestamp,
        clientModel: typeof body.model === 'string' ? body.model : '',
        upstreamModel: '',
        stream: Boolean(body.stream),
        statusCode: 400,
        outcome: 'bad_request',
        totalMs: Math.max(0, nowFn() - startedAt),
        errorMessage: message,
      }),
    );
    return;
  }

  const clientModel = typeof body.model === 'string' ? body.model : '';
  const upstreamModel =
    config.forceUpstreamModel && config.defaultUpstreamModel
      ? config.defaultUpstreamModel
      : clientModel || config.defaultUpstreamModel || '';
  const isStream = body.stream === true;

  const forwardedBody: Record<string, unknown> = {
    ...body,
    ...(upstreamModel ? { model: upstreamModel } : {}),
  };

  // 流式请求默认补齐 include_usage，便于网关统计真实 Token 消耗
  if (isStream && forwardedBody.stream_options === undefined) {
    forwardedBody.stream_options = { include_usage: true };
  }

  // 客户端断连 + 请求超时双源级联取消上游推理
  const upstreamAbort = new AbortController();
  let clientAborted = false;
  let timedOut = false;

  const onClientClose = () => {
    if (!res.writableEnded) {
      clientAborted = true;
      upstreamAbort.abort(new Error('client_aborted'));
    }
  };
  res.on('close', onClientClose);

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    upstreamAbort.abort(new Error('gateway_timeout'));
  }, config.requestTimeoutMs);

  const tap = new SseTapParser(startedAt, nowFn);
  let statusCode = 502;

  try {
    const upstreamRes = await fetchFn(`${config.upstreamUrl}/chat/completions`, {
      method: 'POST',
      headers: buildUpstreamHeaders(req, config, requestId),
      body: JSON.stringify(forwardedBody),
      signal: upstreamAbort.signal,
    });
    statusCode = upstreamRes.status;

    // 上游返回 4xx / 5xx：原样透传错误体
    if (!upstreamRes.ok) {
      const errorBody = await upstreamRes.text();
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(upstreamRes.status, {
          'content-type':
            upstreamRes.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'x-request-id': requestId,
        });
        res.end(errorBody);
      }
      logStore.record(
        buildBaseLog({
          requestId,
          timestamp,
          clientModel,
          upstreamModel,
          stream: isStream,
          statusCode: upstreamRes.status,
          outcome: 'upstream_error',
          totalMs: Math.max(0, nowFn() - startedAt),
          errorMessage: errorBody.slice(0, 300),
        }),
      );
      return;
    }

    const contentType = upstreamRes.headers.get('content-type') ?? '';
    const isSseResponse = isStream && contentType.includes('text/event-stream') && upstreamRes.body;

    if (isSseResponse) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-request-id': requestId,
      });
      res.flushHeaders();

      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          // 先转发、再旁路解析：保证零缓冲直通客户端
          const wrote = await writeChunkWithBackpressure(res, value);
          tap.feed(value);
          if (!wrote) {
            clientAborted = true;
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }

      tap.flush();
      if (!res.writableEnded) res.end();

      const snap = tap.getSnapshot();
      const metrics = computeLatencyMetrics({
        stream: true,
        startedAt,
        endedAt: nowFn(),
        firstTokenAt: snap.firstTokenAt,
        completionTokens: snap.usage.completionTokens,
        hasOutput: snap.firstTokenAt !== null,
      });

      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: true,
        statusCode: 200,
        outcome: clientAborted ? 'client_aborted' : 'ok',
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
      });
      return;
    }

    // 非流式 JSON 响应
    const bodyText = await upstreamRes.text();
    const parsed = parseNonStreamResponse(bodyText);
    const metrics = computeLatencyMetrics({
      stream: false,
      startedAt,
      endedAt: nowFn(),
      firstTokenAt: null,
      completionTokens: parsed.usage.completionTokens,
      hasOutput: parsed.hasOutput,
    });

    if (!res.headersSent && !res.writableEnded) {
      res.writeHead(upstreamRes.status, {
        'content-type': contentType || 'application/json; charset=utf-8',
        'x-request-id': requestId,
        'x-gateway-total-ms': String(metrics.totalMs),
      });
      res.end(bodyText);
    }

    logStore.record({
      requestId,
      timestamp,
      method: 'POST',
      path: '/v1/chat/completions',
      clientModel,
      upstreamModel,
      stream: false,
      statusCode: upstreamRes.status,
      outcome: 'ok',
      ...metrics,
      ...parsed.usage,
      toolCallCount: parsed.toolCallCount,
      finishReason: parsed.finishReason,
    });
  } catch (err) {
    const snap = tap.getSnapshot();
    const endedAt = nowFn();
    const metrics = computeLatencyMetrics({
      stream: isStream,
      startedAt,
      endedAt,
      firstTokenAt: snap.firstTokenAt,
      completionTokens: snap.usage.completionTokens,
      hasOutput: snap.firstTokenAt !== null,
    });

    if (clientAborted) {
      if (!res.writableEnded) res.end();
      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: isStream,
        statusCode: res.headersSent ? statusCode : 499,
        outcome: 'client_aborted',
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
      });
      return;
    }

    if (timedOut) {
      const message = `Upstream inference timed out after ${config.requestTimeoutMs}ms`;
      sendOpenAIError(res, 504, message, 'gateway_timeout', requestId);
      if (!res.writableEnded) res.end();
      logStore.record({
        requestId,
        timestamp,
        method: 'POST',
        path: '/v1/chat/completions',
        clientModel,
        upstreamModel,
        stream: isStream,
        statusCode: 504,
        outcome: 'timeout',
        ...metrics,
        ...snap.usage,
        toolCallCount: snap.toolCallCount,
        finishReason: snap.finishReason,
        errorMessage: message,
      });
      return;
    }

    const message =
      err instanceof Error
        ? `Upstream connection failed (${config.upstreamUrl}): ${err.message}`
        : 'Upstream connection failed';
    sendOpenAIError(res, 502, message, 'gateway_error', requestId);
    if (!res.writableEnded) res.end();
    logStore.record({
      requestId,
      timestamp,
      method: 'POST',
      path: '/v1/chat/completions',
      clientModel,
      upstreamModel,
      stream: isStream,
      statusCode: 502,
      outcome: 'upstream_error',
      ...metrics,
      ...snap.usage,
      toolCallCount: snap.toolCallCount,
      finishReason: snap.finishReason,
      errorMessage: message,
    });
  } finally {
    clearTimeout(timeoutHandle);
    res.off('close', onClientClose);
  }
}
// #endregion minimal-proxy-server

function buildBaseLog(params: {
  requestId: string;
  timestamp: string;
  clientModel: string;
  upstreamModel: string;
  stream: boolean;
  statusCode: number;
  outcome: GatewayRequestLog['outcome'];
  totalMs: number;
  errorMessage?: string;
}): GatewayRequestLog {
  return {
    requestId: params.requestId,
    timestamp: params.timestamp,
    method: 'POST',
    path: '/v1/chat/completions',
    clientModel: params.clientModel,
    upstreamModel: params.upstreamModel,
    stream: params.stream,
    statusCode: params.statusCode,
    outcome: params.outcome,
    ttftMs: null,
    totalMs: params.totalMs,
    tpotMs: null,
    tokensPerSec: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cachedTokens: null,
    toolCallCount: 0,
    finishReason: null,
    errorMessage: params.errorMessage,
  };
}
```

- [ ] **Step 5: 运行 `gateway/01-minimal-proxy` 全部测试确认绿灯**

Run: `npm run test:gateway01 && npm run typecheck`
Expected: `sse-tap.test.ts` 与 `proxy.test.ts` 全部 PASS，`typecheck` 零报错。

- [ ] **Step 6: 提交 Commit**

```bash
git add gateway/01-minimal-proxy/logger.ts gateway/01-minimal-proxy/proxy.ts gateway/01-minimal-proxy/proxy.test.ts
git commit -m "feat(gateway-01): implement zero-buffer OpenAI proxy server, access logger, and integration tests"
```

---

### Task 6: 实现 `gateway/01-minimal-proxy/index.ts` CLI 入口

**Files:**
- Create: `gateway/01-minimal-proxy/index.ts`

- [ ] **Step 1: 编写 `gateway/01-minimal-proxy/index.ts`**

支持读取 `.env` 与命令行覆盖参数（`--port`, `--host`, `--upstream`, `--model`, `--force-model`, `--log-dir`），启动网关并在每次请求完成后输出简洁单行 `[Gateway]` 观测日志：

```ts
import 'dotenv/config';
import path from 'node:path';
import type { GatewayConfig, GatewayRequestLog } from './types.js';
import { AccessLogStore } from './logger.js';
import { createMinimalProxyServer } from './proxy.js';

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      result[key] = true;
    } else {
      result[key] = next;
      i += 1;
    }
  }
  return result;
}

// #region gateway-cli-entry
function formatAccessLine(entry: GatewayRequestLog): string {
  const mode = entry.stream ? 'stream' : 'sync';
  const ttft = entry.ttftMs !== null ? `${entry.ttftMs}ms` : '-';
  const tps = entry.tokensPerSec !== null ? `${entry.tokensPerSec} tok/s` : '-';
  const usage =
    entry.promptTokens !== null || entry.completionTokens !== null
      ? `in=${entry.promptTokens ?? '-'} out=${entry.completionTokens ?? '-'}` +
        (entry.cachedTokens ? ` cached=${entry.cachedTokens}` : '')
      : 'usage=-';
  const model = entry.upstreamModel || entry.clientModel || '-';
  return (
    `[Gateway] ${entry.requestId} ${entry.statusCode} ${entry.outcome} (${mode})` +
    ` | model=${model} | TTFT=${ttft} | total=${entry.totalMs}ms | ${tps} | ${usage}`
  );
}

const args = parseCliArgs(process.argv.slice(2));

const config: GatewayConfig = {
  host: String(args.host ?? process.env.GATEWAY_HOST ?? '127.0.0.1'),
  port: Number(args.port ?? process.env.GATEWAY_PORT ?? 3100),
  upstreamUrl: String(
    args.upstream ?? process.env.GATEWAY_UPSTREAM_URL ?? 'http://127.0.0.1:8080/v1',
  ),
  upstreamApiKey:
    process.env.GATEWAY_UPSTREAM_API_KEY || undefined,
  defaultUpstreamModel:
    typeof args.model === 'string'
      ? args.model
      : process.env.GATEWAY_UPSTREAM_MODEL || undefined,
  forceUpstreamModel:
    args['force-model'] === true || process.env.GATEWAY_FORCE_MODEL === 'true',
  requestTimeoutMs: Number(process.env.GATEWAY_TIMEOUT_MS ?? 120_000),
  maxBodyBytes: 4 * 1024 * 1024,
  logDir: path.resolve(
    process.cwd(),
    String(args['log-dir'] ?? process.env.GATEWAY_LOG_DIR ?? '.gateway-logs'),
  ),
};

const logStore = new AccessLogStore({
  logDir: config.logDir,
  onLog: (entry) => console.log(formatAccessLine(entry)),
});

const server = createMinimalProxyServer(config, { logStore });

server.listen(config.port, config.host, () => {
  console.log(`Gateway 01 最小透明代理已启动：http://${config.host}:${config.port}`);
  console.log(`  Upstream: ${config.upstreamUrl}`);
  console.log(`  日志目录: ${config.logDir}`);
  console.log(
    `  观测端点: GET /health | GET /v1/models | GET /gateway/metrics | GET /gateway/logs`,
  );
});

process.on('SIGINT', () => {
  console.log('\n[Gateway] 收到中断信号，正在关闭服务...');
  server.close(() => process.exit(0));
});
// #endregion gateway-cli-entry
```

- [ ] **Step 2: 验证类型检查与所有单元测试**

Run: `npm run typecheck && npm run test:gateway01`
Expected: 全部 PASS。

- [ ] **Step 3: 提交 Commit**

```bash
git add gateway/01-minimal-proxy/index.ts
git commit -m "feat(gateway-01): add CLI entry with real-time latency access logging"
```

---

### Task 7: 本机真实 Qwen（`mlx_lm.server`）+ `gateway:01` + `harness:01` 端到端实测

- [ ] **Step 1: 启动标准 `mlx_lm.server` 加载本机 Qwen MLX 权重（监听 `127.0.0.1:8080`）**

```bash
# 使用本机已就绪的 Python MLX 环境与本地 Qwen 权重启动标准 OpenAI 兼容推理引擎
<mlx-python> -m mlx_lm server --model <local-qwen-weights-dir> --host 127.0.0.1 --port 8080 --prompt-cache-size 4
```
等待 `/v1/models` 返回 `200`（记录实际返回的模型名）。

- [ ] **Step 2: 启动 `npm run gateway:01` 指向 `http://127.0.0.1:8080/v1`**

- [ ] **Step 3: 实测 3 组端到端场景并记录真实数据**
  1. `curl` 流式对话请求（观察实时流式输出与网关打印的 `TTFT` / `total` / `tok/s` / `usage`）。
  2. 用 **第 1 篇 `harness:01`** 设置 `LLM_BASE_URL=http://127.0.0.1:3100/v1` 与本地 Qwen 模型名发起真实多轮对话，验证第 1 篇零代码改动即可接入本地推理网关。
  3. 发起长文本请求后客户端中途断开（模拟 `Ctrl+C`），验证网关记录 `client_aborted` 且推理引擎停止生成；查询 `GET /gateway/metrics` 与 `GET /gateway/logs`。

- [ ] **Step 4: 关闭临时推理引擎与网关进程，清理 `.gateway-logs/` 临时测试数据**

---

### Task 8: 撰写第 2 篇第 1 章主线教程并全量验收

**Files:**
- Create: `docs/gateway/01-minimal-proxy/index.md`
- Modify: `docs/.vitepress/config.ts`

- [ ] **Step 1: 编写 `docs/gateway/01-minimal-proxy/index.md`**

严格遵循 `AGENTS.md` 章节结构（绝不提及任何无关桌面封装软件，仅以标准 `mlx_lm.server` / Ollama / vLLM 为例）：
1. 源码索引：`> 对应源码：gateway/01-minimal-proxy/types.ts、sse-tap.ts、logger.ts、proxy.ts、index.ts`
2. `## 在这章你会看到什么`：基于 Task 7 真实本机 Qwen + `gateway:01` + `harness:01` 实测输出的 ```` ```agent-console ```` 实录 + 目录文件树
3. `## 直连模型上游的瓶颈是什么？`：讲清客户端直连上游为何缺少统一观测、断连算力浪费与协议治理入口
4. `## 核心架构与数据流`：Mermaid 架构图 + 零缓冲 SSE 透传与断连级联取消 `sequenceDiagram` 时序图
5. `## 核心实现`：使用 `<<< @/../gateway/01-minimal-proxy/...#region` 直连 `types.ts`、`sse-tap.ts`、`logger.ts`、`proxy.ts`、`index.ts`
6. `## 动手运行与实验`：给出启动本地推理引擎（`mlx_lm.server` / Ollama）、启动 `npm run gateway:01`、用 `harness:01` 切流接入、查看 `/gateway/metrics` 的完整步骤
7. `## 本节暴露的新问题`：引出下一章 `gateway/02-routing-resilience`（单上游脆弱、模型名硬编码、缺乏熔断与 Fallback）

- [ ] **Step 2: 在 `docs/.vitepress/config.ts` 侧边栏挂入「第 2 篇：推理网关渐进实战」**

```ts
        {
          text: '第 2 篇：推理网关渐进实战',
          items: [
            { text: '01. 本地推理引擎与最小透明代理', link: '/gateway/01-minimal-proxy/' },
          ],
        },
```

- [ ] **Step 3: 运行全量验证**

```bash
npm run typecheck && npm run test:harness04 && npm run test:harness05 && npm run test:harness06 && npm run test:harness07 && npm run test:sdk && npm run test:gateway01 && npm run eval && npm run docs:build
```
Expected: 所有测试与评测 100% PASS，`typecheck` 与 `docs:build` 零错误。

- [ ] **Step 4: 提交教程 Commit**

```bash
git add docs/gateway/01-minimal-proxy/index.md docs/.vitepress/config.ts
git commit -m "docs(gateway-01): add G1 minimal transparent proxy tutorial with local Qwen benchmark"
```
