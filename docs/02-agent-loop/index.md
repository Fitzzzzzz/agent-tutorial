# 02. 最小 Agent Loop（待实战）

> 计划对应源码：`stages/02-mini-agent/`

## 本章要解决的问题

打破 Stage 01 只能“纯聊天”的局限，用不到 150 行 TypeScript 跑通真正的 **ReAct / Tool Calling 闭环**。

## 计划实现清单

- [ ] 给模型声明 2~3 个基础工具（如 `read_file`、`list_dir`、`run_command`）的 JSON Schema
- [ ] 实现核心 `while (steps < maxSteps)` 循环：检测 `tool_calls` → 执行工具 → 以 `role: "tool"` 回喂结果
- [ ] 处理工具执行异常（把错误信息而非崩溃栈反馈给模型，让模型自行修正参数）
- [ ] 流式输出下拼接增量 `tool_calls` 参数
