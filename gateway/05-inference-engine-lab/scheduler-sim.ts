import { runKvCacheComparison } from './kv-cache-sim.js';
import { computePercentile } from './metrics.js';
import type {
  BatchComparisonReport,
  BatchMetricsSummary,
  BatchSlotTimelineRow,
  PdComparisonReport,
  PdMetricsSummary,
  RequestScheduleTrace,
  SchedulerPhysicsConfig,
  SimulationRunReport,
  SimWorkloadRequest,
} from './types.js';

export const DEFAULT_PHYSICS_CONFIG: SchedulerPhysicsConfig = {
  maxBatchSize: 4,
  prefillBaseMs: 20,
  prefillMsPerToken: 0.12,
  decodeBaseStepMs: 15,
  decodePerSeqMs: 1.5,
  kvTransferBaseMs: 18,
  kvTransferMsPerToken: 0.01,
};

export const DEFAULT_BATCH_WORKLOAD: SimWorkloadRequest[] = [
  {
    id: 'req-1',
    label: 'Tool参数生成',
    arrivalMs: 0,
    promptTokens: 256,
    outputTokens: 12,
  },
  {
    id: 'req-2',
    label: '长代码重构',
    arrivalMs: 0,
    promptTokens: 512,
    outputTokens: 84,
  },
  {
    id: 'req-3',
    label: '短摘要回复',
    arrivalMs: 0,
    promptTokens: 320,
    outputTokens: 16,
  },
  {
    id: 'req-4',
    label: '中等分析',
    arrivalMs: 0,
    promptTokens: 384,
    outputTokens: 32,
  },
  {
    id: 'req-5',
    label: '新到达问答',
    arrivalMs: 120,
    promptTokens: 256,
    outputTokens: 20,
  },
  {
    id: 'req-6',
    label: '新到达Tool',
    arrivalMs: 240,
    promptTokens: 256,
    outputTokens: 16,
  },
];

export const DEFAULT_PD_WORKLOAD: SimWorkloadRequest[] = [
  {
    id: 'dec-1',
    label: 'Decode流-1',
    arrivalMs: 0,
    promptTokens: 256,
    outputTokens: 40,
  },
  {
    id: 'dec-2',
    label: 'Decode流-2',
    arrivalMs: 0,
    promptTokens: 256,
    outputTokens: 40,
  },
  {
    id: 'dec-3',
    label: 'Decode流-3',
    arrivalMs: 0,
    promptTokens: 256,
    outputTokens: 40,
  },
  {
    id: 'pre-1',
    label: '重Prefill突发-1',
    arrivalMs: 120,
    promptTokens: 3072,
    outputTokens: 16,
  },
  {
    id: 'pre-2',
    label: '重Prefill突发-2',
    arrivalMs: 280,
    promptTokens: 3072,
    outputTokens: 16,
  },
];

interface IndexedRequest {
  index: number;
  req: SimWorkloadRequest;
}

interface ActiveSlotState {
  index: number;
  req: SimWorkloadRequest;
  startMs: number;
  firstTokenMs: number;
  lastTokenAt: number;
  finishMs: number;
  remaining: number;
  itlMsList: number[];
}

function normalizeConfig(
  config: SchedulerPhysicsConfig,
): SchedulerPhysicsConfig {
  return {
    ...config,
    maxBatchSize: Math.max(1, Math.floor(config.maxBatchSize)),
  };
}

function prefillDurationMs(
  promptTokens: number,
  config: SchedulerPhysicsConfig,
): number {
  return config.prefillBaseMs + promptTokens * config.prefillMsPerToken;
}

function decodeStepDurationMs(
  activeCount: number,
  config: SchedulerPhysicsConfig,
): number {
  return config.decodeBaseStepMs + activeCount * config.decodePerSeqMs;
}

function kvTransferDurationMs(
  promptTokens: number,
  config: SchedulerPhysicsConfig,
): number {
  return config.kvTransferBaseMs + promptTokens * config.kvTransferMsPerToken;
}

function sortByArrival(workload: SimWorkloadRequest[]): IndexedRequest[] {
  return workload
    .map((req, index) => ({ index, req }))
    .sort((a, b) => a.req.arrivalMs - b.req.arrivalMs || a.index - b.index);
}

