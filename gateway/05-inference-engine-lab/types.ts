export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ProbeRequestOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  includeUsage?: boolean;
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
}

export interface ProbeMetrics {
  ok: boolean;
  status: number;
  error?: string;
  model: string;
  ttftMs: number | null;
  totalMs: number;
  decodeMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  cacheHitRatio: number | null;
  tpotMs: number | null;
  tpotEstimated: boolean;
  prefillTokensPerSec: number | null;
  decodeTokensPerSec: number | null;
  itlMsList: number[];
  itlP50Ms: number | null;
  itlP95Ms: number | null;
  itlP99Ms: number | null;
  maxItlMs: number | null;
  chunkCount: number;
  reasoningChars: number;
  contentChars: number;
  outputPreview: string;
}

export interface PrefixAlignmentReport {
  renderedLenA: number;
  renderedLenB: number;
  lcpChars: number;
  lcpRatio: number;
  firstDiffOffset: number;
  diffContextA: string;
  diffContextB: string;
}

export type BenchmarkSuiteName = 'prefill' | 'prefix' | 'concurrency' | 'thinking';

export interface PrefillScalingPoint {
  label: string;
  targetTokens: number;
  probe: ProbeMetrics;
}

export interface PrefillScalingReport {
  points: PrefillScalingPoint[];
  ttftGrowthRatio: number | null;
  decodeSpeedRatio: number | null;
}

export interface PrefixCacheCase {
  label: 'cold_miss' | 'warm_hit' | 'prefix_bust';
  description: string;
  probe: ProbeMetrics;
}

export interface PrefixCacheReport {
  coldMiss: PrefixCacheCase;
  warmHit: PrefixCacheCase;
  prefixBust: PrefixCacheCase;
  hitVsColdAlignment: PrefixAlignmentReport;
  bustVsColdAlignment: PrefixAlignmentReport;
  ttftSpeedupHitVsMiss: number | null;
  ttftPenaltyBustVsHit: number | null;
}

export interface ConcurrencyLevelReport {
  concurrency: number;
  wallClockMs: number;
  probes: ProbeMetrics[];
  avgTtftMs: number | null;
  maxTtftMs: number | null;
  avgDecodeTokPerSec: number | null;
  maxItlMs: number | null;
  aggregateDecodeTokPerSec: number | null;
}

export interface InterferenceReport {
  baselineShort: ProbeMetrics;
  interferedShort: ProbeMetrics;
  longPrefill: ProbeMetrics;
  injectDelayMs: number;
  maxItlAmplification: number | null;
}

export interface ConcurrencyReport {
  levels: ConcurrencyLevelReport[];
  interference: InterferenceReport;
}

export interface ThinkingBudgetCase {
  label: 'concise' | 'deep';
  maxTokens: number;
  probe: ProbeMetrics;
  prefillSharePct: number | null;
  decodeSharePct: number | null;
}

export interface ThinkingBudgetReport {
  concise: ThinkingBudgetCase;
  deep: ThinkingBudgetCase;
  totalTimeRatio: number | null;
}

export interface BenchmarkRunReport {
  timestamp: string;
  baseUrl: string;
  model: string;
  suites: BenchmarkSuiteName[];
  prefill?: PrefillScalingReport;
  prefix?: PrefixCacheReport;
  concurrency?: ConcurrencyReport;
  thinking?: ThinkingBudgetReport;
}

export interface KvRequestSpec {
  id: string;
  label: string;
  prefixGroup?: string;
  prefixTokens: number;
  uniquePromptTokens: number;
  decodeTokens: number;
  maxModelLen: number;
}

export interface KvBlockVisualCell {
  blockId: number;
  kind: 'free' | 'shared' | 'private' | 'reserved_waste';
  owner: string;
  refCount: number;
}

export interface KvAllocationSummary {
  strategy: 'contiguous' | 'paged_cow';
  totalBlocks: number;
  blockSize: number;
  totalCapacityTokens: number;
  totalRequests: number;
  admittedRequests: number;
  oomRejected: number;
  logicalBlocksUsed: number;
  physicalBlocksUsed: number;
  sharedBlocksSaved: number;
  cowCopies: number;
  actualTokensUsed: number;
  reservedCapacityTokens: number;
  memoryUtilizationPct: number;
  wasteRatioPct: number;
  blockMap: KvBlockVisualCell[];
}

export interface KvComparisonReport {
  blockSize: number;
  totalBlocks: number;
  workload: KvRequestSpec[];
  contiguous: KvAllocationSummary;
  pagedCow: KvAllocationSummary;
  physicalBlockReductionPct: number;
}

export interface SimWorkloadRequest {
  id: string;
  label: string;
  arrivalMs: number;
  promptTokens: number;
  outputTokens: number;
}

export interface SchedulerPhysicsConfig {
  maxBatchSize: number;
  prefillBaseMs: number;
  prefillMsPerToken: number;
  decodeBaseStepMs: number;
  decodePerSeqMs: number;
  kvTransferBaseMs: number;
  kvTransferMsPerToken: number;
}

export interface RequestScheduleTrace {
  id: string;
  label: string;
  arrivalMs: number;
  startMs: number;
  firstTokenMs: number;
  finishMs: number;
  queueWaitMs: number;
  ttftMs: number;
  outputTokens: number;
  itlMsList: number[];
  maxItlMs: number | null;
}

export interface BatchSlotTimelineRow {
  slotIndex: number;
  cells: Array<'P' | 'D' | '.'>;
}

export interface BatchMetricsSummary {
  strategy: 'static' | 'continuous';
  makespanMs: number;
  totalOutputTokens: number;
  totalThroughputTokPerSec: number;
  avgQueueWaitMs: number;
  avgTtftMs: number;
  activeSlotSteps: number;
  bubbleSlotSteps: number;
  activeSlotRatio: number;
  traces: RequestScheduleTrace[];
  timeline: BatchSlotTimelineRow[];
}

export interface BatchComparisonReport {
  config: SchedulerPhysicsConfig;
  workload: SimWorkloadRequest[];
  staticBatch: BatchMetricsSummary;
  continuousBatch: BatchMetricsSummary;
  throughputGainPct: number;
  makespanReductionPct: number;
}

export interface PdMetricsSummary {
  strategy: 'colocated' | 'disaggregated';
  makespanMs: number;
  decodeItlP50Ms: number | null;
  decodeItlP95Ms: number | null;
  decodeItlP99Ms: number | null;
  decodeMaxItlMs: number | null;
  avgTtftMs: number;
  kvTransferOverheadMs: number;
  traces: RequestScheduleTrace[];
}

export interface PdComparisonReport {
  config: SchedulerPhysicsConfig;
  workload: SimWorkloadRequest[];
  colocated: PdMetricsSummary;
  disaggregated: PdMetricsSummary;
  maxItlReductionPct: number;
}

export interface SimulationRunReport {
  timestamp: string;
  kv: KvComparisonReport;
  batching: BatchComparisonReport;
  pd: PdComparisonReport;
}
