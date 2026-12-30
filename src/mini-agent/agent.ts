import * as crypto from 'node:crypto';
import type { AgentEvent, ApprovalDecision, TokenUsage, TurnEndStatus } from './events.js';
import type { LlmStreamFn, Message, ToolCall } from './provider.js';
import { PolicyEngine } from './security.js';
import { createBuiltinToolRegistry, type ToolRegistry } from './tools.js';
import { createTraceId, TraceRecorder } from './trace.js';

export interface MiniAgentOptions {
  workspaceRoot: string;
  provider: LlmStreamFn;
  sessionId?: string;
  systemPrompt?: string;
  registry?: ToolRegistry;
  policy?: PolicyEngine;
  maxSteps?: number;
  traceDir?: string;
  /** 无交互场景（如自动批处理）可设为 true，所有 ask 工具按 Fail-Closed 直接拒绝 */
  autoDenyApprovals?: boolean;
}

interface PendingApproval {
  resolve: (decision: ApprovalDecision) => void;
  cleanup: () => void;
}

const DEFAULT_SYSTEM_PROMPT = [
  '你是一个基于无头 MiniAgent Runtime 运行的工程助手。',
  '当用户要求查看目录、读写文件或执行命令时，请调用已注册的工具获取真实结果，不要凭空编造。',
  '如果工具被安全策略拒绝（Denied by policy）或被用户拒绝（Denied by user），请尊重该决策；若用户给出了理由或替代建议，请据此调整方案。',
  '回答保持简洁准确。',
].join('\n');

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string };
  return (
    e.name === 'AbortError' ||
    e.name === 'APIUserAbortError' ||
    e.name === 'TimeoutError' ||
    e.code === 'ABORT_ERR'
  );
}

// #region mini-agent-loop
/**
 * 无头 Mini Agent 核心运行时：
 * - 零 readline / console / HTTP 耦合
 * - runTurn() 返回 AsyncGenerator<AgentEvent>，按生命周期流式产出结构化事件
 * - 命中 ask 工具时先 yield need_approval 再挂起，由任意前端通过 resolveApproval() 唤醒续跑
 */
export class MiniAgent {
  public readonly sessionId: string;
  public readonly workspaceRoot: string;
  public readonly registry: ToolRegistry;
  public readonly policy: PolicyEngine;

  private readonly provider: LlmStreamFn;
  private readonly maxSteps: number;
  private readonly traceDir?: string;
  private readonly autoDenyApprovals: boolean;
  private readonly messages: Message[];
  private readonly pendingApprovals = new Map<string, PendingApproval>();

  private busy = false;
  private turnSeq = 0;
  private approvalSeq = 0;

