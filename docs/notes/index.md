# 学习笔记与随笔索引

这里用于记录**无需顾虑教程结构**的日常学习产出，与主线演进章节（`01` ~ `07`）物理隔离，降低记录阻力：

- **踩坑日志**：模型流式返回 `tool_calls` 异常、不同兼容服务商的协议差异等
- **开源拆解**：对 Claude Code、OpenHands、Codex CLI 等项目的架构笔记
- **论文与文章摘录**：Context Engineering、Compaction、Eval 设计等专题思考

## 笔记列表

- [2026-12-10：业界主流的 Agent 上下文压缩（Compaction）方案拆解](/notes/2026-12-10-context-compaction-strategies)
- [2026-12-03：原生 Tool Calling 的底层原理：为什么它和手工拼 Prompt 不一样？](/notes/2026-12-03-native-tool-calling-under-the-hood)
- [2026-12-02：LLM 客户端 SDK vs Agent SDK，以及 OpenAI 与 Anthropic 协议差异](/notes/2026-12-02-llm-sdk-vs-agent-sdk)

## 记录规范

直接在本目录新建 `YYYY-MM-DD-topic.md`，并在 `docs/.vitepress/config.ts` 的 `/notes/` 侧边栏加一行即可发布。
