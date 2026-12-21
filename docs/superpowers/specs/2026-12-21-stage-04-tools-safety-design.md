# Stage 04：工具系统与安全边界 — 设计规格

- **日期**：2026-12-21
- **目标范围**：`stages/04-tools-safety/`（独立可运行最小闭环代码）+ `docs/04-tools-and-safety/index.md`（主线教程）+ `docs/.vitepress/grammars/agent-console.json`（语法高亮补充）+ `package.json`（依赖与脚本注册）
- **范围定位**：聚焦工具系统与安全边界核心，保留精简版流式 Agent Loop 与步数熔断，不重复堆砌 Stage 03 的 JSONL 持久化与上下文压缩代码，将源码控制在约 350~450 行。

---

## 1. 目标与核心问题

Stage 01 ~ 03 的工具实现存在三个典型工程隐患：

1. **工具注册与参数校验脆弱**：工具定义与执行靠 `switch-case` 硬编码，参数 Schema 与运行时校验分散维护，字段错误只能靠零散 `if` 判断。
2. **无权限分级与人工确认（HITL）**：一旦引入写文件或 Shell 命令工具，模型可以在无人确认的情况下直接修改磁盘或执行破坏性操作。
3. **缺少运行时安全护栏**：没有严格的 Workspace 路径边界防护（包括前缀碰撞与符号链接逃逸）、没有敏感文件访问拦截、缺乏可配置的超时保护。

Stage 04 通过 **可插拔工具注册表 + 分级安全策略引擎 + 无头审批门控 + Workspace 路径沙箱** 完整解决上述问题。

---

## 2. 架构与模块边界

采用「**分层管道 + 无头审批钩子（Headless Approval Handler）**」架构，核心执行引擎与终端 I/O（`readline` / `console`）完全解耦：

```text
stages/04-tools-safety/
├── registry.ts   # ToolRegistry、defineTool 工厂、运行时参数校验、JSON Schema 导出、4 步执行管道
├── security.ts   # Workspace 路径沙箱（防 ../ 与 symlink 逃逸）、PolicyEngine（auto/ask/deny + 会话放行）
├── tools.ts      # 注册 4 个内置工具（list_dir / read_file / write_file / run_command）及超时/截断护栏
└── index.ts      # 精简流式 Agent Loop、CLI 审批适配器（readline）与斜杠命令
```

### 2.1 `registry.ts` — 工具契约与统一执行管道

- **工具定义契约**：
  - 使用 `zod`（v4）作为代码实现的 Schema 工具，通过 `defineTool()` 实现单一事实源（同步产出 TypeScript 类型推导、运行时参数校验与 OpenAI `tools` JSON Schema）。
  - 导出给 OpenAI 兼容协议的 JSON Schema 通过 `z.toJSONSchema(schema)` 生成，并剥离顶层 `$schema` 元字段以保持协议兼容性。
  - 每个工具声明：`name`、`description`、`parameters`、`defaultPermission`（`'auto' | 'ask' | 'deny'`）、`execute(args, ctx)`。
- **核心上下文（`ToolContext`）**：
  - `workspaceRoot: string`（已通过 `fs.realpath` 规范化的工作区绝对路径）。
- **审批钩子接口（无头解耦）**：
  ```ts
  export type ApprovalDecision =
    | { decision: 'allow_once' }
    | { decision: 'allow_session' }
    | { decision: 'deny'; reason?: string };

  export interface ApprovalRequest {
    toolName: string;
    args: Record<string, unknown>;
    reason: string;
  }

  export type ApprovalHandler = (req: ApprovalRequest) => Promise<ApprovalDecision>;
  ```