function buildTrace(state: ActiveSlotState): RequestScheduleTrace {
  return {
    id: state.req.id,
    label: state.req.label,
    arrivalMs: state.req.arrivalMs,
    startMs: state.startMs,
    firstTokenMs: state.firstTokenMs,
    finishMs: state.finishMs,
    queueWaitMs: state.startMs - state.req.arrivalMs,
    ttftMs: state.firstTokenMs - state.req.arrivalMs,
    outputTokens: state.req.outputTokens,
    itlMsList: state.itlMsList,
    maxItlMs:
      state.itlMsList.length > 0 ? Math.max(...state.itlMsList) : null,
  };
}

function finalizeBatchSummary(
  strategy: 'static' | 'continuous',
  makespanMs: number,
  activeSlotSteps: number,
  bubbleSlotSteps: number,
  indexedTraces: Array<{ index: number; trace: RequestScheduleTrace }>,
  timeline: BatchSlotTimelineRow[],
): BatchMetricsSummary {
  const traces = [...indexedTraces]
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.trace);

  const totalOutputTokens = traces.reduce((sum, t) => sum + t.outputTokens, 0);
  const totalThroughputTokPerSec =
    makespanMs > 0 ? (totalOutputTokens / makespanMs) * 1000 : 0;
  const avgQueueWaitMs =
    traces.length > 0
      ? traces.reduce((sum, t) => sum + t.queueWaitMs, 0) / traces.length
      : 0;
  const avgTtftMs =
    traces.length > 0
      ? traces.reduce((sum, t) => sum + t.ttftMs, 0) / traces.length
      : 0;
  const totalSlotSteps = activeSlotSteps + bubbleSlotSteps;
  const activeSlotRatio =
    totalSlotSteps > 0 ? activeSlotSteps / totalSlotSteps : 0;

  return {
    strategy,
    makespanMs,
    totalOutputTokens,
    totalThroughputTokPerSec,
    avgQueueWaitMs,
    avgTtftMs,
    activeSlotSteps,
    bubbleSlotSteps,
    activeSlotRatio,
    traces,
    timeline,
  };
}

// #region continuous-batching
export function simulateStaticBatching(
  workload: SimWorkloadRequest[],
  rawConfig: SchedulerPhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): BatchMetricsSummary {
  const config = normalizeConfig(rawConfig);
  const pending = sortByArrival(workload);
  const timeline: BatchSlotTimelineRow[] = Array.from(
    { length: config.maxBatchSize },
    (_, slotIndex) => ({ slotIndex, cells: [] }),
  );
  const indexedTraces: Array<{ index: number; trace: RequestScheduleTrace }> = [];

  let clockMs = 0;
  let activeSlotSteps = 0;
  let bubbleSlotSteps = 0;

  while (pending.length > 0) {
    if (pending[0].req.arrivalMs > clockMs) {
      clockMs = pending[0].req.arrivalMs;
    }

    const wave: IndexedRequest[] = [];
    while (
      wave.length < config.maxBatchSize &&
      pending.length > 0 &&
      pending[0].req.arrivalMs <= clockMs
    ) {
      wave.push(pending.shift()!);
    }

    const waveStartMs = clockMs;
    const wavePrefillMs = wave.reduce(
      (sum, item) => sum + prefillDurationMs(item.req.promptTokens, config),
      0,
    );
    clockMs += wavePrefillMs;

    for (let s = 0; s < config.maxBatchSize; s += 1) {
      if (s < wave.length) {
        timeline[s].cells.push('P');
        activeSlotSteps += 1;
      } else {
        timeline[s].cells.push('.');
        bubbleSlotSteps += 1;
      }
    }

    const waveStates: ActiveSlotState[] = wave.map((item) => {
      const remaining = Math.max(0, item.req.outputTokens - 1);
      return {
        index: item.index,
        req: item.req,
        startMs: waveStartMs,
        firstTokenMs: clockMs,
        lastTokenAt: clockMs,
        finishMs: remaining === 0 ? clockMs : 0,
        remaining,
        itlMsList: [],
      };
    });

    const maxRemaining = waveStates.reduce(
      (max, state) => Math.max(max, state.remaining),
      0,
    );
    const stepMs = decodeStepDurationMs(waveStates.length, config);

    for (let step = 0; step < maxRemaining; step += 1) {
      clockMs += stepMs;
      for (let s = 0; s < config.maxBatchSize; s += 1) {
        const state = waveStates[s];
        if (state && state.remaining > 0) {
          state.itlMsList.push(clockMs - state.lastTokenAt);
          state.lastTokenAt = clockMs;
          state.remaining -= 1;
          if (state.remaining === 0) {
            state.finishMs = clockMs;
          }
          timeline[s].cells.push('D');
          activeSlotSteps += 1;
        } else {
          timeline[s].cells.push('.');
          bubbleSlotSteps += 1;
        }
      }
    }

    for (const state of waveStates) {
      indexedTraces.push({ index: state.index, trace: buildTrace(state) });
    }
  }

  return finalizeBatchSummary(
    'static',
    clockMs,
    activeSlotSteps,
    bubbleSlotSteps,
    indexedTraces,
    timeline,
  );
}

