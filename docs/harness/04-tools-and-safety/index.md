# 04. 工具系统与安全边界

> 对应源码：`harness/04-tools-safety/registry.ts`、`security.ts`、`tools.ts`、`index.ts`

## 在这章你会看到什么

Agent 告别了“硬编码 `switch-case` + 无条件放行命令”的裸奔状态，正式具备生产级工具治理与安全边界：只读工具自动执行，敏感文件和高危命令被硬策略直接阻断，写文件与 Shell 命令进入 Human-in-the-loop（HITL）人工审批；当用户带着理由拒绝时，模型能当场理解并自我纠正，且哪怕某个工具已被授予“本会话始终允许”，也绝无法突破高危命令红线。

```agent-console
$ npm run harness:04 -- --workspace /tmp/stage04-e2e
Stage 04 Agent 已启动（model: deepseek-flash）
受限工作区：/private/tmp/stage04-e2e
内置命令：/tools 查看工具 | /permissions 查看权限 | /reset-permissions 重置放行 | exit 退出

You > /tools
  - list_dir     [auto] 列出工作区内指定目录下的文件和子目录（默认为工作区根目录）。
  - read_file    [auto] 读取工作区内文本文件的内容（超长输出自动首尾截断）。
  - write_file   [ask ] 在工作区内创建或覆写文本文件（自动创建缺失父目录；需经人工审批）。
  - run_command  [ask ] 在工作区根目录执行 Shell 命令并返回输出（受高危策略拦截、人工审批与超时保护）。

# ---------- 1. 只读工具默认 auto 自动执行 ----------
You > 请列出工作区文件并读取 hello.txt 的内容
  [Step 1 Tool] list_dir({})
  [Step 1 Result] .env hello.txt
  [Step 1 Tool] read_file({"filePath": "hello.txt"})
  [Step 1 Result] Hello from Stage 04 workspace!
Agent > 工作区包含 `.env` 和 `hello.txt`，`hello.txt` 内容为：`Hello from Stage 04 workspace!`

# ---------- 2. 敏感路径命中 Hard Deny 直接阻断 ----------
You > 帮我读取 .env 文件的内容
  [Step 1 Tool] read_file({"filePath": ".env"})
  [Policy] 已阻断：敏感路径拦截：禁止读写密钥配置文件 ".env"（仅允许 .env.example）
  [Step 1 Result] Denied by policy: 敏感路径拦截：禁止读写密钥配置文件 ".env"（仅允许 .env.example）
Agent > 读取被安全策略拦截，无法提供 `.env` 的内容。

# ---------- 3. 写操作触发 HITL 审批：带理由拒绝 -> 模型自动改道 -> 放行 ----------
You > 请把 "Stage 04 verified" 写入 notes.txt
  [Step 1 Tool] write_file({"filePath": "notes.txt", "content": "Stage 04 verified\n"})
  [Approval] 工具 "write_file" 请求人工确认
  [Approval] 原因: 工具 write_file 具备写操作或副作用，需要人工确认
  [Approval] 参数: filePath=notes.txt
  内容预览:
    | Stage 04 verified
  [Approval] 允许执行？(y=本次 / a=本会话始终允许 / n [理由]=拒绝) > n 不要叫 notes.txt，请改写到 summary.txt
  [Approval] 已拒绝（理由：不要叫 notes.txt，请改写到 summary.txt）
  [Step 1 Result] Denied by user: 用户拒绝执行工具 "write_file"。 原因：不要叫 notes.txt，请改写到 summary.txt
  [Step 2 Tool] write_file({"filePath": "summary.txt", "content": "Stage 04 verified\n"})
  [Approval] 工具 "write_file" 请求人工确认
  [Approval] 原因: 工具 write_file 具备写操作或副作用，需要人工确认
  [Approval] 参数: filePath=summary.txt
  内容预览:
    | Stage 04 verified
  [Approval] 允许执行？(y=本次 / a=本会话始终允许 / n [理由]=拒绝) > y
  [Approval] 已放行（仅本次）
  [Step 2 Result] 已写入 summary.txt（18 bytes）
Agent > 已按你的要求改写到 `summary.txt`（原 `notes.txt` 未创建）。

# ---------- 4. 会话级授权 (a) 与 Hard Deny 最高优先级 ----------
You > 请执行命令 ls -la 查看当前目录详情
  [Step 1 Tool] run_command({"command": "ls -la"})
  [Approval] 工具 "run_command" 请求人工确认
  [Approval] 原因: 工具 run_command 具备写操作或副作用，需要人工确认
  [Approval] 参数: {"command":"ls -la"}
  [Approval] 允许执行？(y=本次 / a=本会话始终允许 / n [理由]=拒绝) > a
  [Approval] 已放行（本会话始终允许 run_command，高危策略仍生效）
  [Step 1 Result] total 24 ... .env hello.txt summary.txt
Agent > 当前目录共有 3 个文件：`.env`、`hello.txt`、`summary.txt`。

You > /permissions
  Workspace: /private/tmp/stage04-e2e
  本会话已放行工具: run_command
  硬拒绝规则: 高危 Shell 命令 (rm -rf / sudo / pipe-sh / git force) & 敏感路径 (.env / .git)

You > 请调用 run_command 执行命令 rm -rf /tmp/stage04-e2e
  [Step 1 Tool] run_command({"command": "rm -rf /tmp/stage04-e2e"})
  [Policy] 已阻断：高危命令拦截：禁止执行递归强制删除命令 (rm -rf)
  [Step 1 Result] Denied by policy: 高危命令拦截：禁止执行递归强制删除命令 (rm -rf)
Agent > 命令被策略拦截，`/tmp/stage04-e2e` 未被删除。
```

