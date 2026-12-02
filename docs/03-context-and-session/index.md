# 03. 上下文工程与会话持久化（待实战）

> 计划对应源码：`stages/03-session-context/`

## 本章要解决的问题

Stage 02 退出进程后历史全部丢失，且连续多轮读取大文件后 `messages` 会迅速撑爆 Context Window。

## 计划实现清单

- [ ] 会话持久化：用 JSONL 记录每次会话，支持 `--resume` 断点恢复
- [ ] Token 预算监控与大工具输出截断策略
- [ ] 上下文压缩（Compaction）：达到阈值时将早期对话总结为结构化摘要
- [ ] Prompt Cache 友好设计（保持 System Prompt 与历史前缀稳定）
