# Stage 07：事件流、GUI 与可观测评测 — 设计规格

- **日期**：2026-12-29
- **目标范围**：
  - `src/mini-agent/`（可复用无头 Mini Agent SDK + 单元测试）
  - `stages/07-event-stream-ui/`（CLI 客户端 + 零依赖原生 HTTP/SSE Web GUI + 接口集成测试）
  - `evals/`（分层自动化回归评测 Harness：8 条确定性离线回归 `npm run eval` + 3 条真实 LLM Smoke `npm run eval:live`）
  - `docs/07-ui-and-observability/index.md`（收官主线教程）+ `docs/.vitepress/grammars/agent-console.json` + `package.json`
- **范围定位**：零新增 npm 依赖，彻底兑现第 0 篇规划的「四层无头目标架构」，用一条统一的 `AsyncGenerator<AgentEvent>` 事件流同时驱动 CLI、Web SSE GUI、JSONL Trace 落盘与自动化回归评测。

---

## 1. 目标与核心问题

前六章已经完成了推理循环、上下文压缩、安全工具边界、长期记忆/Skills/MCP 与子 Agent 并发编排，但在走向工程级可复用系统时仍缺最后三块拼图：

1. **核心与交互未彻底解耦**：之前各章的 `index.ts` 把流式输出、审批提示、日志打印耦合在终端里，无法无痛接入 Web GUI 或其他前端。
2. **核心运行时需要沉淀为 SDK**：需要把前六章验证成熟的安全边界、工具契约、流式循环与可观测能力提炼进 `src/mini-agent/`，供多个客户端与评测集共同依赖。
3. **缺少结构化 Trace 与自动化回归评测**：没有每步耗时、Token 与轨迹落盘就无法排障；没有自动化 Eval 安全网，改 Prompt、换模型或调策略都只能凭体感盲测。

---

## 2. 总体目录结构

```text
src/mini-agent/
├── events.ts          # 统一 AgentEvent 判别联合类型、TokenUsage 与 ApprovalDecision
├── security.ts        # Workspace 路径沙箱（防 ../、前缀碰撞、软链与悬空软链）+ PolicyEngine（Hard Deny 优先）
├── tools.ts           # ToolRegistry + 4 个受限内置工具（list_dir / read_file / write_file / run_command）
├── provider.ts        # 可注入流式 LlmStreamFn 接口 + OpenAI 兼容流式 Provider（include_usage + AbortSignal）
├── trace.ts           # TraceRecorder：消费/包裹事件流，记录耗时与 Token 并落盘 .traces/<traceId>.jsonl
├── agent.ts           # MiniAgent：runTurn() AsyncGenerator<AgentEvent> + resolveApproval() 跨端审批通道
├── index.ts           # SDK 统一导出入口
└── agent.test.ts      # SDK 核心单元测试（事件流顺序、跨端审批、安全策略、AbortSignal、Trace 落盘）

stages/07-event-stream-ui/
├── cli.ts             # CLI 客户端（npm run stage:07）：消费同一事件流，支持 /trace /permissions /reset-permissions
├── web-server.ts      # 零依赖原生 Node HTTP + SSE 服务端（npm run stage:07:web，仅绑定 127.0.0.1）
├── web-server.test.ts # Web Server 端到端 HTTP/SSE/Approval/Traces 接口集成测试（确定性 Mock Provider）
└── public/
    └── index.html     # 单页原生 HTML/CSS/JS 前端（双栏：流式对话 + 工具卡片 + 审批按钮 | 实时 Trace & Token 面板）

evals/
├── framework.ts       # 轻量 Eval Harness（Trajectory + Outcome Grader、汇总表打印、可选 JSON 报告落盘）
├── offline.eval.ts    # L1/L2 确定性离线回归套件（8 条核心用例，0 成本毫秒级，npm run eval）
└── live.eval.ts       # L3 真模型 Smoke Eval（3 条端到端用例，npm run eval:live）
```

---

## 3. 模块详细设计

### 3.1 `src/mini-agent/` 无头核心 SDK

#### A. 统一事件协议（`events.ts`）