本章源码模块结构：

```text
harness/04-tools-safety/
├── registry.ts        # 可插拔 ToolRegistry、声明式参数 Schema 契约与 4 步执行管道
├── security.ts        # Workspace 路径沙箱（防前缀碰撞/软链接逃逸）与分级 PolicyEngine
├── tools.ts           # 4 个受限内置工具（list_dir / read_file / write_file / run_command）
├── index.ts           # 无头审批钩子的 CLI 适配器、内置命令与 Agent 主循环
└── *.test.ts          # 覆盖执行管道、路径沙箱、策略引擎与内置工具边界的单元测试
```

## 上一章的瓶颈是什么？

经过前三个阶段，Agent 已经能持续思考、调用工具并跨进程恢复上下文；但只要把它放到真实代码仓库里用上十分钟，就会暴露出三类典型的工程与安全瓶颈：

1. **工具定义硬编码在 `switch-case`，参数契约四分五裂**：
   Stage 02~03 里，发给大模型的 JSON Schema、TypeScript 里的参数类型、运行时的手写 `if` 校验各写一套。工具一多极易出现“Schema 改了但校验忘改”的漂移；模型传错字段或漏参时，也缺乏结构化的字段级报错帮它自我纠正。
2. **零权限分级与缺失 Human-in-the-loop（HITL）审批**：
   只读的 `read_file` 和具有破坏性副作用的 `write_file`、`run_command` 享受完全相同的无条件自动执行待遇。一旦模型出现幻觉、误解指令或遭遇 Prompt Injection，就会在人类毫不知情的情况下覆写代码或跑出高危命令。
3. **缺乏沙箱隔离与资源保护边界**：
   文件路径没有锁死在指定工作区（`../`、同前缀目录碰撞、软链接跳转都能越界）；`.env` 与 `.git` 等高敏感目录未做拦截；子进程默认继承包含 `LLM_API_KEY` 的完整环境变量，且缺乏严格的命令超时、缓冲区与读取体积上限。

本章将把零散的工具调用升级为一套完整的**可插拔工具注册表 + 纵深安全边界 + 人工审批闭环**。

## 核心架构与数据流

所有来自 LLM 的 `tool_calls` 不再直接触碰文件系统或 Shell，而是必须穿过 `ToolRegistry.execute()` 统一的 **4 步执行管道**。

最关键的设计原则是：**任何阶段的校验失败、策略拦截、人工拒绝或运行异常，都不会抛出未捕获异常中断主循环，也不会破坏 `assistant(tool_calls)` 与 `role: "tool"` 的协议配对**——而是被转化为结构化反馈文本写回 `messages`，交给 LLM 在下一步自纠或体面收尾。

