# 07. 事件流、GUI 与可观测评测（待实战）

> 计划对应源码：`stages/07-event-stream-ui/` & `src/` & `evals/`

## 本章要解决的问题

1. 如何把核心运行时彻底无头化（Headless），同时驱动 CLI 和 Web GUI？
2. 改动 Prompt 或工具后，如何科学验证效果没有退化？

## 计划实现清单

- [ ] 定义统一的 `AgentEvent` 事件流（`AsyncGenerator<AgentEvent>`）
- [ ] 提炼可复用的 `src/mini-agent` SDK，并用 CLI + 轻量 Web GUI（SSE）分别消费事件流
- [ ] 实现结构化 Trace 日志（记录每步输入、工具调用、Token 消耗与耗时）
- [ ] 在 `evals/` 下搭建最小自动化回归评测集