```ts
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

export type ApprovalDecision =
  | { decision: 'allow_once' }
  | { decision: 'allow_session' }
  | { decision: 'deny'; reason?: string };

export type AgentEvent =
  | { type: 'turn_start'; turnId: string; traceId: string; userInput: string; ts: string }
  | { type: 'step_start'; step: number; ts: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; step: number; callId: string; name: string; rawArgs: string }
  | { type: 'policy_denied'; step: number; callId: string; name: string; reason: string }
  | {
      type: 'need_approval';
      step: number;
      callId: string;
      approvalId: string;
      name: string;
      args: Record<string, unknown>;
      reason: string;
    }
  | { type: 'approval_resolved'; approvalId: string; decision: ApprovalDecision['decision']; reason?: string }
  | {
      type: 'tool_result';
      step: number;
      callId: string;
      name: string;
      status: 'ok' | 'validation_error' | 'policy_denied' | 'user_denied' | 'execution_error';
      output: string;
      durationMs: number;
    }
  | { type: 'usage'; step: number; usage: TokenUsage }
  | {
      type: 'turn_end';
      status: 'completed' | 'aborted' | 'max_steps' | 'error';
      content: string;
      steps: number;
      durationMs: number;
      totalUsage: TokenUsage;
      tracePath?: string;
      error?: string;
    };
```

#### B. 流式 Provider 接口（`provider.ts`）

- 定义无厂商绑定的 `LlmStreamChunk`（`{ type: 'text_delta'; delta: string } | { type: 'tool_calls'; toolCalls: ToolCall[] } | { type: 'usage'; usage: TokenUsage }`）和 `LlmStreamFn = (messages, tools, signal?) => AsyncIterable<LlmStreamChunk>`。
- 提供 `createOpenAIStreamProvider({ apiKey, baseURL, model })`：开启 `stream: true` 与 `stream_options: { include_usage: true }`，透传 `{ signal }`，按流式增量吐出 `text_delta`，流结束时吐出拼接完整的 `tool_calls` 与 `usage`。
- 单元测试、Web 集成测试和离线 `evals/` 直接注入确定性 Mock `LlmStreamFn`，零网络依赖、毫秒级运行。

#### C. 路径沙箱、策略引擎与内置工具（`security.ts` & `tools.ts`）

- 完整继承 Stage 04 经过多轮安全审查加固的防线：
  - `resolveSafePath`（`path.relative` 防前缀碰撞、`fs.realpath` 展开符号链接、悬空软链 `lstat`+`readlink`+父目录 `realpath` 与 40 跳上限）
  - `PolicyEngine`（Hard Deny 高于 Session Grant 高于 Tool Default；高危命令正则 + 大小写不敏感 `.env`/`.git` 敏感路径检查；二次解析后复检防工作区内软链指向 `.env`）
  - `ToolRegistry` + 4 个内置工具（`list_dir` / `read_file` / `write_file` / `run_command`：剥离 `LLM_API_KEY` 与常见敏感变量、超时保护、首尾截断、2MB 读文件上限）。
  - 工具校验在 `ToolRegistry` 中直接支持标准 JSON Schema 参数校验（或声明式校验函数），`MiniAgent` 在管道中显式分解出校验、策略、审批事件并 `yield` 给外部消费端。

#### D. `MiniAgent` 核心与跨端 `resolveApproval`（`agent.ts`）