export function simulateContinuousBatching(
  workload: SimWorkloadRequest[],
  rawConfig: SchedulerPhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): BatchMetricsSummary {
  const config = normalizeConfig(rawConfig);
  const pending = sortByArrival(workload);
  const slots: Array<ActiveSlotState | null> = Array.from(
    { length: config.maxBatchSize },
    () => null,
  );
  const timeline: BatchSlotTimelineRow[] = Array.from(
    { length: config.maxBatchSize },
    (_, slotIndex) => ({ slotIndex, cells: [] }),
  );
  const indexedTraces: Array<{ index: number; trace: RequestScheduleTrace }> = [];

  let clockMs = 0;
  let activeSlotSteps = 0;
  let bubbleSlotSteps = 0;

  while (pending.length > 0 || slots.some((slot) => slot !== null)) {
    const hasActiveSlots = slots.some((slot) => slot !== null);
    if (!hasActiveSlots && pending.length > 0 && pending[0].req.arrivalMs > clockMs) {
      clockMs = pending[0].req.arrivalMs;
    }

    // Admit any arrived waiting requests into free slots on this iteration
    const newlyAdmitted = new Set<number>();
    let admittedPrefillMs = 0;

    for (let s = 0; s < config.maxBatchSize; s += 1) {
      if (
        slots[s] === null &&
        pending.length > 0 &&
        pending[0].req.arrivalMs <= clockMs
      ) {
        const item = pending.shift()!;
        const remaining = Math.max(0, item.req.outputTokens - 1);
        slots[s] = {
          index: item.index,
          req: item.req,
          startMs: clockMs,
          firstTokenMs: 0,
          lastTokenAt: 0,
          finishMs: 0,
          remaining,
          itlMsList: [],
        };
        newlyAdmitted.add(s);
        admittedPrefillMs += prefillDurationMs(item.req.promptTokens, config);
      }
    }

    if (newlyAdmitted.size > 0) {
      clockMs += admittedPrefillMs;
      for (let s = 0; s < config.maxBatchSize; s += 1) {
        if (newlyAdmitted.has(s)) {
          timeline[s].cells.push('P');
          activeSlotSteps += 1;
          const slot = slots[s]!;
          slot.firstTokenMs = clockMs;
          slot.lastTokenAt = clockMs;
          if (slot.remaining === 0) {
            slot.finishMs = clockMs;
            indexedTraces.push({ index: slot.index, trace: buildTrace(slot) });
            slots[s] = null;
          }
        } else {
          timeline[s].cells.push('.');
          bubbleSlotSteps += 1;
        }
      }

      if (slots.every((slot) => slot === null)) {
        continue;
      }
    }

    // Run a single iteration-level Decode step for all active slots
    let activeCount = 0;
    for (const slot of slots) {
      if (slot !== null) {
        activeCount += 1;
      }
    }

    if (activeCount > 0) {
      const stepMs = decodeStepDurationMs(activeCount, config);
      clockMs += stepMs;

      for (let s = 0; s < config.maxBatchSize; s += 1) {
        const slot = slots[s];
        if (slot !== null) {
          slot.itlMsList.push(clockMs - slot.lastTokenAt);
          slot.lastTokenAt = clockMs;
          slot.remaining -= 1;
          timeline[s].cells.push('D');
          activeSlotSteps += 1;

          if (slot.remaining === 0) {
            slot.finishMs = clockMs;
            indexedTraces.push({ index: slot.index, trace: buildTrace(slot) });
            slots[s] = null;
          }
        } else {
          timeline[s].cells.push('.');
          bubbleSlotSteps += 1;
        }
      }
    }
  }

  return finalizeBatchSummary(
    'continuous',
    clockMs,
    activeSlotSteps,
    bubbleSlotSteps,
    indexedTraces,
    timeline,
  );
}
// #endregion continuous-batching

