import { createHash } from 'node:crypto';
import type {
  AffinityConfig,
  AffinityStatus,
  RouteRule,
  RouteTargetRef,
  UpstreamTarget,
} from './types.js';

export interface ResolvedCandidate {
  upstream: UpstreamTarget;
  model: string;
  priority: number;
  weight: number;
  isFallback: boolean;
}

export interface RouteResolution {
  routeAlias: string;
  candidates: ResolvedCandidate[];
  affinityKey?: string;
  affinityStatus: AffinityStatus;
  pinnedUpstreamId?: string;
}

interface AffinityBinding {
  upstreamId: string;
  expiresAtMs: number;
  updatedAtMs: number;
}

const DEFAULT_AFFINITY_CONFIG: AffinityConfig = {
  enabled: false,
  ttlMs: 600_000,
  maxEntries: 1000,
};

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${stableStringify(val)}`);
  }
  return `{${entries.join(',')}}`;
}

// #region sticky-router
/**
 * 计算会话 / Prompt Prefix 亲和键：
 * 1. 优先使用请求头 `x-session-id`（去空白）→ `session:<id>`；
 * 2. 若未传 `x-session-id`，回退到 `messages` 中所有 `system` 消息 + `tools` 列表的确定性 SHA-256 摘要 → `prefix:<16-hex>`，
 *    多轮对话追加 user / assistant / tool 消息时该前缀摘要保持不变，最大化 KV Cache / Prefix Cache 命中；
 * 3. 若既无 `x-session-id` 也无 `system`/`tools`，返回 `undefined`。
 */
export function computeAffinityKey(
  sessionIdHeader: string | undefined,
  body: Record<string, unknown>,
): string | undefined {
  if (typeof sessionIdHeader === 'string') {
    const trimmed = sessionIdHeader.trim();
    if (trimmed.length > 0) {
      return `session:${trimmed}`;
    }
  }

  const systemMessages: unknown[] = [];
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (
        msg !== null &&
        typeof msg === 'object' &&
        !Array.isArray(msg) &&
        (msg as Record<string, unknown>).role === 'system'
      ) {
        systemMessages.push(msg);
      }
    }
  }

  const tools: unknown[] =
    Array.isArray(body.tools) && body.tools.length > 0 ? body.tools : [];

  if (systemMessages.length === 0 && tools.length === 0) {
    return undefined;
  }

  const payload = stableStringify({ system: systemMessages, tools });
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 16);
  return `prefix:${digest}`;
}

/**
 * 支持会话 / 前缀亲和（KV Cache 粘性）的逻辑模型路由器：
 * 1. 当未开启 affinity 或未提供 affinityKey 时，完全退化为 Nginx Smooth Weighted Round-Robin (SWRR)；
 * 2. 开启 affinity 且存在未过期绑定时，命中粘性上游并置顶为候选首位（不消耗 SWRR 权重轮次），同时保留同组及高优先级备选；
 * 3. 未命中或 TTL 过期时通过 SWRR 选举首选上游，待调用方上游成功后调用 `recordAffinity` 写入或刷新绑定；
 * 4. 绑定表通过 `ttlMs` 过期清理与 `maxEntries` 最旧键淘汰防止内存无限增长。
 */
export class ModelRouter {
  private readonly upstreams: UpstreamTarget[];
  private readonly upstreamMap: Map<string, UpstreamTarget>;
  private readonly routes: RouteRule[];
  private readonly routeMap: Map<string, RouteRule>;
  private readonly defaultRoute: string;
  private readonly affinity: AffinityConfig;
  private readonly nowFn: () => number;
  private readonly swrrState = new Map<string, number[]>();
  private readonly affinityTable = new Map<string, AffinityBinding>();

  constructor(
    upstreams: UpstreamTarget[],
    routes: RouteRule[],
    defaultRoute: string,
    affinity?: AffinityConfig,
    nowFn: () => number = () => Date.now(),
  ) {
    this.upstreams = upstreams.map((u) => ({ ...u }));
    this.upstreamMap = new Map(this.upstreams.map((u) => [u.id, u]));

    this.routes = routes.map((rule) => ({
      alias: rule.alias,
      targets: rule.targets.map((t) => {
        if (!this.upstreamMap.has(t.upstreamId)) {
          throw new Error(
            `路由 "${rule.alias}" 引用了不存在的上游 "${t.upstreamId}"`,
          );
        }
        return { ...t };
      }),
    }));
    this.routeMap = new Map(this.routes.map((r) => [r.alias, r]));
    this.defaultRoute = defaultRoute;
    this.affinity = affinity
      ? {
          enabled: Boolean(affinity.enabled),
          ttlMs: Number.isFinite(affinity.ttlMs)
            ? Math.max(1, Math.floor(affinity.ttlMs))
            : DEFAULT_AFFINITY_CONFIG.ttlMs,
          maxEntries: Number.isFinite(affinity.maxEntries)
            ? Math.max(1, Math.floor(affinity.maxEntries))
            : DEFAULT_AFFINITY_CONFIG.maxEntries,
        }
      : { ...DEFAULT_AFFINITY_CONFIG };
    this.nowFn = nowFn;
  }

  resolve(requestedModel: string, affinityKey?: string): RouteResolution {
    const trimmed = (requestedModel ?? '').trim();
    const normalizedAffinityKey = affinityKey?.trim() || undefined;

    // 1. 精确匹配逻辑模型别名
    if (trimmed) {
      const exactRule = this.routeMap.get(trimmed);
      if (exactRule) {
        return this.resolveRuleWithAffinity(exactRule, normalizedAffinityKey);
      }

      // 2. 物理模型名直连（匹配任意上游的 defaultModel）
      const directUpstream = this.upstreams.find(
        (u) => u.defaultModel === trimmed,
      );
      if (directUpstream) {
        const directRule: RouteRule = {
          alias: 'direct',
          targets: [
            {
              upstreamId: directUpstream.id,
              model: directUpstream.defaultModel,
              priority: 1,
              weight: 1,
            },
          ],
        };
        return this.resolveRuleWithAffinity(directRule, normalizedAffinityKey);
      }
    }

    // 3. 未知或空模型名回落到默认路由
    const fallbackRule = this.routeMap.get(this.defaultRoute);
    if (!fallbackRule) {
      throw new Error(
        `无法解析模型 "${requestedModel}"：默认路由 "${this.defaultRoute}" 不存在`,
      );
    }

    return this.resolveRuleWithAffinity(fallbackRule, normalizedAffinityKey);
  }

  recordAffinity(
    routeAlias: string,
    affinityKey: string | undefined,
    upstreamId: string,
  ): void {
    if (!this.affinity.enabled) {
      return;
    }
    const normalizedKey = affinityKey?.trim();
    if (!normalizedKey || !routeAlias || !upstreamId) {
      return;
    }

    const now = this.nowFn();
    this.pruneExpired(now);

    const bindingKey = `${routeAlias}::${normalizedKey}`;
    if (this.affinityTable.has(bindingKey)) {
      // 删除后重新写入，刷新插入顺序（避免热点键被当作最旧键淘汰）
      this.affinityTable.delete(bindingKey);
    } else {
      while (this.affinityTable.size >= this.affinity.maxEntries) {
        const oldestKey = this.affinityTable.keys().next().value;
        if (oldestKey === undefined) break;
        this.affinityTable.delete(oldestKey);
      }
    }

    this.affinityTable.set(bindingKey, {
      upstreamId,
      expiresAtMs: now + this.affinity.ttlMs,
      updatedAtMs: now,
    });
  }

  listLogicalModels(): string[] {
    return this.routes.map((r) => r.alias);
  }

  getRoutes(): RouteRule[] {
    return this.routes.map((rule) => ({
      alias: rule.alias,
      targets: rule.targets.map((t) => ({ ...t })),
    }));
  }

  getAffinityStats(): {
    enabled: boolean;
    activeBindings: number;
    ttlMs: number;
    maxEntries: number;
  } {
    this.pruneExpired(this.nowFn());
    return {
      enabled: this.affinity.enabled,
      activeBindings: this.affinityTable.size,
      ttlMs: this.affinity.ttlMs,
      maxEntries: this.affinity.maxEntries,
    };
  }

  private resolveRuleWithAffinity(
    rule: RouteRule,
    affinityKey: string | undefined,
  ): RouteResolution {
    if (!this.affinity.enabled || !affinityKey) {
      return {
        routeAlias: rule.alias,
        candidates: this.resolveRuleBySwrr(rule),
        ...(affinityKey ? { affinityKey } : {}),
        affinityStatus: 'disabled',
      };
    }

    const binding = this.lookupBinding(rule.alias, affinityKey);
    if (binding) {
      const pinnedRef = rule.targets.find(
        (t) => t.upstreamId === binding.upstreamId,
      );
      if (pinnedRef) {
        return {
          routeAlias: rule.alias,
          candidates: this.buildPinnedCandidates(rule, pinnedRef),
          affinityKey,
          affinityStatus: 'hit',
          pinnedUpstreamId: binding.upstreamId,
        };
      }
    }

    return {
      routeAlias: rule.alias,
      candidates: this.resolveRuleBySwrr(rule),
      affinityKey,
      affinityStatus: 'miss',
    };
  }

  private lookupBinding(
    routeAlias: string,
    affinityKey: string,
  ): AffinityBinding | undefined {
    const bindingKey = `${routeAlias}::${affinityKey}`;
    const binding = this.affinityTable.get(bindingKey);
    if (!binding) {
      return undefined;
    }
    if (this.nowFn() >= binding.expiresAtMs) {
      this.affinityTable.delete(bindingKey);
      return undefined;
    }
    return binding;
  }

  private pruneExpired(now: number): void {
    for (const [key, binding] of this.affinityTable.entries()) {
      if (now >= binding.expiresAtMs) {
        this.affinityTable.delete(key);
      }
    }
  }

  private buildPinnedCandidates(
    rule: RouteRule,
    pinnedRef: RouteTargetRef,
  ): ResolvedCandidate[] {
    if (rule.targets.length === 0) {
      return [];
    }

    const minPriority = Math.min(...rule.targets.map((t) => t.priority));
    const toCandidate = (ref: RouteTargetRef): ResolvedCandidate => {
      const upstream = this.upstreamMap.get(ref.upstreamId)!;
      const resolvedModel = ref.model?.trim() || upstream.defaultModel;
      return {
        upstream,
        model: resolvedModel,
        priority: ref.priority,
        weight: ref.weight,
        isFallback: ref.priority > minPriority,
      };
    };

    const rest = rule.targets
      .filter((t) => t !== pinnedRef)
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return b.weight - a.weight;
      });

    return [toCandidate(pinnedRef), ...rest.map(toCandidate)];
  }

  private resolveRuleBySwrr(rule: RouteRule): ResolvedCandidate[] {
    if (rule.targets.length === 0) {
      return [];
    }

    const groups = new Map<number, RouteTargetRef[]>();
    for (const target of rule.targets) {
      const list = groups.get(target.priority);
      if (list) {
        list.push(target);
      } else {
        groups.set(target.priority, [target]);
      }
    }

    const priorities = [...groups.keys()].sort((a, b) => a - b);
    const minPriority = priorities[0];
    const candidates: ResolvedCandidate[] = [];

    for (const priority of priorities) {
      const groupTargets = groups.get(priority)!;
      const ordered = this.orderGroupBySwrr(
        `${rule.alias}::${priority}`,
        groupTargets,
      );
      const isFallback = priority > minPriority;

      for (const ref of ordered) {
        const upstream = this.upstreamMap.get(ref.upstreamId)!;
        const resolvedModel = ref.model?.trim() || upstream.defaultModel;
        candidates.push({
          upstream,
          model: resolvedModel,
          priority: ref.priority,
          weight: ref.weight,
          isFallback,
        });
      }
    }

    return candidates;
  }

  /**
   * Nginx Smooth Weighted Round-Robin (SWRR)：
   * 每轮给同组所有节点累加有效权重，选出 currentWeight 最大的节点作为首选并减去总权重；
   * 同组其余节点按更新后的 currentWeight 降序排列作为组内备选，保证单次请求的候选列表完整。
   */
  private orderGroupBySwrr(
    groupKey: string,
    targets: RouteTargetRef[],
  ): RouteTargetRef[] {
    if (targets.length <= 1) {
      return targets;
    }

    let currentWeights = this.swrrState.get(groupKey);
    if (!currentWeights || currentWeights.length !== targets.length) {
      currentWeights = new Array<number>(targets.length).fill(0);
      this.swrrState.set(groupKey, currentWeights);
    }

    const effectiveWeights = targets.map((t) =>
      Number.isFinite(t.weight) ? Math.max(1, Math.floor(t.weight)) : 1,
    );
    let totalWeight = 0;
    let bestIdx = 0;

    for (let i = 0; i < targets.length; i += 1) {
      totalWeight += effectiveWeights[i];
      currentWeights[i] += effectiveWeights[i];
      if (currentWeights[i] > currentWeights[bestIdx]) {
        bestIdx = i;
      }
    }

    currentWeights[bestIdx] -= totalWeight;

    const restIndices: number[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      if (i !== bestIdx) {
        restIndices.push(i);
      }
    }

    restIndices.sort((a, b) => {
      const cwDiff = currentWeights![b] - currentWeights![a];
      if (cwDiff !== 0) return cwDiff;
      const wDiff = effectiveWeights[b] - effectiveWeights[a];
      if (wDiff !== 0) return wDiff;
      return a - b;
    });

    return [targets[bestIdx], ...restIndices.map((idx) => targets[idx])];
  }
}
// #endregion sticky-router
