import type OpenAI from 'openai';
import { z } from 'zod/v4';
import { PolicyEngine, type PermissionAction } from './security.js';

// #region define-tool
export interface ToolContext {
  workspaceRoot: string;
}

export interface ToolDefinition<
  TSchema extends z.ZodType<Record<string, unknown>> = z.ZodType<Record<string, unknown>>,
> {
  name: string;
  description: string;
  parameters: TSchema;
  defaultPermission: PermissionAction;
  execute: (args: z.infer<TSchema>, ctx: ToolContext) => Promise<string>;
}

/**
 * 强类型工具定义工厂：
 * 通过单一 Schema 同步产出运行时参数校验、编译期参数类型推导与传给 LLM 的 JSON Schema。
 */
export function defineTool<TSchema extends z.ZodType<Record<string, unknown>>>(
  def: ToolDefinition<TSchema>,
): ToolDefinition<TSchema> {
  return def;
}

export type ApprovalDecision =
  | { decision: 'allow_once' }
  | { decision: 'allow_session' }
  | { decision: 'deny'; reason?: string };

export interface ApprovalRequest {
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
}

/**
 * 无头审批钩子（Headless Approval Handler）：
 * 核心运行时不耦合任何终端 I/O；CLI 注入 readline 实现，Web GUI 可替换为弹窗/Promise。
 */
export type ApprovalHandler = (req: ApprovalRequest) => Promise<ApprovalDecision>;

export type ToolExecutionStatus =
  | 'ok'
  | 'validation_error'
  | 'policy_denied'
  | 'user_denied'
  | 'execution_error';

export interface ToolExecutionResult {
  status: ToolExecutionStatus;
  output: string;
  policyReason?: string;
}
// #endregion define-tool

// #region tool-pipeline
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<z.ZodType<Record<string, unknown>>>>();

  constructor(
    private readonly policy: PolicyEngine,
    private readonly context: ToolContext,
  ) {}

  register<TSchema extends z.ZodType<Record<string, unknown>>>(
    tool: ToolDefinition<TSchema>,
  ): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`重复注册工具: ${tool.name}`);
    }
    this.tools.set(tool.name, tool as unknown as ToolDefinition<z.ZodType<Record<string, unknown>>>);
  }

  list(): ToolDefinition<z.ZodType<Record<string, unknown>>>[] {
    return Array.from(this.tools.values());
  }

  toOpenAITools(): OpenAI.Chat.Completions.ChatCompletionTool[] {
    return this.list().map((tool) => {
      const jsonSchema = z.toJSONSchema(tool.parameters) as Record<string, unknown>;
      // 去掉顶层 $schema 元字段，保持与所有 OpenAI 兼容后端的最佳兼容性
      const { $schema: _ignored, ...parameters } = jsonSchema;
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters,
        },
      };
    });
  }

  /**
   * 统一 4 步工具执行管道：
   * 1) Parse & Validate -> 2) Policy Evaluate -> 3) HITL Approval Gate -> 4) Sandboxed Execute
   */
  async execute(
    name: string,
    rawArgs: string,
    onApproval?: ApprovalHandler,
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { status: 'validation_error', output: `Error: 未知工具 "${name}"` };
    }

    // Step 1: Parse JSON + 运行时参数契约校验
    let rawObj: unknown;
    try {
      rawObj = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: 'validation_error',
        output: `Error: 工具参数不是合法 JSON（${msg}），请修正参数格式后重试。`,
      };
    }

    const parsed = tool.parameters.safeParse(rawObj);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      return {
        status: 'validation_error',
        output: `Error: 参数校验失败 (${details})，请根据工具参数定义修正后重试。`,
      };
    }

    const validatedArgs = parsed.data;

    // Step 2: 安全策略引擎判定 (auto / ask / deny)
    const decision = this.policy.evaluate(tool.name, tool.defaultPermission, validatedArgs);
    if (decision.action === 'deny') {
      return {
        status: 'policy_denied',
        policyReason: decision.reason,
        output: `Denied by policy: ${decision.reason}`,
      };
    }

    // Step 3: Human-in-the-loop 审批门控
    if (decision.action === 'ask') {
      if (!onApproval) {
        return {
          status: 'user_denied',
          policyReason: decision.reason,
          output: `Denied: 工具 "${tool.name}" 需要人工审批，但当前未配置审批处理器（默认拒绝）。`,
        };
      }

      let approval: ApprovalDecision;
      try {
        approval = await onApproval({
          toolName: tool.name,
          args: validatedArgs,
          reason: decision.reason,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          status: 'user_denied',
          policyReason: decision.reason,
          output: `Denied: 审批处理器异常（${msg}），已按默认拒绝处理。`,
        };
      }

      if (approval.decision === 'deny') {
        const suffix = approval.reason ? ` 原因：${approval.reason}` : '';
        return {
          status: 'user_denied',
          output: `Denied by user: 用户拒绝执行工具 "${tool.name}"。${suffix}`,
        };
      }

      if (approval.decision === 'allow_session') {
        this.policy.allowForSession(tool.name);
      }
    }

    // Step 4: 沙箱内执行并兜底捕获运行时异常
    try {
      const output = await tool.execute(parsed.data, this.context);
      return { status: 'ok', output };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        status: 'execution_error',
        output: `Error: 执行工具 ${tool.name} 失败: ${msg}`,
      };
    }
  }
}
// #endregion tool-pipeline