- **统一 4 步执行管道（`ToolRegistry.execute`）**：
  每次 `tool_call` 顺序经过以下 4 步，返回结构化结果对象 `{ output: string; status: 'ok' | 'validation_error' | 'policy_denied' | 'user_denied' | 'execution_error' }`，绝不将工具级错误作为未捕获异常打崩主循环：
  1. **Parse & Validate**：查找工具、解析 JSON、校验参数契约；失败返回清晰字段级错误字符串（`Error: 参数校验失败: ...`），便于模型自纠重试。
  2. **Policy Evaluate**：调用 `PolicyEngine.evaluate(tool, parsedArgs)`；返回 `deny` 时直接阻断并返回原因（`Denied by policy: ...`）。
  3. **HITL Approval Gate**：当策略结果为 `ask` 时，调用外部注入的 `ApprovalHandler` 挂起等待人工决策：
     - 未注入 `ApprovalHandler` 时按安全默认（Fail-Closed）直接拒绝。
     - `allow_once`：仅放行本次调用。
     - `allow_session`：调用 `policy.allowForSession(tool.name)` 记录本会话放行并执行。
     - `deny`：返回 `Denied by user: <reason>` 给模型，使模型获知拒绝原因并尝试替代方案。
  4. **Sandboxed Execute**：调用 `tool.execute(parsedArgs, ctx)`，捕获所有运行时异常并返回可读 `Error: ...`。

### 2.2 `security.ts` — Workspace 路径沙箱与策略引擎

#### A. 路径沙箱（`resolveSafePath(workspaceRoot, targetPath)`）

1. 将 `workspaceRoot` 规范化为真实路径（`fs.realpath`）。
2. 将 `targetPath` 基于 `realRoot` 解析为绝对路径 `resolved`。
3. 先做词法边界检查：计算 `rel = path.relative(realRoot, resolved)`，若 `rel.startsWith('..') || path.isAbsolute(rel)`，立即抛出越界错误（避免 `startsWith` 在 `/work/app` vs `/work/app-secret` 场景下的前缀碰撞漏洞）。
4. 再做真实路径解析防符号链接逃逸：
   - 若 `resolved` 已存在：直接 `fs.realpath(resolved)` 并再次校验边界。
   - 若 `resolved` 尚未创建（如 `write_file` 新建多层目录文件）：沿父目录逐级向上查找最近的已存在祖先目录，对其做 `fs.realpath`，再拼接剩余路径段后重新校验边界。
5. 返回 `{ absolutePath, relativePath }`。

#### B. 策略引擎（`PolicyEngine`）

判定优先级严格从高到低，**硬拒绝规则不可被会话放行覆盖**：

1. **硬拒绝规则（Hard Deny）**：
   - **高危 Shell 命令规则**（作用于 `run_command` 的 `command` 参数）：
     - 递归强制删除：包含 `rm` 且带递归强制标志（如 `-rf`、`-fr`、`-r -f`、`--recursive` 与 `--force` 组合）
     - 提权与系统破坏：`sudo`、`mkfs`、`dd if=`、`chmod 777`、`chown -R`
     - 远程脚本管道执行：`curl ... | sh/bash`、`wget ... | sh/bash`
     - 高危 Git 覆盖：`git push --force` / `git push -f`、`git reset --hard`
   - **敏感路径规则**（作用于 `read_file` / `write_file` / `list_dir` 的路径参数）：
     - 先基于 `workspaceRoot` 规范化路径（防止 `./.env`、`a/../.env` 绕过），再按路径段检查：
     - 禁止访问任意目录下的 `.env` 及 `.env.*`（显式放行 `.env.example`）
     - 禁止访问 `.git` 目录及其内部文件（如 `.git/config`、`.git/objects/...`）
2. **会话放行缓存（Session Grants）**：
   - 若 `sessionAllowedTools.has(tool.name)`，直接返回 `{ action: 'auto', reason: '已在本会话授权放行' }`。
3. **工具默认权限（Default Permission）**：
   - 返回工具自身声明的 `auto` / `ask` / `deny`。

同时提供 `allowForSession(toolName)`、`listSessionGrants()`、`resetSessionGrants()` 供 CLI 命令观测与重置。

### 2.3 `tools.ts` — 4 个内置工具

保留并复用首尾保留截断函数 `smartTruncate`（4000 字符，60% 头部 + 40% 尾部）：