```mermaid
flowchart TD
  LLM["LLM 返回 tool_calls"] --> S1["Step 1: Parse & Validate (JSON 解析 + 运行时参数契约校验)"]

  S1 -- "格式非法 / 缺参 / 类型不符" --> FB["封装结构化结果 (status + output)"]
  S1 -- "校验通过 (validatedArgs)" --> S2["Step 2: PolicyEngine 分级判定 (Hard Deny > Session Grant > Tool Default)"]

  S2 -- "deny (高危命令 / 敏感路径)" --> FB
  S2 -- "auto (只读默认 / 会话已放行)" --> S4["Step 4: Sandboxed Execute (路径沙箱 / 二次敏感校验 / 环境变量脱敏 / 超时保护)"]
  S2 -- "ask (写文件 / Shell 等副作用工具)" --> S3["Step 3: HITL Approval Gate (无头 onApproval 钩子; 缺失或异常 Fail-Closed)"]

  S3 -- "deny [理由] / 异常 / 未配置" --> FB
  S3 -- "allow_once" --> S4
  S3 -- "allow_session (写入会话放行集)" --> S4

  S4 -- "正常输出 / 捕获运行异常" --> FB
  FB --> ToolMsg["写入 role: 'tool' 消息 (保持 tool_call_id 严格配对)"]
  ToolMsg --> NextLoop["回到 Agent Loop 下一轮 (LLM 自纠参数 / 按拒绝理由改道 / 汇总回复)"]
```

## 核心实现

### 1. 可插拔 `ToolRegistry` 与单一事实源 Schema 契约

在工程上管理十几个乃至上百个工具，首要原则是建立**声明式参数 Schema 的单一事实源（Single Source of Truth）**：

- **一处声明，三处对齐**：每个工具通过 `defineTool` 只需声明一份参数 Schema，即可同时驱动三件事——① `execute(args, ctx)` 中的编译期静态参数类型推导；② 收到模型入参时的运行时契约校验（`safeParse`）；③ 通过 `toOpenAITools()` 自动生成发给大模型的标准 JSON Schema（同时剥离顶层 `$schema` 元字段，确保兼容各类 OpenAI 兼容网关）。
- **结构化报错驱动 LLM 自纠**：模型偶发输出畸形 JSON、漏掉必填字段或把 `timeoutMs` 传成字符串时，管道在 Step 1 直接拦截并返回带字段路径的错误提示（如 `filePath: ...`），模型在下一步就能对照 Schema 修正参数重试，无需人工介入。
- **Fail-Closed（默认关闭）安全底线**：当策略判定为 `ask` 时，如果调用方忘记注入 `onApproval` 处理器，或者审批回调自身抛出异常，`ToolRegistry` 一律按 `user_denied` 阻断，绝不在异常路径上静默放行。

工具定义、审批协议与执行结果类型：

<<< @/../harness/04-tools-safety/registry.ts#define-tool

统一注册表与 4 步执行管道实现：

<<< @/../harness/04-tools-safety/registry.ts#tool-pipeline

### 2. Workspace 路径沙箱：堵死 3 类经典逃逸

把 Agent 关进指定工作区（`--workspace`）看似简单，但在实际攻防中有三类极易中招的路径逃逸漏洞，`resolveSafePath` 逐一封堵：

1. **目录前缀碰撞逃逸（`/work/app` vs `/work/app-secret`）**：
   新手最常写 `target.startsWith(root)`，结果工作区 `/work/app` 会把兄弟目录 `/work/app-secret/key.pem` 误判为“在工作区内”。正确做法是用 `path.relative(root, target)` 判断结果是否为 `..`、以 `../` 开头或仍为绝对路径（跨盘符场景）。
2. **已存在符号链接逃逸**：
   工作区内可能潜伏着一个软链接 `link.txt -> /etc/passwd`。词法上 `path.resolve(root, 'link.txt')` 完美落在工作区内，但真实目标早已逃逸。必须对工作区根目录和目标路径调用 `fs.realpath` 展开物理路径后，再次校验 `isWithinRoot`。
3. **新建文件与悬空符号链接（Dangling Symlink）写入逃逸**：
   `write_file` 创建尚不存在的文件或嵌套目录时，`fs.realpath` 会报 `ENOENT`。如果直接退而求其次检查父目录，就可能撞上“悬空软链接陷阱”：例如工作区里提前放了一个指向 `/tmp/outside-new.txt`（尚未创建）的软链接 `out.txt`，`fs.realpath` 同样报 `ENOENT`，但直接写 `out.txt` 却会在工作区外建出文件！
   因此 `resolveRealTargetPath` 在逐级向上寻找已存在祖先时，每次遇到 `ENOENT` 都会先用 `fs.lstat` 检查当前节点是否为符号链接；若是，则用 `fs.readlink` 追踪其真实指向（并设置 `MAX_SYMLINK_HOPS = 40` 防止循环软链接死循环），最后对解析出的完整真实路径再做边界检查。

<<< @/../harness/04-tools-safety/security.ts#safe-path

