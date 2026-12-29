import { runAgentLoop, type LlmCallFn, type Message, type RunnerEvent } from './runner.js';
import { createReadOnlyTools, smartTruncate, type AgentTool } from './tools.js';

export type SubagentRoleName = 'researcher' | 'reviewer' | 'coordinator';

export interface SubagentRoleSpec {
  name: SubagentRoleName;
  description: string;
  allowedTools: readonly string[];
  allowDelegate: boolean;
  defaultMaxSteps: number;
  systemPrompt: string;
}

// #region subagent-roles
export const SUBAGENT_ROLES: Record<SubagentRoleName, SubagentRoleSpec> = {
  researcher: {
    name: 'researcher',
    description: '只读研究子 Agent：检索目录、定位代码与关键事实，提炼精炼要点返回主 Agent',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: false,
    defaultMaxSteps: 6,
    systemPrompt: [
      '你是只读研究子 Agent（researcher），运行在完全隔离的子上下文中。',
      '请使用只读工具高效定位关键文件与核心实现（优先前 2~3 步完成核心文件读取，切忌反复重复读同一文件），不要粘贴整份源码。',
      '最终回复只返回精炼的结构化事实结论（附关键文件路径与核心机制），控制在 300~500 字以内。',
    ].join('\n'),
  },
  reviewer: {
    name: 'reviewer',
    description: '只读审查子 Agent：聚焦代码/设计风险与边界漏洞，按严重度输出精炼审查结论',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: false,
    defaultMaxSteps: 5,
    systemPrompt: [
      '你是只读代码审查子 Agent（reviewer），运行在独立子上下文中。',
      '请快速核对目标代码的正确性、边界条件与安全隐患。',
      '最终回复仅输出精炼审查结论（Critical / Important / Minor 摘要与文件依据），不要回传大段原文。',
    ].join('\n'),
  },
  coordinator: {
    name: 'coordinator',
    description: '子任务协调员：在未达最大深度前可将宽泛子课题进一步拆解委派给只读子 Agent 并汇总',
    allowedTools: ['list_dir', 'read_file', 'grep_files'],
    allowDelegate: true,
    defaultMaxSteps: 6,
    systemPrompt: [
      '你是子任务协调员子 Agent（coordinator），运行在独立子上下文中。',
      '若工具列表包含 spawn_subagent，可将复杂子课题拆给只读 researcher/reviewer 并行调研再综合；若无此工具，则直接使用只读工具收口。',
      '最终只向父 Agent 汇报精炼综合结论。',
    ].join('\n'),
  },
};
// #endregion subagent-roles

export type SubagentLifecycleEvent =
  | { type: 'start'; id: number; role: SubagentRoleName; depth: number; task: string }
  | { type: 'tool'; id: number; role: SubagentRoleName; depth: number; name: string; rawArgs: string }
  | {
      type: 'end';
      id: number;
      role: SubagentRoleName;
      depth: number;
      status: 'completed' | 'max_steps' | 'timed_out' | 'aborted';
      steps: number;
      durationMs: number;
      internalChars: number;
      returnedChars: number;
    };

export interface SubagentStats {
  totalRuns: number;
  completedRuns: number;
  timedOutRuns: number;
  abortedRuns: number;
  maxStepsRuns: number;
  byRole: Record<SubagentRoleName, number>;
  totalInternalChars: number;
  totalReturnedChars: number;
}

export interface SubagentOrchestratorOptions {
  workspaceRoot: string;
  llmCall: LlmCallFn;
  maxDepth?: number;
  maxConcurrency?: number;
  defaultTimeoutMs?: number;
  createBaseTools?: () => Map<string, AgentTool>;
  onLifecycle?: (event: SubagentLifecycleEvent) => void;
}

export interface SpawnSubagentParams {
  role: SubagentRoleName;
  task: string;
  focusPaths?: string[];
  timeoutMs?: number;
  depth: number;
  parentSignal?: AbortSignal;
}

const MAX_SUBAGENT_RETURN_CHARS = 3000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 120_000;

function isValidRole(val: unknown): val is SubagentRoleName {
  return val === 'researcher' || val === 'reviewer' || val === 'coordinator';
}

// #region subagent-orchestrator
/**
 * 子 Agent 编排器（SubagentOrchestrator）：
 * 1. 将“创建子 Agent”封装为标准工具 spawn_subagent
 * 2. 按角色白名单与 depth < maxDepth 裁剪工具集（双重深度护栏）
 * 3. 为每个子 Agent 分配全新隔离的 messages[] 上下文，只向父级返回精炼结论
 * 4. 通过 AbortSignal.any 合并父级取消信号与子 Agent 自身超时信号
 */