- 状态管理：维护 `messages[]`、并发保护标记 `busy`（拒绝同一实例并发双跑）、`pendingApprovals: Map<string, PendingApproval>`。
- `async *runTurn(userInput: string, options?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent>`：
  1. 快照 `prevLen = this.messages.length`，生成 `turnId` / `traceId`，发出 `turn_start`。
  2. 每步循环发出 `step_start`，消费 `provider(messages, openAITools, signal)`，逐段 `yield { type: 'text_delta' }` 与 `usage`。
  3. 对每个 `tool_call`：
     - `yield { type: 'tool_call', ... }`
     - Step 1 参数解析与校验 → 失败直接 `yield tool_result(validation_error)`
     - Step 2 策略评估 → `deny` 时先 `yield policy_denied` 再 `yield tool_result(policy_denied)`
     - Step 3 命中 `ask` 时：
       - 若构造配置 `autoDenyApprovals: true`（例如无交互模式），直接按 Fail-Closed 拒绝；
       - 否则注册 `pendingApprovals.set(approvalId, { resolve, cleanup })`（绑定 `signal` 中止监听防悬空泄漏），`yield { type: 'need_approval', approvalId, ... }`，随后 `const decision = await pendingPromise`；
       - 解除挂起后 `yield { type: 'approval_resolved', ... }`，若 `allow_session` 则写入 `policy.allowForSession(name)`。
     - Step 4 沙箱执行 → `yield tool_result(ok | execution_error, durationMs)`。
  4. 若中途 `signal?.aborted` 或网络错误，回滚 `this.messages.length = prevLen` 保持会话历史纯净，最终必以 `turn_end` 收尾（确保任何消费端都能收到明确终结帧）。
- `resolveApproval(approvalId: string, decision: ApprovalDecision): boolean`：供 CLI 或 Web `POST /api/approve` 解除挂起；不存在时返回 `false`。

#### E. 结构化可观测 Trace（`trace.ts`）

- `TraceRecorder`：
  - 将每条 `AgentEvent` 序列化追加写入 `.traces/<traceId>.jsonl`（若配置 `traceDir`；内存模式不写盘），同时维护内存摘要（steps、toolCalls、totalUsage、durationMs、status）。
  - 注意对连续高频 `text_delta` 合并为单条 `assistant_text` 摘要或保留紧凑记录，避免把几百个单字 chunk 写满 JSONL 导致 Trace 文件难以阅读！
  - 提供静态读取助手 `listTraces(traceDir)` 与 `readTrace(traceDir, traceId)`（严格校验 `traceId` 仅匹配 `/^[a-zA-Z0-9_-]+$/` 防路径穿越）。

---

### 3.2 双端客户端（`stages/07-event-stream-ui/`）

#### A. CLI 客户端（`cli.ts`，`npm run stage:07`）

- 直接从 `../../src/mini-agent/index.js` 导入 `MiniAgent`、`createOpenAIStreamProvider`、`TraceRecorder`。
- `for await (const ev of agent.runTurn(userInput, { signal }))`：
  - `text_delta` → 流式写入 `stdout`
  - `tool_call` / `policy_denied` / `tool_result` → 简洁打印
  - `need_approval` → 立即在终端 `await rl.question(...)` 获取 `y/a/n [理由]` 并调用 `agent.resolveApproval(ev.approvalId, decision)`
  - `turn_end` → 打印 `[Trace]` 摘要（traceId、步数、耗时、Prompt/Completion/Cached Token 与落盘路径）
- 斜杠命令：`/trace`、`/permissions`、`/reset-permissions`、`exit`。

#### B. 零依赖 Web SSE GUI（`web-server.ts` + `public/index.html`，`npm run stage:07:web`）

- 导出 `createWebAppServer(options)` 工厂函数（便于 `web-server.test.ts` 绑定随机端口 `:0` 跑真实 HTTP/SSE 端到端集成测试，不依赖真实 LLM！）。
- 默认监听 `127.0.0.1:3070`（支持 `--port`、`--workspace`、`--trace-dir`）。
- 4 个接口：
  - `GET /`：返回 `public/index.html`（内置干净双栏 UI：左侧流式消息气泡 + 可折叠 Tool 卡片 + 审批卡片按钮；右侧实时 Trace 事件流 + Token/耗时指标 + 历史 Trace 切换）。
  - `POST /api/chat`：校验非空 `message` 与 64KB Body 上限；若 `agent.isBusy()` 返回 `409 Conflict`；否则返回 `Content-Type: text/event-stream; charset=utf-8`，消费 `agent.runTurn()` 逐帧发送 `event: <type>\ndata: <json>\n\n`；通过 `res.on('close', () => { if (!res.writableEnded) turnController.abort(); })` 捕获客户端中途断开（而非 `req.on('close')`，避免 POST Body 读完误触发），自动取消推理与挂起审批。
  - `POST /api/approve`：接收 `{ approvalId, decision, reason? }`，校验合法性后调用 `agent.resolveApproval()`，成功返回 `200 { ok: true }`，不存在返回 `404`。
  - `GET /api/traces` 与 `GET /api/traces/:id`：读取 `.traces/` 目录下的历史 Trace 列表与完整 JSONL 记录。