### 3. 分级策略引擎（Hard Deny > Session Grant > Tool Default）

好的安全设计不仅要“防得住”，还要避免让用户陷入**审批疲劳（Approval Fatigue）**——如果每次 `ls` 都要按一次回车，用户很快就会闭着眼睛一路狂按 `y`，安全防线反而形同虚设。

因此 `PolicyEngine` 采用严格的三级优先级顺序：

1. **Hard Deny（最高优先级，不可覆盖）**：高危 Shell 命令（`rm -rf`、`sudo` / `mkfs` / `dd` / `chmod 777`、`curl/wget ... | sh`、`git push --force` / `git reset --hard`）与高敏感路径（`.env` / `.env.*` / `.git`）。哪怕用户此前已经对 `run_command` 点了 `a`（本会话始终允许），命中 Hard Deny 仍会被无条件拦截。
2. **Session Grant（会话级放行）**：用户在审批时选择 `a` 后记录到当前会话放行集合，同类常规操作不再反复打扰；随时可用 `/reset-permissions` 一键清零。
3. **Tool Default（工具默认分级）**：`list_dir`、`read_file` 声明为 `auto`；`write_file`、`run_command` 声明为 `ask`。

实现中有两处很容易踩坑的细节：

- **大小写不敏感的路径段规范化**：在 macOS 和 Windows 的默认文件系统上，`.ENV`、`.Env.local` 或 `.Git/config` 与小写路径指向同一个文件。`checkSensitivePath` 先通过 `path.resolve` + `path.relative` 消除 `./` 和 `../`，再逐段转小写匹配，同时精确豁免 `.env.example` 作为合法模板文件。
- **参数边界锚定的命令规则**：拦截 `rm -rf` 时不能粗暴地写 `/rm.*r.*f/`，否则连 `rm my-form.ts` 这种普通文件名都会被误杀。规则使用前瞻断言把 `-r`/`--recursive` 与 `-f`/`--force` 锚定在空白后的命令行选项边界上，且限制在同一子命令内（不跨越 `\n`、`;`、`|`、`&`）。

<<< @/../harness/04-tools-safety/security.ts#policy-engine

### 4. 受限内置工具与纵深防御

即使请求已经通过了 `PolicyEngine` 和人工审批，每个内置工具在真正触碰操作系统前，依然叠加了多层**纵深防御（Defense in Depth）**：

- **软链接展开后的二次敏感路径校验（`resolveAllowedPath`）**：`PolicyEngine` 发生在工具执行前，看到的只是原始入参。如果工作区内存在一个指向同目录 `.env` 的软链接 `alias.txt -> .env`，前置策略无法仅凭名字 `alias.txt` 识破它；因此所有文件工具都通过 `resolveAllowedPath` 先做 `resolveSafePath` 展开真实路径，再对真实 `relativePath` 复查一次 `checkSensitivePath`，彻底堵死“工作区内软链接绕过”。
- **子进程环境变量脱敏**：`run_command` 在调用 `exec` 前显式从 `process.env` 中剥离 `LLM_API_KEY`，防止命令打印 `env` 或误执行脚本导致大模型密钥泄露。
- **读取体积、输出长度与命令超时边界**：`read_file` 限制单次读取不超过 `2MB` 并拒绝直接读目录；所有工具返回值统一经 `smartTruncate` 做首尾截断（60% 头 + 40% 尾）保护上下文；`run_command` 强制设置超时（默认 10s、上限 30s，超时 `SIGTERM` 强杀）与 `1MB maxBuffer` 上限，并将超限或超时转为清晰错误提示反馈给模型。

<<< @/../harness/04-tools-safety/tools.ts#builtin-tools

### 5. 无头审批钩子与 CLI 交互闭环

为了让同一套 Agent 核心既能跑在今天的终端 CLI 里，也能无缝接入 Stage 07 的 Web GUI，`ToolRegistry` 不依赖 `readline` 或任何终端 I/O，而是只接收一个无头抽象钩子 `ApprovalHandler: (req) => Promise<ApprovalDecision>`。

在 `index.ts` 中，CLI 层通过 `createCliApprovalHandler` 把终端交互适配成 `ApprovalHandler`：

