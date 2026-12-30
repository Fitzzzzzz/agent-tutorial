# 00. 从 Hugging Face 下载与本地部署 Qwen 模型

> 本章为第 2 篇前置环境准备，无新增 TypeScript 源码；完成本章后，你将在本机拥有一个可直接对话、完全离线运行的 OpenAI 兼容 Qwen 推理端点（`http://127.0.0.1:8080/v1`），供 `gateway/01` ~ `gateway/05` 全程实测使用。

## 在这章你会看到什么

在动手写推理网关之前，我们先把最底层的「模型权重 + 推理引擎」在本地跑起来，亲眼看一看一个大模型从 Hugging Face 仓库里的静态文件，变成可响应 `/v1/chat/completions` 流式请求的服务，中间究竟发生了什么。

```agent-console
# 1) 从 Hugging Face 下载量化版 Qwen MLX 权重到本地目录（国内可按需加 HF_ENDPOINT 镜像）
$ HF_ENDPOINT=https://hf-mirror.com huggingface-cli download mlx-community/Qwen3-30B-A3B-4bit --local-dir ./models/Qwen3-30B-A3B-4bit
Fetching 14 files: 100%|████████████████████████████████| 14/14 [04:12<00:00,  0.06it/s]
./models/Qwen3-30B-A3B-4bit

# 2) 用标准 mlx_lm.server 启动本地 OpenAI 兼容推理服务（开启 Prefix KV Cache）
$ python3 -m mlx_lm server --model ./models/Qwen3-30B-A3B-4bit --host 127.0.0.1 --port 8080 --prompt-cache-size 4
INFO: Starting httpd at 127.0.0.1 on port 8080...

# 3) 验证模型列表与流式对话接口就绪
$ curl -s http://127.0.0.1:8080/v1/models
{"object": "list", "data": [{"id": "./models/Qwen3-30B-A3B-4bit", "object": "model"}]}
```

## 1. 为什么先在本地部署模型？

先说一个务实的结论：**客户端 Harness 直连上游云端 API 本身并不存在什么瓶颈。** 对绝大多数个人工具和常规应用而言，直接调用成熟的云端大模型 API 已经足够稳定、开箱即用。

我们在第 2 篇选择**本地部署开源模型并自己跑推理**，首要动机是**打开黑盒、深入理解完整 Agent 的端到端工作原理**：直连云端 API 时，Chat Template 渲染、Prefill / Decode 两阶段计算、KV Cache 复用与流式调度全都藏在服务端黑盒背后；亲手把模型部署到本地后，才能真正看见并实测推理侧的每一个环节。

如果从工程落地的角度权衡，私有化本地部署的优势和局限同样非常明确：

- **真实优势**：数据完全留在本地，**隐私与合规得到保障**；免去公网往返与云端排队抖动，**本地延迟更可控**；并且可以**完全断网离线使用**。
- **现实约束**：如果私有化部署同时还要保证**输出质量与推理性能**，会直接受限于两道硬天花板——**一方面受限于开源模型自身的能力上限**，**另一方面受限于本地拥有的硬件算力与显存条件**。

## 2. 选型：根据本机内存与算力挑选 Qwen 权重

正因为本地推理受限于“开源模型能力”与“本机显存/算力”这两道条件，去 Hugging Face 挑权重前必须先做一次显存算账，避免下回来却直接 OOM：

### 量化权重显存速算公式

```text
常驻权重显存 ≈ 总参数量(B) × (量化位数 / 8) × 1.15 ~ 1.25（量化 Scale/Zero-point 与运行时开销）
实际运行内存 ≈ 常驻权重显存 + KV Cache（随上下文长度和并发数增长） + 操作系统预留内存
```

- **Dense（稠密模型）vs MoE（混合专家模型，如 `30B-A3B` / `35B-A3B`）**：
  - **显存占用看总参数量**（如 `30B`、`35B`），因为所有专家权重都要常驻内存；
  - **解码速度（`tok/s`）看激活参数量**（如 `A3B` 表示每个 Token 只激活约 3B 参数），因此在 Apple Silicon 统一内存架构下，大内存机器跑 3-bit / 4-bit 量化版 Qwen MoE 能同时兼顾较高模型能力与 50~60+ `tok/s` 的流畅生成速度。

### 常见本机配置推荐（以 Apple Silicon + `mlx-lm` 为例）

