# ADR-0001：采用 OpenAI 兼容协议与无头（Headless）核心设计

- **状态**：已采纳
- **日期**：2026-12-02

## 背景

本项目既用于个人学习实战，又计划演进为可复用的 Mini Agent SDK 与教程网站。需要确定底层模型协议选型，以及核心运行时与交互界面（CLI / Web GUI）的耦合方式。

## 决策

1. **统一使用 OpenAI Chat Completions 兼容协议**（通过 `openai` TypeScript SDK + 自定义 `baseURL`）。
2. **核心运行时保持无头化（Headless）**：在早期 `stages/01`~`02` 为教学清晰可保留简单终端输出，但从架构上严格区分「运行时状态机」与「UI 渲染」，在后期统一通过 `AsyncGenerator<AgentEvent>` 事件流驱动 CLI 与 Web GUI。
3. **教学快照与最终 SDK 分离**：按演进阶段保留独立可运行的 `stages/` 目录，教程文档通过 VitePress Snippet Inclusion 直接引用源码，避免代码与文章脱节。

## 影响与取舍

- **正面**：可无缝切换 OpenAI、DeepSeek、通义千问、OpenRouter、本地 Ollama 等服务商；同一套核心逻辑既能跑在终端，也能直接通过 SSE 接入 Web 页面。
- **代价**：各家 OpenAI 兼容服务在流式 `tool_calls`、`usage` 字段返回等细节上存在轻微差异，需要在 Provider 适配层做防御性兼容处理。