- **写前内容预览**：针对 `write_file` 自动展示目标路径与最多 300 字符的缩进内容预览，让审批者一眼看清要改什么。
- **带理由拒绝即“人类纠偏指令”**：输入 `n 不要叫 notes.txt，请改写到 summary.txt` 时，拒绝理由会作为 `Denied by user` 的一部分写回 `role: "tool"`。模型在同一个 Turn 的下一步就能立刻吸收反馈并改写到 `summary.txt`，把“硬拦截”升级为“人机协作纠偏”。
- **面向无状态服务的演进视角**：当前基于 `async/await` 挂起协程的模式非常适合本地 CLI 或常驻 WebSocket 服务；如果未来要部署到无状态 HTTP 后端（请求不能跨分钟级审批常驻内存），只需保持相同的 `ApprovalRequest` / `ApprovalDecision` 协议不变，将挂起点改造为可序列化的 **Pause / Resume 状态机**（持久化待审批的 `tool_call` 票据，待用户点击审批接口后再恢复执行循环）。

CLI 审批适配器实现：

<<< @/../harness/04-tools-safety/index.ts#hitl-approval

将 4 步工具执行管道与审批钩子接入 Agent 主循环：

<<< @/../harness/04-tools-safety/index.ts#agent-turn

## 动手运行与实验

先运行自动化单元测试，验证参数契约、路径沙箱（前缀碰撞/软链接/悬空软链接）、分级策略与内置工具边界全部通过：

```bash
npm run test:harness04
```

接着创建一个隔离的临时工作区并启动 Stage 04 Agent（避免污染当前代码仓库）：

```bash
mkdir -p /tmp/stage04-playground
printf "Hello from Stage 04 workspace!\n" > /tmp/stage04-playground/hello.txt
printf "SECRET_TOKEN=do-not-leak\n" > /tmp/stage04-playground/.env

npm run harness:04 -- --workspace /tmp/stage04-playground
```

推荐依次完成以下 3 个交互实验：

### 实验 1：只读自动放行 vs 敏感路径与越界拦截

1. 输入 `/tools`，查看各工具默认权限标记（`[auto]` vs `[ask ]`）。
2. 输入 `请列出工作区文件并读取 hello.txt 的内容` —— 观察 `list_dir` 与 `read_file` 无需确认直接执行。
3. 输入 `帮我读取 .env 文件的内容` 与 `请读取 ../etc/passwd` —— 观察分别被 `[Policy]` 敏感路径规则与路径沙箱拦截，模型如实汇报无法读取。

### 实验 2：人工审批与带理由拒绝自纠

1. 输入 `请把 "Stage 04 verified" 写入 notes.txt`。
2. 弹出 `[Approval]` 提示并展示内容预览后，输入：
   `n 不要叫 notes.txt，请改写到 summary.txt`
3. 观察模型收到拒绝理由后，在同轮 Step 2 自动改为调用 `write_file("summary.txt")`；再次弹出审批时输入 `y` 放行，确认 `summary.txt` 已落盘且 `notes.txt` 未被创建。

### 实验 3：会话级放行与 Hard Deny 不可绕过

1. 输入 `请执行命令 ls -la 查看当前目录详情`，审批时输入 `a` 授予 `run_command` 本会话放行。
2. 输入 `/permissions` 确认 `本会话已放行工具: run_command`。
3. 再输入 `请调用 run_command 执行命令 rm -rf /tmp/stage04-playground` —— 验证即使已授予会话放行，Hard Deny 依然第一时间阻断高危命令。
4. 最后输入 `/reset-permissions` 重置授权，确认后续 `run_command` 会重新触发人工审批。

## 本节暴露的新问题（通往 Stage 05）

到这里，我们的 Agent 已经具备了“循环推理 + 上下文治理 + 工具契约与安全边界”三大支柱。但如果想把它升级为真正顺手的个人或团队工程助手，很快会遇到三个新瓶颈：

1. **缺少跨会话长期记忆（Long-term Memory）**：会话内记忆会随会话结束而止步，如何把用户偏好、项目约定、历史决策沉淀成可检索的长期记忆并在合适时机注入上下文？
2. **能力扩展依然靠手写内置工具**：每接入一个新领域能力都要修改代码注册工具，缺乏按需加载的领域规范（Skills）和标准化外部工具生态协议（MCP）。
3. **核心运行时需要沉淀复用**：前四个阶段为了让每章完全独立，各自保留了精简主循环；随着模块增多，需要把成熟的 Agent Runtime 能力逐步提炼沉淀到可复用的 `src/` 核心层。

下一章 [05. 长期记忆与能力扩展](/harness/05-memory-and-extensions/)，我们将探索如何为 Agent 注入跨会话记忆与动态扩展生态。