| 本机统一内存 | 推荐权重规格（Hugging Face） | 预估权重体积 | 适用定位 |
| :--- | :--- | :--- | :--- |
| **16 GB** | `mlx-community/Qwen2.5-7B-Instruct-4bit` 或 `Qwen3-8B-4bit` | ~4.5 ~ 5 GB | 轻量实验、日常调试、流畅流式与基础工具调用 |
| **24 ~ 32 GB** | `mlx-community/Qwen3-14B-4bit` 或 `Qwen3-30B-A3B-3bit` | ~8 ~ 14 GB | 较好平衡质量与速度，适合完整跑通 Agent 多步循环 |
| **48 GB 及以上** | `mlx-community/Qwen3-30B-A3B-4bit`（或 3-bit / 4-bit `35B-A3B` MoE） | ~15 ~ 18 GB | 留足长上下文与 Prefix KV Cache 空间，实测效果最接近生产 |

> **如何挑选仓库格式？**
> - **macOS（Apple Silicon）+ `mlx-lm`**：在 Hugging Face 优先搜 `mlx-community/Qwen...`（已转好 MLX 量化格式，开箱即用）。
> - **Linux + NVIDIA GPU + `vLLM` / `SGLang`**：直接搜官方 `Qwen/` 仓库的原生 BF16 / FP8 / AWQ 权重。
> - **通用跨平台 + `llama.cpp` / `Ollama`**：搜带 `GGUF` 后缀的仓库（如 `Q4_K_M` 量化文件）。

## 3. 从 Hugging Face 下载模型权重

### 步骤 A：创建隔离的 Python 虚拟环境并安装工具

推荐使用独立 `venv`（或 `uv`）安装 `huggingface_hub` 与推理引擎 `mlx-lm`，避免污染系统 Python 环境：

```bash
# 创建并激活虚拟环境（推荐 Python 3.11+）
python3 -m venv .venv-mlx
source .venv-mlx/bin/activate

# 安装 Hugging Face CLI 与 Apple Silicon MLX 推理引擎
pip install -U "huggingface_hub[cli]" mlx-lm
```

### 步骤 B：下载权重到本地目录

用 `huggingface-cli download`（新版也提供简写 `hf download`）把权重完整拉到本地目录，天然支持断点续传：

```bash
# 方式 1：直连 Hugging Face 官方源
huggingface-cli download mlx-community/Qwen3-30B-A3B-4bit \
  --local-dir ./models/Qwen3-30B-A3B-4bit

# 方式 2：若直连较慢，可通过 HF_ENDPOINT 切换国内镜像站（同样支持断点续传）
HF_ENDPOINT=https://hf-mirror.com huggingface-cli download mlx-community/Qwen3-30B-A3B-4bit \
  --local-dir ./models/Qwen3-30B-A3B-4bit
```

> **提示**：如果你本机已经通过其他方式下载过 MLX 格式的 Qwen 权重目录，跳过下载步骤，直接在下一步把 `--model` 指向该本地目录即可。切记把 `./models/` 放在项目外或加入 `.gitignore`，避免几十 GB 的权重文件误入 Git。

### 解剖下载下来的模型目录：里面到底装了什么？

打开下载好的本地目录，你会看到一组非常标准的文件——理解它们，模型的黑盒就已经打开了一半：

```text
./models/Qwen3-30B-A3B-4bit/
├── config.json                    # 模型结构元数据（架构名、层数、隐藏维、quantization bits/group_size）
├── model-00001-of-00004.safetensors # 分片存储的模型权重张量（Safetensors 零拷贝安全格式）
├── ...
├── model.safetensors.index.json   # 张量名 → 分片文件名的索引表
├── tokenizer.json                 # BPE 词表与分词规则（把文本 ↔ token_id 双向编码）
├── tokenizer_config.json          # 特殊 Token 定义（bos / eos / tool_call 标记）
├── chat_template.jinja            # 核心！把 OpenAI messages[] 与 tools[] 渲染成模型认识的原始文本模板
└── generation_config.json         # 默认采样参数（temperature / top_p / top_k / eos_token_id）
```

其中 **`chat_template.jinja`** 对 Agent 至关重要：第 1 篇里我们发给模型的 `messages`（`system` / `user` / `assistant` / `tool`）和 `tools` JSON Schema，并不是模型原生就能看懂的——正是推理引擎在服务端读取 `chat_template.jinja`，把结构化 JSON 渲染成带 `<|im_start|>`、`<tool_call>` 等特殊标记的纯文本，再交给 `tokenizer.json` 切成 `token_id` 送入模型前向推理。

## 4. 启动本地推理引擎（暴露 OpenAI 兼容 API）

