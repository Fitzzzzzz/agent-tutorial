# Build Your Own Agent (TypeScript)

从零构建 AI Agent 的**学习笔记 + 渐进式实战代码 + 可发布教程网站**一体化工程。

- **技术栈**：TypeScript + OpenAI 兼容协议 + VitePress
- **核心理念**：代码按阶段独立可运行（`stages/`），教程文档直接引用真实源码片段（Single Source of Truth），笔记与主线教程清晰分离。

## 目录结构

```text
agent-tutorial/
├── docs/                  # VitePress 教程网站源码（目录结构即路由）
│   ├── 00-mental-model/   # 认知与架构总览
│   ├── 01-llm-and-chat/   # Ch01: API 调用与无状态多轮 Chatbot
│   ├── 02-agent-loop/     # Ch02: ReAct 循环 + Tool Calling
│   ├── 03-context-and-session/ # Ch03: 上下文工程、压缩、会话持久化
│   ├── 04-tools-and-safety/    # Ch04: 工具系统、权限审批与沙箱
│   ├── 05-memory-and-extensions/ # Ch05: 长期记忆与能力扩展
│   ├── 06-subagents/      # Ch06: 子 Agent 调度与上下文隔离
│   ├── 07-ui-and-observability/  # Ch07: 事件流、CLI/GUI、Trace & Eval
│   ├── notes/             # 个人随笔 / 踩坑记录 / 源码拆解
│   └── adr/               # Architecture Decision Records（架构决策记录）
├── stages/                # 每章独立可运行的最小实战代码
├── src/                   # 中后期提炼出的可复用 Mini Agent SDK
└── evals/                 # 回归测试与评测用例
```

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 配置模型 API（支持 OpenAI / DeepSeek / OpenRouter / Ollama 等兼容协议）
cp .env.example .env

# 3. 本地启动教程网站
npm run docs:dev

# 4. 运行第 1 阶段实战代码
npm run stage:01
```

## Git 追踪约定

- **Commit 前缀**：`feat(stage-02): ...` / `docs(ch02): ...` / `note: ...` / `adr: ...`
- **里程碑 Tag**：每完成一章打一个 Tag（如 `stage-01`、`stage-02`），便于随时 `git diff` 回顾演进细节。
