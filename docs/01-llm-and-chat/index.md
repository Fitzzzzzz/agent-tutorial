# 01. LLM API 与多轮 Chatbot

> 对应源码：`stages/01-chatbot/index.ts`

## 本节目标

在进入真正的 Agent 之前，先亲手验证两个最基础的事实：

1. 通过 OpenAI 兼容协议接入任意大模型，实现**流式输出（Streaming）**。
2. 理解 LLM API 的**无状态特性**：客户端只要维护一个 `messages` 数组，就能实现多轮对话。

## 核心实现

### 1. 初始化 OpenAI 兼容客户端

通过 `baseURL` 环境变量即可无缝切换 OpenAI、DeepSeek、通义千问、OpenRouter 或本地 Ollama：

<<< @/../stages/01-chatbot/index.ts#client-setup

### 2. 无状态多轮对话循环

每一轮都把完整的 `messages` 发送给模型，并将流式拼接出的回复再 `push` 回 `messages`：

<<< @/../stages/01-chatbot/index.ts#chat-loop

## 动手运行

```bash
# 确保已复制 .env.example 为 .env 并填入 LLM_API_KEY
npm run stage:01
```

## 本节局限性（为什么它还不是 Agent？）

试着问它两个问题：
1. “当前目录下有哪些文件？”
2. “帮我查一下今天 `package.json` 里的版本号是多少？”

它会坦白自己看不到本地环境，或者直接编造。因为它只有「语言推理」能力，缺少**感知外部环境并采取行动的闭环**——这正是下一章 [02. 最小 Agent Loop](/02-agent-loop/) 要解决的质变点。
