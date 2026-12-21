---
name: release-notes
description: 当用户要求基于改动清单、提交历史或版本说明撰写规范的 Release Notes（发布日志）时加载此技能。
---

# 发布说明（Release Notes）编写手册

编写面向开发者的版本发布说明时，请严格遵循以下结构与语气：

## 编写原则
- 面向使用者写**可感知的变化与价值**，而不是罗列内部文件名。
- 破坏性变更（Breaking Changes）必须放在最显眼的位置并附迁移步骤。

## 强制输出结构
### 版本亮点（Highlights）
用 2~3 句总结本次版本的核心价值。

### Breaking Changes
若无，明确写“无破坏性变更”。

### Features
按用户能力列出新增特性。

### Fixes
列出修复的缺陷及影响范围。

### Upgrade Notes
给出升级命令或配置核对项。
