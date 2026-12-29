# Stage 07: 事件流、GUI 与可观测评测 Implementation Plan

> **For agentic workers:** Execute task-by-task in order, running tests and verifications at every step and committing atomically.

**Goal:** 提炼可复用的无头 SDK `src/mini-agent/`（基于 `AsyncGenerator<AgentEvent>`），用同一条事件流同时驱动 CLI（`stages/07-event-stream-ui/cli.ts`）、零依赖原生 HTTP/SSE Web GUI（`stages/07-event-stream-ui/web-server.ts` + `public/index.html`）、JSONL 结构化 Trace 与分层自动化评测集（`evals/`），并完成第 7 章主线教程。

**Architecture:** `MiniAgent.runTurn()` 作为单一无头事件源，持续 `yield AgentEvent`（含 `need_approval` 挂起与 `resolveApproval()` 跨端唤醒），`TraceRecorder` 自动记录结构化轨迹落盘 `.traces/`，CLI 与 Web SSE 服务端零侵入消费事件流，`evals/` 通过确定性离线回归（8 用例）与真模型 Smoke Eval（3 用例）验证核心不变量。

**Tech Stack:** TypeScript (`NodeNext` ESM), Node.js 22 (`node:http`, `node:test`, `node:fs/promises`), OpenAI SDK (`openai`), VitePress + Mermaid + `agent-console` Shiki grammar. Zero new npm dependencies.

---

### Task 1: 注册 Stage 07 / SDK / Eval 脚本
- Modify: `package.json` — 新增 `stage:07`, `stage:07:web`, `test:sdk`, `test:stage07`, `eval`, `eval:live`
- Verify: `npm run typecheck`
- Commit: `feat(stage-07): register stage:07, SDK test, and eval scripts`

### Task 2: 提炼 `src/mini-agent/` 底层原语
- Create: `src/mini-agent/events.ts` (`#region agent-events`)
- Create: `src/mini-agent/security.ts` (路径沙箱 + `PolicyEngine`)
- Create: `src/mini-agent/tools.ts` (`ToolRegistry` + 4 内置工具 + 参数校验)
- Create: `src/mini-agent/provider.ts` (`LlmStreamFn` + `createOpenAIStreamProvider`)
- Create: `src/mini-agent/trace.ts` (`#region trace-recorder`, `TraceRecorder` + `listTraces` + `readTrace`)
- Verify: `npm run typecheck`
- Commit: `feat(sdk): extract mini-agent events, security, tools, provider, and trace primitives`

### Task 3: 实现 `MiniAgent` 无头核心与单元测试
- Create: `src/mini-agent/agent.test.ts` (TDD Red -> Green)
- Create: `src/mini-agent/agent.ts` (`#region mini-agent-loop`, `MiniAgent.runTurn` + `resolveApproval`)
- Create: `src/mini-agent/index.ts` (SDK barrel export)
- Verify: `npm run test:sdk && npm run typecheck`
- Commit: `feat(sdk): implement headless MiniAgent async event generator and approval broker`

### Task 4: 实现 CLI 客户端与零依赖 Web SSE GUI + 集成测试
- Create: `stages/07-event-stream-ui/cli.ts` (`#region cli-consumer`)
- Create: `stages/07-event-stream-ui/public/index.html` (单页双栏流式对话 + 工具卡片 + 审批按钮 + 实时 Trace 面板)
- Create: `stages/07-event-stream-ui/web-server.test.ts` (TDD Red -> Green，随机端口真实 HTTP/SSE/Approval/Traces 集成测试)
- Create: `stages/07-event-stream-ui/web-server.ts` (`#region web-sse-server`)
- Verify: `npm run test:stage07 && npm run typecheck`
- Commit: `feat(stage-07): add CLI and zero-dependency HTTP/SSE Web GUI consuming MiniAgent`

### Task 5: 搭建分层自动化回归评测集（`evals/`）并跑通离线与在线评测
- Create: `evals/framework.ts` (`#region eval-harness`)
- Create: `evals/offline.eval.ts` (`#region eval-cases`, 8 条确定性回归用例)
- Create: `evals/live.eval.ts` (3 条真实 LLM Smoke 用例)
- Verify: `npm run eval` (8/8 PASS) & `npm run eval:live` (3/3 PASS，记录真实输出用于 Ch07 实录，清理临时目录)
- Commit: `feat(evals): add tiered offline regression and live smoke evaluation suites`

### Task 6: 更新 `agent-console` 语法高亮并撰写 `docs/07-ui-and-observability/index.md`
- Modify: `docs/.vitepress/grammars/agent-console.json` (补充 `[Trace]`、`[Eval]` 与 Stage 07 状态键)
- Modify: `docs/07-ui-and-observability/index.md` (遵循 `AGENTS.md` 7 段规范，2 张 Mermaid 图，全部 `#region` 引用，正文库无关)
- Commit: `docs(ch07): add Stage 07 event stream, GUI, and evals tutorial`

### Task 7: 全项目终极验收
- Run: `npm run test:sdk && npm run test:stage04 && npm run test:stage05 && npm run test:stage06 && npm run test:stage07 && npm run eval && npm run typecheck && npm run docs:build`
- Verify clean `git status`, zero leftover `.traces/` / `.sessions/` / `.memory/` artifacts.