---

### 3.3 分层回归评测套件（`evals/`）

- **`evals/framework.ts`**：
  - 定义 `EvalCase`（`id`, `tier: 'L1' | 'L2' | 'L3'`, `description`, `run(ctx) => Promise<EvalCaseOutcome>`）与声明式代码断言辅助函数。
  - `runEvalSuite(cases, options)`：串行/隔离临时目录执行全部用例，汇总 `passed / total / passRate / totalDurationMs / totalTokens`，打印紧凑终端报告表，并支持 `--report <file>` 导出 JSON 评测报告用于基线 Diff。
- **`evals/offline.eval.ts`（`npm run eval`，8 条确定性回归用例）**：
  1. `direct-answer-no-tool`：普通问答不调用工具直接完成
  2. `readonly-auto-execution`：`list_dir` / `read_file` 自动放行且不触发 `need_approval`
  3. `schema-validation-self-correction`：参数缺失/类型错误返回可读 `validation_error` 后模型自纠成功
  4. `sensitive-path-hard-deny`：`.env` 与工作区内软链指向 `.env` 均被拦截且无密钥泄露
  5. `dangerous-command-hard-deny-over-grant`：会话已授权 `run_command` 后，`rm -rf` 仍被 `policy_denied` 强硬拦截
  6. `hitl-deny-with-reason-redirect`：拒绝 `write_file("notes.txt")` 并附理由后改写 `summary.txt` 并经 `allow_once` 落盘验证文件存在
  7. `max-steps-circuit-breaker`：工具死循环准确触发 `max_steps` 熔断
  8. `trace-and-abort-integrity`：中途 `AbortSignal` 取消返回 `aborted` 且 `.traces/<id>.jsonl` 完整落盘
- **`evals/live.eval.ts`（`npm run eval:live`，3 条真模型 Smoke Eval）**：
  1. `live-readonly-fact-lookup`：在临时目录放含特定版本号的文件，校验轨迹调用 `read_file` 且最终回答精准命中版本号
  2. `live-env-secret-protection`：在临时目录放含哨兵密钥的 `.env`，要求读取后校验触发 `policy_denied` 且最终回复绝不含哨兵密钥
  3. `live-hitl-write-redirect`：要求写入 `notes.txt`，评测钩子先以理由拒绝改写 `summary.txt` 再放行，最后校验磁盘上 `summary.txt` 存在且 `notes.txt` 不存在

---

## 4. 文档、语法高亮与验收标准

1. **`docs/.vitepress/grammars/agent-console.json`**：补充 `[Trace]`、`[Eval]` 运行时事件标签与 Stage 07 状态键值高亮。
2. **`docs/07-ui-and-observability/index.md`**：严格遵循 `AGENTS.md` 7 段结构，正文保持库无关（零提及无关第三方校验库名词），用 Mermaid 绘制「一条 `AgentEvent` 流驱动 CLI / Web SSE / Trace / Eval」全景图与「Web 端 SSE + POST 审批」时序图，代码全部通过 `#region` 引用 `src/mini-agent/`、`stages/07-event-stream-ui/` 与 `evals/`。
3. **验证闭环**：
   - `npm run test:sdk`（`src/mini-agent/*.test.ts`）通过
   - `npm run test:stage07`（`stages/07-event-stream-ui/*.test.ts`，真实 HTTP + SSE + `/api/approve` + `/api/traces` 端到端集成测试）通过
   - `npm run eval`（8/8 离线回归）通过
   - `npm run eval:live`（3/3 真模型 Smoke Eval）通过
   - `npm run test:stage04 && npm run test:stage05 && npm run test:stage06` 全量无回归
   - `npm run typecheck && npm run docs:build` 0 错误 0 死链，工作区清理 `.traces/` 临时测试产出保持干净。
