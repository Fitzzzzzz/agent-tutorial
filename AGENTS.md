# AGENTS.md

本文件沉淀 `agent-tutorial` 仓库的工程规范与文档标准，后续每个演进阶段（Harness / Gateway 各章）及笔记新增均需遵循。

## 1. 项目定位与目录边界

本项目是「双轨全栈渐进式实战代码（客户端 Harness + 服务端推理网关）+ 个人学习笔记 + VitePress 教程网站」一体化仓库（TypeScript + OpenAI 兼容协议 + VitePress）。

| 目录 | 定位 | 判定标准（删掉它会怎样？） |
| :--- | :--- | :--- |
| `harness/0X-xxx/` | 第 1 篇客户端 Agent Harness 每章独立可运行的最小闭环代码 | 对应章节核心实战源码，互不破坏 |
| `gateway/0X-xxx/` | 第 2 篇服务端推理网关每章独立可运行的最小闭环代码 | 对应章节核心实战源码，互不破坏 |
| `src/mini-agent/` | 第 1 篇提炼出的可复用无头 Mini Agent Runtime SDK | 客户端核心运行时 |
| `src/gateway/` | 第 2 篇提炼出的可复用推理网关核心模块 | 服务端推理网关核心运行时 |
| `evals/` | 回归测试与 Agent 评测用例 | 验证迭代无退化 |
| `docs/00-mental-model/` | **第 0 篇：认知与架构总览** | 统领客户端与服务端全栈心智模型 |
| `docs/harness/01~07/` | **第 1 篇主线教程（Harness）** | 删掉后读者顺着对应 `harness/` 读代码会卡住 |
| `docs/gateway/01~05/` | **第 2 篇主线教程（Gateway）** | 删掉后读者顺着对应 `gateway/` 读代码会卡住 |
| `docs/notes/` | **学习笔记 / 随笔** | 横向对比、底层原理延伸、踩坑记录，命名 `YYYY-MM-DD-topic.md` |
| `docs/adr/` | **架构决策记录** | 记录项目自身关键取舍，命名 `000X-topic.md` |

## 2. 主线教程章节写作标准（`docs/harness/01~07/`、`docs/gateway/01~05/`）

每章 `index.md` 保持统一阅读节奏：

1. **开头源码索引**：`> 对应源码：harness/0X-...` 或 `> 对应源码：gateway/0X-...`
2. **`## 在这章你会看到什么`**（必备）：
   - 必须放在章节最开头，使用自定义 ```` ```agent-console ```` 代码块模拟真实终端交互实录（基于实际运行输出），让读者在读原理前先建立直观体感。
   - 若涉及磁盘落盘结构，可紧随其后补一个简洁的 ASCII 文件树。
3. **`## 上一章的瓶颈是什么？`**（Why）：交代为什么要引入本章设计。
4. **`## 核心架构与数据流`**：用图讲清数据与控制流。
5. **`## 核心实现`**：**禁止手工粘贴大段源码**，必须使用 VitePress Snippet Inclusion（`<<< @/../harness/0X-...#region-name` 或 `<<< @/../gateway/0X-...#region-name`）直接引用真实源码片段。
6. **`## 动手运行`**：给出可直接复制执行的命令与推荐测试问题。
7. **`## 本节暴露的新问题`**：自然引出下一章主题。

## 3. 图表与语法选型规范（ASCII vs Mermaid vs `agent-console`）

不要把所有示意图都硬画成 Mermaid，按表达目的三选一：

- **模拟终端运行实录 → 必须使用 ```` ```agent-console ````**
  - 语法定义位于 `docs/.vitepress/grammars/agent-console.json`，自动区分：
    - Shell 命令（`$ ...`）、环境变量与参数
    - 启动横幅与分隔注释（`# ...`）
    - 角色与消息（`You >`、`Agent >`、`Bot >`）、内置斜杠命令（`/status`、`/compact`、`exit`）
    - 工具调用（`[Step N Tool] name(args)`）、工具结果（`[Step N Result]`）及报错（`Error:` 标红）
    - 运行时事件标签（`[Compaction]`、`[Approval]`、`[Memory]`、`[Subagent]`、`[Gateway]`、`[Engine]`、`[熔断]`）
  - 后续章节若新增控制台事件标签或状态字段，同步补充到 `docs/.vitepress/grammars/agent-console.json`。
- **ASCII（```` ```text ````）适用于**：
  - 磁盘目录 / 文件树
  - 原始线上传输日志（如 SSE Chunk 碎片）
  - 紧凑的线性数组切片示意（如 `messages[]` 切分边界）或极简循环速览
- **Mermaid（```` ```mermaid ````）适用于**：
  - 多参与方泳道时序图（`sequenceDiagram`）
  - 多层模块架构图（`flowchart TB` + `subgraph`）
  - 带条件分支、状态流转或回环的流程闭环（`flowchart TD` / `LR`）

## 4. 代码与验证规范

- 所有章节统一通过 `.env` 的 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`（及网关所需的上游配置）接入 OpenAI 兼容协议；严禁提交 `.env` 或任何真实密钥。
- 每完成一个章节，在 `package.json` 注册 `harness:0X` / `gateway:0X` 运行脚本，并确保：
  1. `npm run typecheck` 通过
  2. `npm run docs:build` 通过
  3. 实际跑通该章节的核心端到端场景（验证完清理 `.sessions/`、`.traces/`、`.gateway-logs/` 等临时测试产出）
- 凡新增 `docs/notes/` 或 `docs/adr/` 文件，必须同步更新对应目录的 `index.md` 和 `docs/.vitepress/config.ts` 侧边栏。

## 5. Git Commit 规范

按变更维度原子化分批提交，使用领域前缀：

- `feat(harness-0X): ...` / `feat(gateway-0X): ...` — 某章节实战代码、运行脚本与对应主线教程
- `docs: ...` / `docs(harness-0X): ...` / `docs(gateway-0X): ...` — 文档站点配置、语法高亮、跨章节文档优化
- `note: ...` — `docs/notes/` 新增学习笔记
- `adr: ...` — `docs/adr/` 新增架构决策记录