export class SubagentOrchestrator {
  private readonly workspaceRoot: string;
  private readonly llmCall: LlmCallFn;
  private readonly maxDepth: number;
  private readonly maxConcurrency: number;
  private readonly defaultTimeoutMs: number;
  private readonly createBaseTools: () => Map<string, AgentTool>;
  private readonly onLifecycle?: (event: SubagentLifecycleEvent) => void;

  private nextSubagentId = 1;
  private readonly stats: SubagentStats = {
    totalRuns: 0,
    completedRuns: 0,
    timedOutRuns: 0,
    abortedRuns: 0,
    maxStepsRuns: 0,
    byRole: { researcher: 0, reviewer: 0, coordinator: 0 },
    totalInternalChars: 0,
    totalReturnedChars: 0,
  };

  constructor(options: SubagentOrchestratorOptions) {
    this.workspaceRoot = options.workspaceRoot;
    this.llmCall = options.llmCall;
    this.maxDepth = Math.max(1, Math.min(Math.floor(options.maxDepth ?? 2), 3));
    this.maxConcurrency = Math.max(1, Math.min(Math.floor(options.maxConcurrency ?? 3), 6));
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 45_000;
    this.createBaseTools = options.createBaseTools ?? createReadOnlyTools;
    this.onLifecycle = options.onLifecycle;
  }

  getStats(): SubagentStats {
    return { ...this.stats, byRole: { ...this.stats.byRole } };
  }

  /**
   * 为主 Agent（depth = 0）组装工具集：只读工具 + spawn_subagent 委派工具。
   */
  buildToolsForRoot(): Map<string, AgentTool> {
    const tools = this.createBaseTools();
    tools.set('spawn_subagent', this.createSpawnTool(0));
    return tools;
  }

  /**
   * 为指定角色与深度的子 Agent 裁剪最小权限工具集：
   * - 仅保留角色白名单中的工具
   * - 仅当角色允许委派且 currentDepth < maxDepth 时才暴露 spawn_subagent
   */
  private buildToolsForSubagent(role: SubagentRoleSpec, currentDepth: number): Map<string, AgentTool> {
    const baseTools = this.createBaseTools();
    const scoped = new Map<string, AgentTool>();
    for (const toolName of role.allowedTools) {
      const tool = baseTools.get(toolName);
      if (tool) scoped.set(toolName, tool);
    }
    if (role.allowDelegate && currentDepth < this.maxDepth) {
      scoped.set('spawn_subagent', this.createSpawnTool(currentDepth));
    }
    return scoped;
  }