| 工具名 | 默认权限 | 参数 | 安全与执行行为 |
| :--- | :--- | :--- | :--- |
| `list_dir` | `auto` | `dirPath?: string`（默认 `.`） | 经 `resolveSafePath` 校验；过滤 `node_modules` 与 `.git`；按目录/文件格式化列出 |
| `read_file` | `auto` | `filePath: string` | 经 `resolveSafePath` 校验；读取 UTF-8 文本并做 `smartTruncate` |
| `write_file` | `ask` | `filePath: string`, `content: string` | 经 `resolveSafePath` 校验；自动 `fs.mkdir(..., { recursive: true })` 创建父目录；写入文件并返回写入字节数与相对路径 |
| `run_command` | `ask` | `command: string`, `timeoutMs?: number`（默认 `10000`，范围 `1000..30000`） | 固定在 `ctx.workspaceRoot` 执行；开启 `timeout` 与 `maxBuffer: 1MB`；超时后返回明确超时错误；输出做 `smartTruncate` |

### 2.4 `index.ts` — CLI 运行入口与交互体验

- **启动参数**：支持 `--workspace <dir>`（默认 `process.cwd()`），启动时通过 `fs.realpath` 校验目录存在性并打印当前受限工作区路径。
- **内置斜杠命令**：
  - `/tools`：列出所有已注册工具、默认安全级别与简要说明
  - `/permissions`：展示当前 Workspace 边界、会话已放行工具列表与硬拒绝规则概要
  - `/reset-permissions`：清空本会话已放行授权
  - `exit` / `quit`：退出
- **HITL 终端审批交互**：
  - 打印清晰的 `[Approval]` 请求块：工具名、触发原因、格式化参数预览（`write_file` 对超长内容展示前 300 字符 + 总字符数，不刷屏）。
  - 提示用户输入：`[Approval] 允许执行？(y=本次允许 / a=本会话始终允许 / n [理由]=拒绝) > `
  - 支持直接输入 `n` 或 `n 不要修改原文件，改写到 demo.txt`，将拒绝理由透传回模型。
  - 默认策略 Fail-Closed：空输入或不可识别输入视为拒绝。
- **事件输出前缀**：
  - `[Step N Tool]`、`[Step N Result]`（沿用既有规范）
  - `[Policy]`（策略拒绝提示）、`[Approval]`（审批提示与结果）、`[熔断]`（步数上限）

---

## 3. 文档与语法高亮规范

1. **教程文档（`docs/04-tools-and-safety/index.md`）**：
   - 严格遵循 `AGENTS.md` 的 7 段结构：开头源码索引 → `## 在这章你会看到什么`（真实运行 `agent-console` 实录）→ `## 上一章的瓶颈是什么？` → `## 核心架构与数据流`（Mermaid 4 步管道与策略决策流）→ `## 核心实现`（全部通过 VitePress `<<< @/../stages/04-tools-safety/...#region` 引用）→ `## 动手运行与实验` → `## 本节暴露的新问题`。
   - **概念解耦要求**：文档正文聚焦于「工具契约、单一事实源 Schema 与运行时参数校验」等通用 Agent 架构概念，**不引入、不强调 Zod 等具体第三方校验库名词**（Zod 仅作为 TypeScript 源码里的具体实现工具自然呈现，而非 Agent 必需概念）。
2. **语法高亮（`docs/.vitepress/grammars/agent-console.json`）**：
   - 补充 `[Policy]`、`[Sandbox]` 运行时事件标签、审批提示行及 Stage 04 状态字段的高亮规则，确保 `agent-console` 渲染美观准确。

---

## 4. 验证与验收标准

1. `npm run typecheck` 通过，无任何 TypeScript 报错。
2. `npm run docs:build` 通过，VitePress 站点和所有源码 `#region` 引用均正常构建。
3. 端到端实测覆盖以下 6 个核心场景（测试使用临时目录，验收完清理干净）：
   - 只读工具（`list_dir` / `read_file`）自动放行，不触发审批。
   - 写文件（`write_file`）触发审批：验证 `n <理由>` 拒绝后模型能根据理由调整方案，再验证 `y` 允许写入成功。
   - 会话授权 `[a]`：放行 `run_command` 后连续执行安全命令不再重复弹窗，且 `/reset-permissions` 后恢复拦截。
   - 硬拒绝不可绕过：即便 `run_command` 已获会话放行，执行 `rm -rf /tmp/test` 或 `sudo ls` 仍被 `[Policy]` 拦截。
   - 路径沙箱与敏感文件拦截：读取 `../` 越界路径、读取 `.env`、通过符号链接逃逸均被拦截。
   - 超时保护：执行超长睡眠命令在设定 `timeoutMs` 内被中断并返回可读超时提示。
