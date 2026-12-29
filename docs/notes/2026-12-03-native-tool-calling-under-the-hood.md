# 原生 Tool Calling 的底层原理：为什么它和手工拼 Prompt 不一样？

- **日期**：2026-12-03
- **起因**：在写完 Stage 02 的 [`callLLMWithStream`](/harness/02-agent-loop/) 后产生的两个连环问题：
  1. 调用模型时要把 `toolDefinitions` 传过去，模型会返回 `tool_calls`——这是不是说明大模型在训练时就学过工具调用？老模型是不是不支持？
  2. 既然推理网关底层也是把 `tools` 拼进提示词，那它和我们在 System Prompt 里手工写 `<tool_call>` 约定有什么本质区别？

## 1. 原生 Tool Calling 是「训练 + 推理网关」三层配合的产物

我们在代码里只传了一个 `tools` JSON 数组，收到了结构化的 `delta.tool_calls`，但服务端内部实际经历了 3 步协同：

```mermaid
flowchart LR
  App["Agent 运行时<br/>传入 messages + tools JSON"]
  GW_In["推理网关 (输入侧)<br/>按模型专属 Chat Template<br/>渲染为含 Special Token 的序列"]
  LLM["大模型 (SFT / RL 后训练)<br/>识别工具说明书，输出特殊控制符<br/>+ 符合 Schema 的参数"]
  CD["解码器约束 (可选)<br/>Constrained Decoding<br/>屏蔽违反 Schema 的 Token"]
  GW_Out["推理网关 (输出侧)<br/>按 Special Token 实时分流<br/>content vs delta.tool_calls"]

  App --> GW_In --> LLM
  LLM <--> CD
  LLM --> GW_Out --> App
```

1. **推理网关的 Chat Template 渲染**：服务端收到 `tools` 参数后，按该模型训练时约定的模板把工具说明书注入提示词（带专用控制符）。
2. **模型的后训练（Post-training：SFT + RL）**：现代模型吃过海量样本，学会了何时调工具、何时直接回答、如何按 Schema 生成参数，以及如何读取 `role: "tool"` 回喂结果（含错误自愈）。
3. **推理网关的反解析分流**：模型吐出工具调用特殊 Token 时，推理网关在服务端直接拦截，拆成标准响应里的 `delta.tool_calls` 和 `finish_reason: "tool_calls"`，而不会混进普通文本 `delta.content`。

## 2. 老模型不支持原生 `tools` 参数，就做不了 Agent 吗？

分两层看：

- **原生 `tools` 参数确实依赖模型训练**：早期或未做 Function Calling 微调的模型（如最早期的 GPT-3、LLaMA 2、部分老版本小模型），传 `tools` 参数通常会直接报 400 或被模型无视。
- **但依然可以用「Prompt 文本模拟（ReAct 协议）」兜底**：这也是 2023 年原生 Tool Calling 普及前的主流做法：
  1. 不传 `tools` 参数，手工把工具清单和格式约定写进 `system` Prompt（例如要求模型输出 `<tool_call>{"name":"read_file","arguments":{...}}</tool_call>`）；
  2. 客户端从普通文本流 `delta.content` 里用正则/XML 状态机抠出工具名和参数；
  3. 本地执行后，拼成 `Observation: <工具输出>` 作为一条普通 `user` 消息喂回继续循环。

## 3. 核心追问：推理网关拼模板 vs 手工拼 System Prompt，本质区别在哪？

从 Transformer 最终吃进去的 Token 序列来看，**两者确实都是在“往输入里拼工具描述”**。但工程可靠性差一个量级，根源在于 4 个底层差异：

| 维度 | 推理网关 + 原生 `tools`（工业标准版） | 手工拼 System Prompt（纯文本土协议） |
| :--- | :--- | :--- |
| **Token 隔离** | 使用词表预留的 **Special Token**（单个不可拆分 ID），普通用户输入文本无法直接伪造，天然实现控制信道与数据信道隔离 | `<tool_call>` 只是普通字符拆出的子词，用户讨论代码或 XML 时极易误触发解析器 |
| **训练分布对齐** | Chat Template 与模型 SFT/RL 训练数据**逐 Token 一致**（In-Distribution），具备极强“肌肉记忆”，且天然理解 `role: "tool"` 边界 | 依赖临时上下文学习（In-Context Learning），长对话或参数含多行代码/转义引号时容易格式漂移 |
| **解码与流式能力** | 推理引擎知晓 JSON Schema，可开启 **Constrained Decoding** 保证语法 100% 合法；服务端直接分流 `content` / `tool_calls` 并生成 `tool_call_id` | 推理引擎只当普通聊天自由采样；客户端要自己写脆弱的流式缓冲状态机，防止半截标签漏印到屏幕 |
| **跨模型可移植性** | 屏蔽了各家模型的内部方言（DeepSeek / Qwen / Llama 3 模板各异），业务代码统一传 `tools` JSON | 换模型后往往需要重新调提示词和解析正则 |

## 4. 一句话沉淀

> **手工拼 Prompt 是在纯文本层临时约定一套土协议；而原生 Tool Calling 是把这套协议固化进词表 Special Token、用海量后训练数据强化对齐，并配合推理引擎做解码硬约束与流式分流后的工业化标准版。**