  private createSpawnTool(callerDepth: number): AgentTool {
    const nextDepth = callerDepth + 1;
    const roleHint = Object.values(SUBAGENT_ROLES)
      .map((r) => `${r.name}(${r.allowDelegate && nextDepth < this.maxDepth ? '可再委派' : '只读'})`)
      .join(' / ');

    return {
      name: 'spawn_subagent',
      description:
        `派发一个上下文完全隔离的子 Agent 执行独立调研或审查任务（当前将创建 depth=${nextDepth}/${this.maxDepth}）。` +
        '同一轮可并发发出多个 spawn_subagent 调用以并行探索不同模块，仅精炼结论会返回主上下文。' +
        `可选角色：${roleHint}。`,
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            enum: ['researcher', 'reviewer', 'coordinator'],
            description: '子 Agent 角色模板',
          },
          task: {
            type: 'string',
            description: '清晰、自包含的子任务说明（子 Agent 看不到主对话历史，请提供完整目标）',
          },
          focusPaths: {
            type: 'array',
            items: { type: 'string' },
            description: '建议优先关注的相对文件或目录路径（可选）',
          },
          timeoutMs: {
            type: 'number',
            description: `单个子 Agent 超时毫秒数（可选，默认 ${this.defaultTimeoutMs}，上限 ${MAX_TIMEOUT_MS}）`,
          },
        },
        required: ['role', 'task'],
      },
      execute: async (args, ctx) => {
        if (!isValidRole(args.role)) {
          return 'Error: role 必须是 researcher / reviewer / coordinator 之一';
        }
        if (typeof args.task !== 'string' || !args.task.trim()) {
          return 'Error: task 必须为非空字符串';
        }
        const focusPaths = Array.isArray(args.focusPaths)
          ? args.focusPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : undefined;
        const timeoutMs =
          typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.max(MIN_TIMEOUT_MS, Math.min(Math.floor(args.timeoutMs), MAX_TIMEOUT_MS))
            : this.defaultTimeoutMs;

        return this.spawn({
          role: args.role,
          task: args.task.trim(),
          focusPaths,
          timeoutMs,
          depth: nextDepth,
          parentSignal: ctx.signal,
        });
      },
    };
  }

  async spawn(params: SpawnSubagentParams): Promise<string> {
    // 双重深度护栏：即使绕过工具裁剪直接调用，也强制拦截越界递归
    if (params.depth > this.maxDepth) {
      return `Error: 已超过子 Agent 最大递归深度限制（depth=${params.depth} > maxDepth=${this.maxDepth}），请直接收口总结。`;
    }
    if (params.parentSignal?.aborted) {
      return 'Cancelled: 父任务已取消，跳过派发子 Agent。';
    }

    const roleSpec = SUBAGENT_ROLES[params.role];
    const id = this.nextSubagentId++;
    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = Date.now();

    this.stats.totalRuns++;
    this.stats.byRole[params.role]++;
    this.onLifecycle?.({ type: 'start', id, role: params.role, depth: params.depth, task: params.task });

    // 合成级联 AbortSignal：父取消 OR 子超时任一触发均立刻终止本子 Agent 及其子树
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort(`子 Agent #${id} 执行超时（>${timeoutMs}ms）`);
    }, timeoutMs);
    const childSignal = params.parentSignal
      ? AbortSignal.any([params.parentSignal, timeoutController.signal])
      : timeoutController.signal;

    // 分配全新隔离的 messages[] 上下文（不继承主对话历史）
    const focusBlock =
      params.focusPaths && params.focusPaths.length > 0
        ? `\n\n建议优先关注路径：\n${params.focusPaths.map((p) => `- ${p}`).join('\n')}`
        : '';
    const subMessages: Message[] = [
      { role: 'system', content: roleSpec.systemPrompt },
      { role: 'user', content: `${params.task}${focusBlock}` },
    ];

    const scopedTools = this.buildToolsForSubagent(roleSpec, params.depth);
    const onEvent = (ev: RunnerEvent) => {
      if (ev.type === 'tool_start') {
        this.onLifecycle?.({
          type: 'tool',
          id,
          role: params.role,
          depth: params.depth,
          name: ev.name,
          rawArgs: ev.rawArgs,
        });
      }
    };

    try {
      const result = await runAgentLoop({
        messages: subMessages,
        tools: scopedTools,
        workspaceRoot: this.workspaceRoot,
        llmCall: this.llmCall,
        maxSteps: roleSpec.defaultMaxSteps,
        maxConcurrency: this.maxConcurrency,
        forceFinalSynthesis: true,
        signal: childSignal,
        onEvent,
      });

      const durationMs = Date.now() - startedAt;
      this.stats.totalInternalChars += result.internalToolOutputChars;

      if (result.status === 'aborted') {
        if (params.parentSignal?.aborted) {
          this.stats.abortedRuns++;
          this.onLifecycle?.({
            type: 'end',
            id,
            role: params.role,
            depth: params.depth,
            status: 'aborted',
            steps: result.steps,
            durationMs,
            internalChars: result.internalToolOutputChars,
            returnedChars: 0,
          });
          return `[Subagent #${id} | ${params.role}] 已随父任务级联取消。`;
        }
        this.stats.timedOutRuns++;
        const msg = `[Subagent #${id} | ${params.role}] 执行超时（超过 ${timeoutMs}ms 已自动中止，不影响其他兄弟子 Agent）。`;
        this.stats.totalReturnedChars += msg.length;
        this.onLifecycle?.({
          type: 'end',
          id,
          role: params.role,
          depth: params.depth,
          status: 'timed_out',
          steps: result.steps,
          durationMs,
          internalChars: result.internalToolOutputChars,
          returnedChars: msg.length,
        });
        return msg;
      }

      if (result.status === 'max_steps') {
        this.stats.maxStepsRuns++;
      } else {
        this.stats.completedRuns++;
      }

      const body = smartTruncate(
        result.content.trim() || '(子 Agent 已达到步数上限，未生成最终总结)',
        MAX_SUBAGENT_RETURN_CHARS,
      );
      const sec = (durationMs / 1000).toFixed(1);
      const header = `[Subagent #${id} | role=${params.role} | depth=${params.depth} | ${result.steps} steps | ${sec}s | 内部消化 ${result.internalToolOutputChars} 字符 -> 回传 ${body.length} 字符]`;
      const summary = `${header}\n${body}`;

      this.stats.totalReturnedChars += body.length;
      this.onLifecycle?.({
        type: 'end',
        id,
        role: params.role,
        depth: params.depth,
        status: result.status,
        steps: result.steps,
        durationMs,
        internalChars: result.internalToolOutputChars,
        returnedChars: body.length,
      });
      return summary;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const msg = err instanceof Error ? err.message : String(err);
      this.stats.abortedRuns++;
      this.onLifecycle?.({
        type: 'end',
        id,
        role: params.role,
        depth: params.depth,
        status: 'aborted',
        steps: 0,
        durationMs,
        internalChars: 0,
        returnedChars: 0,
      });
      return `[Subagent #${id} | ${params.role}] 执行失败：${msg}`;
    } finally {
      clearTimeout(timeoutTimer);
    }
  }
}
// #endregion subagent-orchestrator