function buildPdSummary(
  strategy: 'colocated' | 'disaggregated',
  makespanMs: number,
  kvTransferOverheadMs: number,
  traces: RequestScheduleTrace[],
): PdMetricsSummary {
  const allItl = traces.flatMap((t) => t.itlMsList);
  const avgTtftMs =
    traces.length > 0
      ? traces.reduce((sum, t) => sum + t.ttftMs, 0) / traces.length
      : 0;

  return {
    strategy,
    makespanMs,
    decodeItlP50Ms: computePercentile(allItl, 50),
    decodeItlP95Ms: computePercentile(allItl, 95),
    decodeItlP99Ms: computePercentile(allItl, 99),
    decodeMaxItlMs: allItl.length > 0 ? Math.max(...allItl) : null,
    avgTtftMs,
    kvTransferOverheadMs,
    traces,
  };
}

// #region pd-disaggregation
export function simulateColocatedPd(
  workload: SimWorkloadRequest[],
  rawConfig: SchedulerPhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): PdMetricsSummary {
  const config = normalizeConfig(rawConfig);
  // Colocated engine shares one GPU between Prefill and Decode:
  // new Prefill requests pause all currently running Decode streams.
  const run = simulateContinuousBatching(workload, config);
  return buildPdSummary('colocated', run.makespanMs, 0, run.traces);
}

export function simulateDisaggregatedPd(
  workload: SimWorkloadRequest[],
  rawConfig: SchedulerPhysicsConfig = DEFAULT_PHYSICS_CONFIG,
): PdMetricsSummary {
  const config = normalizeConfig(rawConfig);
  const sorted = sortByArrival(workload);

  // Stage 1: Dedicated Prefill Pool (serialized prefill + KV transfer over network)
  let prefillClockMs = 0;
  let kvTransferOverheadMs = 0;
  const readyQueue: Array<{
    index: number;
    req: SimWorkloadRequest;
    startMs: number;
    readyAtMs: number;
  }> = [];

  for (const item of sorted) {
    const startMs = Math.max(prefillClockMs, item.req.arrivalMs);
    const prefillMs = prefillDurationMs(item.req.promptTokens, config);
    const kvTransferMs = kvTransferDurationMs(item.req.promptTokens, config);
    const readyAtMs = startMs + prefillMs + kvTransferMs;
    prefillClockMs = readyAtMs;
    kvTransferOverheadMs += kvTransferMs;
    readyQueue.push({
      index: item.index,
      req: item.req,
      startMs,
      readyAtMs,
    });
  }

  // Stage 2: Dedicated Decode Pool (isolated GPU, never stalled by Prefill)
  const slots: Array<ActiveSlotState | null> = Array.from(
    { length: config.maxBatchSize },
    () => null,
  );
  const indexedTraces: Array<{ index: number; trace: RequestScheduleTrace }> = [];
  let decodeClockMs = 0;

  while (readyQueue.length > 0 || slots.some((slot) => slot !== null)) {
    const hasActiveSlots = slots.some((slot) => slot !== null);
    if (
      !hasActiveSlots &&
      readyQueue.length > 0 &&
      readyQueue[0].readyAtMs > decodeClockMs
    ) {
      decodeClockMs = readyQueue[0].readyAtMs;
    }

    for (let s = 0; s < config.maxBatchSize; s += 1) {
      while (
        slots[s] === null &&
        readyQueue.length > 0 &&
        readyQueue[0].readyAtMs <= decodeClockMs
      ) {
        const ready = readyQueue.shift()!;
        const remaining = Math.max(0, ready.req.outputTokens - 1);
        const state: ActiveSlotState = {
          index: ready.index,
          req: ready.req,
          startMs: ready.startMs,
          firstTokenMs: decodeClockMs,
          lastTokenAt: decodeClockMs,
          finishMs: remaining === 0 ? decodeClockMs : 0,
          remaining,
          itlMsList: [],
        };

        if (remaining === 0) {
          indexedTraces.push({ index: state.index, trace: buildTrace(state) });
        } else {
          slots[s] = state;
        }
      }
    }

    let activeCount = 0;
    for (const slot of slots) {
      if (slot !== null) {
        activeCount += 1;
      }
    }

    if (activeCount > 0) {
      const stepMs = decodeStepDurationMs(activeCount, config);
      decodeClockMs += stepMs;

      for (let s = 0; s < config.maxBatchSize; s += 1) {
        const slot = slots[s];
        if (slot !== null) {
          slot.itlMsList.push(decodeClockMs - slot.lastTokenAt);
          slot.lastTokenAt = decodeClockMs;
          slot.remaining -= 1;

          if (slot.remaining === 0) {
            slot.finishMs = decodeClockMs;
            indexedTraces.push({ index: slot.index, trace: buildTrace(slot) });
            slots[s] = null;
          }
        }
      }
    }
  }

  const traces = [...indexedTraces]
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.trace);
  const makespanMs = Math.max(prefillClockMs, decodeClockMs);

  return buildPdSummary(
    'disaggregated',
    makespanMs,
    kvTransferOverheadMs,
    traces,
  );
}
// #endregion pd-disaggregation