  constructor(options: MiniAgentOptions) {
    this.sessionId =
      options.sessionId?.trim() ||
      `sess-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    this.workspaceRoot = options.workspaceRoot;
    this.provider = options.provider;
    this.registry = options.registry ?? createBuiltinToolRegistry();
    this.policy = options.policy ?? new PolicyEngine(options.workspaceRoot);
    this.maxSteps = options.maxSteps ?? 10;
    this.traceDir = options.traceDir;
    this.autoDenyApprovals = options.autoDenyApprovals ?? false;
    this.messages = [{ role: 'system', content: options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT }];
  }

  isBusy(): boolean {
    return this.busy;
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  /**
   * 跨端审批唤醒通道：CLI 终端交互或 Web POST /api/approve 均调用此方法恢复挂起的工具执行。
   */
  resolveApproval(approvalId: string, decision: ApprovalDecision): boolean {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;
    this.pendingApprovals.delete(approvalId);
    pending.cleanup();
    pending.resolve(decision);
    return true;
  }

  private waitForApproval(approvalId: string, signal?: AbortSignal): Promise<ApprovalDecision> {
    if (signal?.aborted) {
      return Promise.resolve({ decision: 'deny', reason: '任务已取消' });
    }

    return new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => {
        this.pendingApprovals.delete(approvalId);
        resolve({ decision: 'deny', reason: '任务已取消' });
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingApprovals.set(approvalId, { resolve, cleanup });
    });
  }

  async *runTurn(
    userInput: string,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<AgentEvent, void, void> {
    if (this.busy) {
      throw new Error('Agent 正在执行上一轮任务，请等待完成或取消后再试');
    }

    this.busy = true;
    const signal = options?.signal;
    const prevLen = this.messages.length;
    const startedAt = Date.now();
    const turnId = `turn-${++this.turnSeq}`;
    const traceId = createTraceId();
    const trace = new TraceRecorder(traceId, this.traceDir);

    const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    const openAITools = this.registry.toOpenAITools();

    let steps = 0;
    let lastContent = '';
    let finalStatus: TurnEndStatus = 'completed';
    let finalError: string | undefined;

    const emit = async (ev: AgentEvent): Promise<AgentEvent> => {
      await trace.record(ev);
      return ev;
    };

    try {
      this.messages.push({ role: 'user', content: userInput });
      yield await emit({
        type: 'turn_start',
        turnId,
        traceId,
        userInput,
        ts: new Date().toISOString(),
      });

      for (let step = 1; step <= this.maxSteps; step++) {
        if (signal?.aborted) {
          finalStatus = 'aborted';
          break;
        }

        steps = step;
        yield await emit({ type: 'step_start', step, ts: new Date().toISOString() });

        let stepContent = '';
        let toolCalls: ToolCall[] = [];

        for await (const chunk of this.provider(this.messages, openAITools, signal, {
          traceId,
          sessionId: this.sessionId,
          step,
        })) {
          if (chunk.type === 'text_delta') {
            stepContent += chunk.delta;
            yield await emit({ type: 'text_delta', delta: chunk.delta });
          } else if (chunk.type === 'tool_calls') {
            toolCalls = chunk.toolCalls;
          } else if (chunk.type === 'usage') {
            totalUsage.promptTokens += chunk.usage.promptTokens;
            totalUsage.completionTokens += chunk.usage.completionTokens;
            if (chunk.usage.cachedTokens !== undefined) {
              totalUsage.cachedTokens = (totalUsage.cachedTokens ?? 0) + chunk.usage.cachedTokens;
            }
            yield await emit({ type: 'usage', step, usage: chunk.usage });
          }
        }

        lastContent = stepContent;

        if (toolCalls.length === 0) {
          this.messages.push({ role: 'assistant', content: stepContent });
          finalStatus = 'completed';
          break;
        }

        this.messages.push({
          role: 'assistant',
          content: stepContent || null,
          tool_calls: toolCalls,
        });

        for (const tc of toolCalls) {
          if (signal?.aborted) {
            finalStatus = 'aborted';
            break;
          }

          const { name, arguments: rawArgs } = tc.function;
          const toolStart = Date.now();
          yield await emit({ type: 'tool_call', step, callId: tc.id, name, rawArgs });

          const tool = this.registry.get(name);
          if (!tool) {
            const output = `Error: 未知工具 "${name}"`;
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name,
              status: 'validation_error',
              output,
              durationMs: Date.now() - toolStart,
            });
            continue;
          }

          // 1) 参数解析与契约校验
          let parsedArgs: Record<string, unknown>;
          try {
            const raw = rawArgs.trim() ? JSON.parse(rawArgs) : {};
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              throw new Error('参数必须为 JSON 对象');
            }
            parsedArgs = raw as Record<string, unknown>;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const output = `Error: 工具参数不是合法 JSON（${msg}），请修正后重试。`;
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name,
              status: 'validation_error',
              output,
              durationMs: Date.now() - toolStart,
            });
            continue;
          }

          const validationErr = tool.validate?.(parsedArgs) ?? null;
          if (validationErr) {
            const output = `Error: 参数校验失败 (${validationErr})，请根据工具定义修正后重试。`;
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name,
              status: 'validation_error',
              output,
              durationMs: Date.now() - toolStart,
            });
            continue;
          }

          // 2) 安全策略判定（Hard Deny > Session Grant > Tool Default）
          const verdict = this.policy.evaluate(tool.name, tool.defaultPermission, parsedArgs);
          if (verdict.action === 'deny') {
            yield await emit({
              type: 'policy_denied',
              step,
              callId: tc.id,
              name: tool.name,
              reason: verdict.reason,
            });
            const output = `Denied by policy: ${verdict.reason}`;
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name: tool.name,
              status: 'policy_denied',
              output,
              durationMs: Date.now() - toolStart,
            });
            continue;
          }

          // 3) 跨端 HITL 审批门控
          if (verdict.action === 'ask') {
            let approval: ApprovalDecision;
            if (this.autoDenyApprovals) {
              approval = { decision: 'deny', reason: '无交互模式默认拒绝' };
            } else {
              const approvalId = `apr-${++this.approvalSeq}`;
              const pendingPromise = this.waitForApproval(approvalId, signal);
              yield await emit({
                type: 'need_approval',
                step,
                callId: tc.id,
                approvalId,
                name: tool.name,
                args: parsedArgs,
                reason: verdict.reason,
              });
              approval = await pendingPromise;
              yield await emit({
                type: 'approval_resolved',
                approvalId,
                decision: approval.decision,
                reason: approval.decision === 'deny' ? approval.reason : undefined,
              });
            }

            if (signal?.aborted) {
              finalStatus = 'aborted';
              break;
            }

            if (approval.decision === 'deny') {
              const suffix = approval.reason ? ` 原因：${approval.reason}` : '';
              const output = `Denied by user: 用户拒绝执行工具 "${tool.name}"。${suffix}`;
              this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
              yield await emit({
                type: 'tool_result',
                step,
                callId: tc.id,
                name: tool.name,
                status: 'user_denied',
                output,
                durationMs: Date.now() - toolStart,
              });
              continue;
            }

            if (approval.decision === 'allow_session') {
              this.policy.allowForSession(tool.name);
            }
          }

          // 4) 沙箱内执行工具并兜底捕获异常
          try {
            const output = await tool.execute(parsedArgs, {
              workspaceRoot: this.workspaceRoot,
              signal,
            });
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name: tool.name,
              status: 'ok',
              output,
              durationMs: Date.now() - toolStart,
            });
          } catch (err) {
            if (signal?.aborted || isAbortError(err)) {
              finalStatus = 'aborted';
              break;
            }
            const msg = err instanceof Error ? err.message : String(err);
            const output = `Error: 执行工具 ${tool.name} 失败: ${msg}`;
            this.messages.push({ role: 'tool', tool_call_id: tc.id, content: output });
            yield await emit({
              type: 'tool_result',
              step,
              callId: tc.id,
              name: tool.name,
              status: 'execution_error',
              output,
              durationMs: Date.now() - toolStart,
            });
          }
        }

        if (finalStatus === 'aborted') break;
        if (step === this.maxSteps) {
          finalStatus = 'max_steps';
        }
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        finalStatus = 'aborted';
      } else {
        finalStatus = 'error';
        finalError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      // 取消或错误时回滚本轮消息，防止残留孤儿 user 或未配对 tool_calls
      if (finalStatus === 'aborted' || finalStatus === 'error') {
        this.messages.length = prevLen;
      }
      for (const [id, pending] of this.pendingApprovals.entries()) {
        pending.cleanup();
        pending.resolve({ decision: 'deny', reason: '会话轮次已结束' });
        this.pendingApprovals.delete(id);
      }
      this.busy = false;
    }

    yield await emit({
      type: 'turn_end',
      status: finalStatus,
      content: lastContent,
      steps,
      durationMs: Date.now() - startedAt,
      totalUsage,
      tracePath: trace.filePath,
      error: finalError,
    });
  }
}
// #endregion mini-agent-loop
