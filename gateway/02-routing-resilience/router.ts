import type { RouteRule, RouteTargetRef, UpstreamTarget } from './types.js';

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
}

// #region model-router
/**
 * 逻辑模型别名路由器：
 * 1. 精确命中逻辑别名（如 agent-auto）→ 按 priority 升序分组；
 *    - 最低 priority 组为主组（isFallback: false），其余更高 priority 组为备源组（isFallback: true）；
 *    - 同一 (alias, priority) 组内采用 Nginx Smooth Weighted Round-Robin (SWRR) 选出本次首选，
 *      并将其余同组节点按当前欠债权重排序作为组内故障转移顺序，保证高权重节点平滑分摊流量且无单点丢失。
 * 2. 未命中逻辑别名但命中某上游的物理模型名（defaultModel）→ 直连该上游（routeAlias: 'direct'）。
 * 3. 未知或空模型名 → 回落到 defaultRoute。
 */
export class ModelRouter {
  private readonly upstreams: UpstreamTarget[];
  private readonly upstreamMap: Map<string, UpstreamTarget>;
  private readonly routes: RouteRule[];
  private readonly routeMap: Map<string, RouteRule>;
  private readonly defaultRoute: string;
  private readonly swrrState = new Map<string, number[]>();

  constructor(
    upstreams: UpstreamTarget[],
    routes: RouteRule[],
    defaultRoute: string,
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
  }

  resolve(requestedModel: string): RouteResolution {
    const trimmed = (requestedModel ?? '').trim();

    // 1. 精确匹配逻辑模型别名
    if (trimmed) {
      const exactRule = this.routeMap.get(trimmed);
      if (exactRule) {
        return {
          routeAlias: exactRule.alias,
          candidates: this.resolveRule(exactRule),
        };
      }

      // 2. 物理模型名直连（匹配任意上游的 defaultModel）
      const directUpstream = this.upstreams.find(
        (u) => u.defaultModel === trimmed,
      );
      if (directUpstream) {
        return {
          routeAlias: 'direct',
          candidates: [
            {
              upstream: directUpstream,
              model: directUpstream.defaultModel,
              priority: 1,
              weight: 1,
              isFallback: false,
            },
          ],
        };
      }
    }

    // 3. 未知或空模型名回落到默认路由
    const fallbackRule = this.routeMap.get(this.defaultRoute);
    if (!fallbackRule) {
      throw new Error(
        `无法解析模型 "${requestedModel}"：默认路由 "${this.defaultRoute}" 不存在`,
      );
    }

    return {
      routeAlias: fallbackRule.alias,
      candidates: this.resolveRule(fallbackRule),
    };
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

  private resolveRule(rule: RouteRule): ResolvedCandidate[] {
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
// #endregion model-router