export function runBatchingComparison(
  workload: SimWorkloadRequest[] = DEFAULT_BATCH_WORKLOAD,
  config?: Partial<SchedulerPhysicsConfig>,
): BatchComparisonReport {
  const mergedConfig = normalizeConfig({
    ...DEFAULT_PHYSICS_CONFIG,
    ...config,
  });
  const staticBatch = simulateStaticBatching(workload, mergedConfig);
  const continuousBatch = simulateContinuousBatching(workload, mergedConfig);

  const throughputGainPct =
    staticBatch.totalThroughputTokPerSec > 0
      ? ((continuousBatch.totalThroughputTokPerSec -
          staticBatch.totalThroughputTokPerSec) /
          staticBatch.totalThroughputTokPerSec) *
        100
      : 0;
  const makespanReductionPct =
    staticBatch.makespanMs > 0
      ? ((staticBatch.makespanMs - continuousBatch.makespanMs) /
          staticBatch.makespanMs) *
        100
      : 0;

  return {
    config: mergedConfig,
    workload: workload.map((req) => ({ ...req })),
    staticBatch,
    continuousBatch,
    throughputGainPct,
    makespanReductionPct,
  };
}

export function runPdComparison(
  workload: SimWorkloadRequest[] = DEFAULT_PD_WORKLOAD,
  config?: Partial<SchedulerPhysicsConfig>,
): PdComparisonReport {
  const mergedConfig = normalizeConfig({
    ...DEFAULT_PHYSICS_CONFIG,
    ...config,
  });
  const colocated = simulateColocatedPd(workload, mergedConfig);
  const disaggregated = simulateDisaggregatedPd(workload, mergedConfig);

  const maxItlReductionPct =
    colocated.decodeMaxItlMs !== null &&
    colocated.decodeMaxItlMs > 0 &&
    disaggregated.decodeMaxItlMs !== null
      ? ((colocated.decodeMaxItlMs - disaggregated.decodeMaxItlMs) /
          colocated.decodeMaxItlMs) *
        100
      : 0;

  return {
    config: mergedConfig,
    workload: workload.map((req) => ({ ...req })),
    colocated,
    disaggregated,
    maxItlReductionPct,
  };
}

export function runAllSimulations(): SimulationRunReport {
  return {
    timestamp: new Date().toISOString(),
    kv: runKvCacheComparison(),
    batching: runBatchingComparison(),
    pd: runPdComparison(),
  };
}