```mermaid
flowchart LR
  HF["Hugging Face 权重仓库"] -- "huggingface-cli download" --> Disk["本地 Safetensors + Tokenizer + Chat Template"]
  Disk -- "--model 加载至显存/统一内存" --> Engine["本地推理引擎 (mlx_lm.server / vLLM / Ollama)"]
  Engine -- "暴露 HTTP 127.0.0.1:8080/v1" --> Client["curl / 推理网关 (gateway:01) / Harness"]
```

### 方案 A（macOS Apple Silicon 主推）：`mlx_lm.server`

`mlx-lm` 内置了一个轻量级的 OpenAI 兼容 HTTP 服务器，原生支持流式 SSE、Tool Calling 与 Prefix Prompt Cache。既可以直接执行命令，也可以把路径写进 `.env` 后用仓库内置脚本一键启动：

```bash
# 方式 1：直接启动 mlx_lm.server
python3 -m mlx_lm server \
  --model ./models/Qwen3-30B-A3B-4bit \
  --host 127.0.0.1 \
  --port 8080 \
  --prompt-cache-size 4

# 方式 2：在 .env 配置 LOCAL_MODEL_PATH / LOCAL_MLX_PYTHON 后一键启动
npm run gateway:00
```

几个在后续网关实验中非常有用的启动参数（可通过 `python3 -m mlx_lm server --help` 查看完整列表）：

| 参数 | 作用说明 |
| :--- | :--- |
| `--model <path_or_repo>` | 本地权重目录路径，或 Hugging Face 仓库 ID（若传仓库 ID 且本地未缓存会自动下载） |
| `--host` / `--port` | 监听地址与端口，默认 `127.0.0.1:8080`（仅监听本机回环，安全可控） |
| `--prompt-cache-size <N>` | 最多缓存多少条不同前缀的 KV Cache（开启后，Agent 多轮对话复用相同 System Prompt 可显著降低 TTFT） |
| `--prompt-cache-bytes <B>` | 限制 Prefix Cache 的最大内存占用上限，防止长对话撑爆内存 |
| `--prefill-step-size <N>` | Prefill 分块处理的 Token 步长，影响长 Prompt 首次填充时的内存峰值 |
| `--decode-concurrency <N>` | 允许同时并发解码的请求槽位数 |

### 方案 B（跨平台替代）：vLLM / Ollama

如果你在 Linux + NVIDIA GPU 环境，或希望用更零配置的方式运行，同样可以无缝对接后续全部网关章节（因为协议完全一致）：

```bash
# Linux + NVIDIA GPU（vLLM，默认端口 8000）
vllm serve Qwen/Qwen3-8B \
  --host 127.0.0.1 --port 8000 \
  --enable-prefix-caching \
  --enable-auto-tool-choice --tool-call-parser hermes

# 通用零折腾（Ollama，默认端口 11434）
ollama pull qwen3:8b
ollama serve
```

## 5. 三条命令做本地冒烟验证

推理引擎启动完成后，另开一个终端依次跑这 3 条 `curl`，确认本地模型服务已经完全就绪：

```bash
# 1) 检查模型列表，记下返回的 data[0].id（后面写进 model 字段）
curl -s http://127.0.0.1:8080/v1/models

# 2) 非流式对话冒烟测试
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "./models/Qwen3-30B-A3B-4bit",
    "messages": [{"role": "user", "content": "用一句话说明什么是 KV Cache。"}],
    "max_tokens": 128
  }'

# 3) 流式 SSE + include_usage 冒烟测试（观察逐 chunk 输出与末尾 usage / cached_tokens）
curl -N http://127.0.0.1:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "./models/Qwen3-30B-A3B-4bit",
    "stream": true,
    "stream_options": {"include_usage": true},
    "messages": [{"role": "user", "content": "用两句话介绍推理网关的作用。"}],
    "max_tokens": 128
  }'
```

如果第 3 条命令能看到 `data: {"choices":[{"delta":...}]}` 逐段流式吐出，并在末尾看到包含 `prompt_tokens`、`completion_tokens` 的 `usage` 字段，说明你的本地推理引擎已经 100% 就绪。

## 接下来做什么

现在你已经在本地跑起了一个真实、完全可控、可断网运行的 Qwen 推理引擎，但目前客户端还只能直接打到 `127.0.0.1:8080/v1`，既看不到每次请求的 TTFT / TPOT / 吞吐统计，也缺乏统一的访问日志与断连取消观测。

下一章 [01. 本地推理引擎与最小透明代理](/gateway/01-minimal-proxy/)，我们将在客户端与这个本地推理引擎之间架起第一层 TypeScript 零缓冲透明代理，正式开启推理网关的渐进演进。
