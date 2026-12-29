// #region agent-events
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

export type PermissionAction = 'auto' | 'ask' | 'deny';

export type ApprovalDecision =
  | { decision: 'allow_once' }
  | { decision: 'allow_session' }
  | { decision: 'deny'; reason?: string };

export type ToolExecutionStatus =
  | 'ok'
  | 'validation_error'
  | 'policy_denied'
  | 'user_denied'
  | 'execution_error';

export type TurnEndStatus = 'completed' | 'aborted' | 'max_steps' | 'error';

/**
 * 统一 Agent 事件流协议（AgentEvent）：
 * 无头核心运行时只向外 yield 这些结构化事件，CLI、Web GUI (SSE)、
 * Trace 落盘器与自动化 Eval 均作为纯粹的下游消费端接入。
 */
export type AgentEvent =
  | { type: 'turn_start'; turnId: string; traceId: string; userInput: string; ts: string }
  | { type: 'step_start'; step: number; ts: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; step: number; callId: string; name: string; rawArgs: string }
  | { type: 'policy_denied'; step: number; callId: string; name: string; reason: string }
  | {
      type: 'need_approval';
      step: number;
      callId: string;
      approvalId: string;
      name: string;
      args: Record<string, unknown>;
      reason: string;
    }
  | {
      type: 'approval_resolved';
      approvalId: string;
      decision: ApprovalDecision['decision'];
      reason?: string;
    }
  | {
      type: 'tool_result';
      step: number;
      callId: string;
      name: string;
      status: ToolExecutionStatus;
      output: string;
      durationMs: number;
    }
  | { type: 'usage'; step: number; usage: TokenUsage }
  | {
      type: 'turn_end';
      status: TurnEndStatus;
      content: string;
      steps: number;
      durationMs: number;
      totalUsage: TokenUsage;
      tracePath?: string;
      error?: string;
    };
// #endregion agent-events
