# 04. 工具系统与安全边界（待实战）

> 计划对应源码：`stages/04-tools-safety/`

## 本章要解决的问题

当工具数量变多、且具备写文件或执行 Shell 命令能力后，硬编码 `switch-case` 和无条件自动执行都变得危险且难维护。

## 计划实现清单

- [ ] 抽象 `ToolRegistry` 与强类型参数校验（JSON Schema / Zod）
- [ ] 分级权限策略：`auto`（只读工具自动执行）/ `ask`（写文件、Shell 需用户确认）/ `deny`
- [ ] 实现 Human-in-the-loop（HITL）审批中断与恢复机制
- [ ] 路径越界检查（限制工具操作在指定 Workspace 内）与超时保护
