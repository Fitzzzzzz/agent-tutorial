# 06. 子 Agent 调度与上下文隔离（待实战）

> 计划对应源码：`stages/06-subagents/`

## 本章要解决的问题

复杂任务往往伴随大量探索、试错和长文件读取，全部塞在主 Agent 对话里会导致注意力分散和上下文爆炸。

## 计划实现清单

- [ ] 将「创建子 Agent」本身抽象为一个工具（`spawn_subagent`）
- [ ] 为子 Agent 分配独立 `messages` 上下文与受限工具集（如只读研究子 Agent）
- [ ] 支持并发派发多个子 Agent（`Promise.all`）并只把精炼结论返回主 Agent
- [ ] 子 Agent 最大深度与超时/取消信号（`AbortSignal`）传播
