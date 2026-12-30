import crypto from 'node:crypto';
import {
  analyzePrefixAlignment,
  probeChatCompletion,
  resolveEngineModel,
} from './metrics.js';
import type {
  BenchmarkRunReport,
  BenchmarkSuiteName,
  ChatMessage,
  ConcurrencyLevelReport,
  ConcurrencyReport,
  PrefillScalingPoint,
  PrefillScalingReport,
  PrefixCacheReport,
  ProbeMetrics,
  ThinkingBudgetCase,
  ThinkingBudgetReport,
  ToolDefinition,
} from './types.js';

export const CANONICAL_BENCHMARK_SUITES: readonly BenchmarkSuiteName[] = [
  'prefill',
  'prefix',
  'concurrency',
  'thinking',
];

export interface BenchmarkSuiteContext {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  prefillTargets?: number[];
  prefillMaxTokens?: number;
  prefixTargetTokens?: number;
  prefixMaxTokens?: number;
  concurrencyLevels?: number[];
  concurrencyPromptTokens?: number;
  concurrencyMaxTokens?: number;
  interferenceShortMaxTokens?: number;
  interferenceLongPromptTokens?: number;
  interferenceDelayMs?: number;
  thinkingConciseMaxTokens?: number;
  thinkingDeepMaxTokens?: number;
  onProgress?: (line: string) => void;
}

export interface BenchmarkRunnerOptions
  extends Omit<BenchmarkSuiteContext, 'model'> {
  model?: string;
  suites?: BenchmarkSuiteName[];
  warmup?: boolean;
}

const TECHNICAL_PROSE_SEGMENTS: readonly string[] = [
  'Modern autoregressive Transformer inference splits execution into two distinct physical regimes: compute-bound Prefill over all prompt tokens in parallel and memory-bandwidth-bound Decode generating one token per forward step.',
  'During Prefill, matrix-matrix multiplications saturate tensor cores so Time To First Token scales roughly linearly with uncached prompt length until quadratic attention overhead dominates at long contexts.',
  'During Decode, each step loads the entire model weight matrix and accumulated KV Cache from HBM or unified memory to compute a single token vector, making Inter-Token Latency tightly constrained by memory bandwidth.',
  'PagedAttention partitions KV Cache tensors into fixed-size physical blocks mapped through per-sequence logical block tables, eliminating contiguous pre-allocation fragmentation and enabling Copy-on-Write prefix sharing across parallel branches.',
  'Continuous iteration-level batching admits waiting requests into freed slots on every decode iteration instead of waiting for the longest sequence in a static wave to finish, removing tail bubbles and lifting effective throughput.',
  'Prefix caching indexes KV blocks by the exact token sequence from offset zero; mutating a single timestamp or request identifier at the start of the system prompt invalidates the entire cached suffix.',
  'Colocated serving shares GPU compute between Prefill and Decode so sudden heavy Prefill bursts pause active Decode streams and spike tail ITL, whereas Prefill-Decode disaggregation isolates Decode jitter at the cost of KV transfer overhead.',
];

const AGENT_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 source file from the repository workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Workspace-relative file path to read.',
          },
          startLine: {
            type: 'integer',
            description: 'Optional 1-indexed start line.',
          },
          endLine: {
            type: 'integer',
            description: 'Optional 1-indexed end line.',
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Execute a read-only diagnostic or test command inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command string to execute.',
          },
          timeoutMs: {
            type: 'integer',
            description: 'Optional execution timeout in milliseconds.',
          },
        },
        required: ['command'],
      },
    },
  },
];

function nextNonce(): string {
  return crypto.randomUUID().slice(0, 8);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function averageOrNull(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return sum / values.length;
}

function maxOrNull(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  return Math.max(...values);
}

function fmtMetric(value: number | null, unit: string, digits = 1): string {
  if (value === null || !Number.isFinite(value)) {
    return '-';
  }
  return `${value.toFixed(digits)}${unit}`;
}

export function buildTokenPaddedText(targetTokens: number, nonce: string): string {
  const prefix = `[run-nonce:${nonce}] `;
  const targetChars = Math.max(prefix.length, Math.round(targetTokens * 4));
  if (targetChars <= prefix.length) {
    return prefix;
  }

  let body = prefix;
  let segmentIndex = 0;
  while (body.length < targetChars) {
    const segment =
      TECHNICAL_PROSE_SEGMENTS[segmentIndex % TECHNICAL_PROSE_SEGMENTS.length];
    body += `[Note ${segmentIndex + 1}] ${segment} `;
    segmentIndex += 1;
  }

  return body.slice(0, targetChars).trimEnd();
}

function buildAgentSystemPrompt(targetTokens: number, nonce: string): string {
  const header = [
    `[run-nonce:${nonce}]`,
    'You are an Autonomous Engineering Agent operating behind an Agent-Aware Inference Gateway.',
    'Follow these three architectural rules strictly:',
    'Rule #1 (Agent Harness): Always keep system instructions and tool schemas byte-for-byte stable across turns, never inject volatile timestamps at the front of the system prompt, and verify outputs with tests.',
    'Rule #2 (Inference Gateway): Route multi-turn agent sessions with sticky prefix affinity, enforce per-tenant RPM/TPM rate limits and USD budgets, and audit sensitive inputs before forwarding upstream.',
    'Rule #3 (KV Cache Affinity): Because Prefix Cache indexes KV blocks from token offset zero, preserving an identical leading prefix allows warm requests to skip redundant Prefill compute.',
    '',
    'Reference Engineering Corpus:',
  ].join('\n');

  const targetChars = Math.max(header.length + 32, Math.round(targetTokens * 4));
  let text = `${header}\n`;
  let idx = 0;
  while (text.length < targetChars) {
    const segment = TECHNICAL_PROSE_SEGMENTS[idx % TECHNICAL_PROSE_SEGMENTS.length];
    text += `(${idx + 1}) ${segment}\n`;
    idx += 1;
  }

  return text.slice(0, targetChars).trimEnd();
}

// #region bench-prefill
export async function runPrefillScalingSuite(
  ctx: BenchmarkSuiteContext,
): Promise<PrefillScalingReport> {
  const targets = ctx.prefillTargets ?? [256, 1024, 2048, 4096];
  const maxTokens = ctx.prefillMaxTokens ?? 48;
  const points: PrefillScalingPoint[] = [];

  for (const targetTokens of targets) {
    const label = `~${targetTokens}tok`;
    const nonce = nextNonce();
    ctx.onProgress?.(
      `[Bench] Prefill scaling ${label} (nonce=${nonce}, max_tokens=${maxTokens})...`,
    );

    const paddedContext = buildTokenPaddedText(targetTokens, nonce);
    const probe = await probeChatCompletion({
      baseUrl: ctx.baseUrl,
      apiKey: ctx.apiKey,
      model: ctx.model,
      timeoutMs: ctx.timeoutMs,
      maxTokens,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: `[run-nonce:${nonce}] You are a concise inference systems benchmark assistant. Reply briefly in plain text.`,
        },
        {
          role: 'user',
          content: `${paddedContext}\n\nQuestion: In one short sentence, name the two execution phases of LLM inference.`,
        },
      ],
    });

    points.push({ label, targetTokens, probe });
    ctx.onProgress?.(
      probe.ok
        ? `[Bench]   -> ${label}: TTFT=${fmtMetric(probe.ttftMs, 'ms')} | Decode=${fmtMetric(probe.decodeTokensPerSec, ' tok/s')} | prompt=${probe.promptTokens ?? '-'} cached=${probe.cachedTokens ?? '-'}`
        : `[Bench]   -> ${label}: FAILED (${probe.status}) ${probe.error ?? 'unknown error'}`,
    );
  }

  const okPoints = points.filter((pt) => pt.probe.ok);
  let ttftGrowthRatio: number | null = null;
  let decodeSpeedRatio: number | null = null;

  if (okPoints.length >= 2) {
    const first = okPoints[0].probe;
    const last = okPoints[okPoints.length - 1].probe;
    if (
      first.ttftMs !== null &&
      first.ttftMs > 0 &&
      last.ttftMs !== null
    ) {
      ttftGrowthRatio = last.ttftMs / first.ttftMs;
    }
    if (
      first.decodeTokensPerSec !== null &&
      first.decodeTokensPerSec > 0 &&
      last.decodeTokensPerSec !== null &&
      last.decodeTokensPerSec > 0
    ) {
      decodeSpeedRatio = last.decodeTokensPerSec / first.decodeTokensPerSec;
    }
  }

  return {
    points,
    ttftGrowthRatio,
    decodeSpeedRatio,
  };
}
// #endregion bench-prefill

// #region bench-prefix
export async function runPrefixCacheSuite(
  ctx: BenchmarkSuiteContext,
): Promise<PrefixCacheReport> {
  const targetTokens = ctx.prefixTargetTokens ?? 1500;
  const maxTokens = ctx.prefixMaxTokens ?? 48;
  const nonce = nextNonce();
  const basePrompt = buildAgentSystemPrompt(targetTokens, nonce);

  const coldMessages: ChatMessage[] = [
    { role: 'system', content: basePrompt },
    {
      role: 'user',
      content: 'Briefly summarize rule #1 of the Agent Harness in one sentence.',
    },
  ];
  const warmMessages: ChatMessage[] = [
    { role: 'system', content: basePrompt },
    {
      role: 'user',
      content: 'Briefly summarize rule #2 of the Inference Gateway in one sentence.',
    },
  ];
  const bustMessages: ChatMessage[] = [
    {
      role: 'system',
      content: `[current_time=2026-12-30T17:00:00Z]\n${basePrompt}`,
    },
    {
      role: 'user',
      content: 'Briefly summarize rule #3 of KV Cache affinity in one sentence.',
    },
  ];

  ctx.onProgress?.(
    `[Bench] Prefix Cache 1/3 cold_miss (~${targetTokens}tok system + 2 tools, nonce=${nonce})...`,
  );
  const coldProbe = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens,
    temperature: 0,
    messages: coldMessages,
    tools: AGENT_TOOLS,
  });
  ctx.onProgress?.(
    `[Bench]   -> cold_miss: TTFT=${fmtMetric(coldProbe.ttftMs, 'ms')} | cached=${coldProbe.cachedTokens ?? '-'}/${coldProbe.promptTokens ?? '-'}`,
  );

  ctx.onProgress?.('[Bench] Prefix Cache 2/3 warm_hit (identical system + tools)...');
  const warmProbe = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens,
    temperature: 0,
    messages: warmMessages,
    tools: AGENT_TOOLS,
  });
  ctx.onProgress?.(
    `[Bench]   -> warm_hit: TTFT=${fmtMetric(warmProbe.ttftMs, 'ms')} | cached=${warmProbe.cachedTokens ?? '-'}/${warmProbe.promptTokens ?? '-'}`,
  );

  ctx.onProgress?.(
    '[Bench] Prefix Cache 3/3 prefix_bust (prepended dynamic timestamp)...',
  );
  const bustProbe = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens,
    temperature: 0,
    messages: bustMessages,
    tools: AGENT_TOOLS,
  });
  ctx.onProgress?.(
    `[Bench]   -> prefix_bust: TTFT=${fmtMetric(bustProbe.ttftMs, 'ms')} | cached=${bustProbe.cachedTokens ?? '-'}/${bustProbe.promptTokens ?? '-'}`,
  );

  const hitVsColdAlignment = analyzePrefixAlignment(
    coldMessages,
    warmMessages,
    AGENT_TOOLS,
    AGENT_TOOLS,
  );
  const bustVsColdAlignment = analyzePrefixAlignment(
    coldMessages,
    bustMessages,
    AGENT_TOOLS,
    AGENT_TOOLS,
  );

  const ttftSpeedupHitVsMiss =
    coldProbe.ok &&
    warmProbe.ok &&
    coldProbe.ttftMs !== null &&
    warmProbe.ttftMs !== null &&
    warmProbe.ttftMs > 0
      ? coldProbe.ttftMs / warmProbe.ttftMs
      : null;

  const ttftPenaltyBustVsHit =
    bustProbe.ok &&
    warmProbe.ok &&
    bustProbe.ttftMs !== null &&
    warmProbe.ttftMs !== null &&
    warmProbe.ttftMs > 0
      ? bustProbe.ttftMs / warmProbe.ttftMs
      : null;

  return {
    coldMiss: {
      label: 'cold_miss',
      description: 'First request with fresh nonce-anchored system prompt + tools',
      probe: coldProbe,
    },
    warmHit: {
      label: 'warm_hit',
      description: 'Identical system prompt + tools, new user question',
      probe: warmProbe,
    },
    prefixBust: {
      label: 'prefix_bust',
      description: 'Prepended volatile timestamp before system prompt',
      probe: bustProbe,
    },
    hitVsColdAlignment,
    bustVsColdAlignment,
    ttftSpeedupHitVsMiss,
    ttftPenaltyBustVsHit,
  };
}
// #endregion bench-prefix

// #region bench-concurrency
export async function runConcurrencySuite(
  ctx: BenchmarkSuiteContext,
): Promise<ConcurrencyReport> {
  const levelTargets = ctx.concurrencyLevels ?? [1, 2, 4];
  const promptTokens = ctx.concurrencyPromptTokens ?? 512;
  const maxTokens = ctx.concurrencyMaxTokens ?? 48;
  const levels: ConcurrencyLevelReport[] = [];

  for (const concurrency of levelTargets) {
    ctx.onProgress?.(
      `[Bench] Concurrency level C=${concurrency} (~${promptTokens}tok prompt, max_tokens=${maxTokens})...`,
    );
    const startedAt = performance.now();
    const probes = await Promise.all(
      Array.from({ length: concurrency }, (_, idx) => {
        const nonce = nextNonce();
        const contextText = buildTokenPaddedText(promptTokens, nonce);
        return probeChatCompletion({
          baseUrl: ctx.baseUrl,
          apiKey: ctx.apiKey,
          model: ctx.model,
          timeoutMs: ctx.timeoutMs,
          maxTokens,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content: `[run-nonce:${nonce}] You are an inference engine benchmark responder. Answer clearly and concisely.`,
            },
            {
              role: 'user',
              content: `${contextText}\n\nRequest #${idx + 1}: Explain in two short sentences why batching improves GPU utilization during Decode.`,
            },
          ],
        });
      }),
    );
    const wallClockMs = performance.now() - startedAt;

    const okProbes = probes.filter((p) => p.ok);
    const ttfts = okProbes
      .map((p) => p.ttftMs)
      .filter((v): v is number => v !== null);
    const decodeSpeeds = okProbes
      .map((p) => p.decodeTokensPerSec)
      .filter((v): v is number => v !== null);
    const maxItls = okProbes
      .map((p) => p.maxItlMs)
      .filter((v): v is number => v !== null);

    const totalGeneratedTokens = okProbes.reduce(
      (sum, p) => sum + (p.completionTokens ?? p.chunkCount),
      0,
    );
    const aggregateDecodeTokPerSec =
      wallClockMs > 0 && totalGeneratedTokens > 0
        ? totalGeneratedTokens / (wallClockMs / 1000)
        : null;

    const levelReport: ConcurrencyLevelReport = {
      concurrency,
      wallClockMs,
      probes,
      avgTtftMs: averageOrNull(ttfts),
      maxTtftMs: maxOrNull(ttfts),
      avgDecodeTokPerSec: averageOrNull(decodeSpeeds),
      maxItlMs: maxOrNull(maxItls),
      aggregateDecodeTokPerSec,
    };
    levels.push(levelReport);

    ctx.onProgress?.(
      `[Bench]   -> C=${concurrency}: wall=${fmtMetric(wallClockMs, 'ms')} | avgTTFT=${fmtMetric(levelReport.avgTtftMs, 'ms')} | agg=${fmtMetric(levelReport.aggregateDecodeTokPerSec, ' tok/s')} | maxITL=${fmtMetric(levelReport.maxItlMs, 'ms')}`,
    );
  }

  // Part B: Prefill-Decode interference (short decode stream vs sudden long prefill)
  const shortMaxTokens = ctx.interferenceShortMaxTokens ?? 80;
  const longPromptTokens = ctx.interferenceLongPromptTokens ?? 3072;
  const injectDelayMs = ctx.interferenceDelayMs ?? 150;

  const makeShortMessages = (nonce: string): ChatMessage[] => [
    {
      role: 'system',
      content: `[run-nonce:${nonce}] You are a technical writer. Provide a smooth, continuous explanation without unnecessary preamble.`,
    },
    {
      role: 'user',
      content: `${buildTokenPaddedText(128, nonce)}\n\nExplain how PagedAttention reduces KV Cache fragmentation step by step.`,
    },
  ];

  ctx.onProgress?.(
    `[Bench] Interference 1/2 baseline short stream (max_tokens=${shortMaxTokens})...`,
  );
  const baselineShort = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens: shortMaxTokens,
    temperature: 0,
    messages: makeShortMessages(nextNonce()),
  });

  ctx.onProgress?.(
    `[Bench] Interference 2/2 short stream + injected ~${longPromptTokens}tok prefill after ${injectDelayMs}ms...`,
  );
  const interferedShortPromise = probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens: shortMaxTokens,
    temperature: 0,
    messages: makeShortMessages(nextNonce()),
  });

  const longPrefillPromise = (async (): Promise<ProbeMetrics> => {
    await sleep(injectDelayMs);
    const longNonce = nextNonce();
    return probeChatCompletion({
      baseUrl: ctx.baseUrl,
      apiKey: ctx.apiKey,
      model: ctx.model,
      timeoutMs: ctx.timeoutMs,
      maxTokens: 16,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: `[run-nonce:${longNonce}] Summarize the key topic of the provided corpus in one phrase.`,
        },
        {
          role: 'user',
          content: `${buildTokenPaddedText(longPromptTokens, longNonce)}\n\nProvide a one-phrase summary.`,
        },
      ],
    });
  })();

  const [interferedShort, longPrefill] = await Promise.all([
    interferedShortPromise,
    longPrefillPromise,
  ]);

  const maxItlAmplification =
    baselineShort.ok &&
    interferedShort.ok &&
    longPrefill.ok &&
    baselineShort.maxItlMs !== null &&
    interferedShort.maxItlMs !== null &&
    baselineShort.maxItlMs > 0
      ? interferedShort.maxItlMs / baselineShort.maxItlMs
      : null;

  ctx.onProgress?.(
    `[Bench]   -> Interference: baselineMaxITL=${fmtMetric(baselineShort.maxItlMs, 'ms')} vs interferedMaxITL=${fmtMetric(interferedShort.maxItlMs, 'ms')} (${maxItlAmplification !== null ? `${maxItlAmplification.toFixed(2)}x` : '-'})`,
  );

  return {
    levels,
    interference: {
      baselineShort,
      interferedShort,
      longPrefill,
      injectDelayMs,
      maxItlAmplification,
    },
  };
}
// #endregion bench-concurrency

// #region bench-thinking
export async function runThinkingBudgetSuite(
  ctx: BenchmarkSuiteContext,
): Promise<ThinkingBudgetReport> {
  const conciseMaxTokens = ctx.thinkingConciseMaxTokens ?? 64;
  const deepMaxTokens = ctx.thinkingDeepMaxTokens ?? 384;
  const sharedQuestion =
    'Why does long-output reasoning shift an LLM serving bottleneck from Prefill compute to Decode memory bandwidth and KV Cache capacity?';

  const buildCase = (
    label: 'concise' | 'deep',
    maxTokens: number,
    probe: ProbeMetrics,
  ): ThinkingBudgetCase => {
    const prefillSharePct =
      probe.ok && probe.ttftMs !== null && probe.totalMs > 0
        ? (probe.ttftMs / probe.totalMs) * 100
        : null;
    const decodeSharePct =
      probe.ok && probe.decodeMs !== null && probe.totalMs > 0
        ? (probe.decodeMs / probe.totalMs) * 100
        : null;
    return {
      label,
      maxTokens,
      probe,
      prefillSharePct,
      decodeSharePct,
    };
  };

  ctx.onProgress?.(
    `[Bench] Thinking budget 1/2 concise (max_tokens=${conciseMaxTokens})...`,
  );
  const conciseProbe = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens: conciseMaxTokens,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content: `[run-nonce:${nextNonce()}] Answer directly in exactly 3 concise bullet points.`,
      },
      { role: 'user', content: sharedQuestion },
    ],
  });
  const concise = buildCase('concise', conciseMaxTokens, conciseProbe);
  ctx.onProgress?.(
    `[Bench]   -> concise: total=${fmtMetric(conciseProbe.totalMs, 'ms')} | tokens=${conciseProbe.completionTokens ?? conciseProbe.chunkCount} | DecodeShare=${fmtMetric(concise.decodeSharePct, '%')}`,
  );

  ctx.onProgress?.(
    `[Bench] Thinking budget 2/2 deep (max_tokens=${deepMaxTokens})...`,
  );
  const deepProbe = await probeChatCompletion({
    baseUrl: ctx.baseUrl,
    apiKey: ctx.apiKey,
    model: ctx.model,
    timeoutMs: ctx.timeoutMs,
    maxTokens: deepMaxTokens,
    temperature: 0,
    messages: [
      {
        role: 'system',
        content: `[run-nonce:${nextNonce()}] Provide a thorough step-by-step derivation covering: (1) Roofline arithmetic intensity, (2) KV Cache memory footprint and HBM bandwidth pressure, and (3) continuous batching and PD disaggregation trade-offs.`,
      },
      { role: 'user', content: sharedQuestion },
    ],
  });
  const deep = buildCase('deep', deepMaxTokens, deepProbe);
  ctx.onProgress?.(
    `[Bench]   -> deep: total=${fmtMetric(deepProbe.totalMs, 'ms')} | tokens=${deepProbe.completionTokens ?? deepProbe.chunkCount} | DecodeShare=${fmtMetric(deep.decodeSharePct, '%')}`,
  );

  const totalTimeRatio =
    conciseProbe.ok && deepProbe.ok && conciseProbe.totalMs > 0
      ? deepProbe.totalMs / conciseProbe.totalMs
      : null;

  return {
    concise,
    deep,
    totalTimeRatio,
  };
}
// #endregion bench-thinking

function normalizeSuites(suites?: BenchmarkSuiteName[]): BenchmarkSuiteName[] {
  if (!suites || suites.length === 0) {
    return [...CANONICAL_BENCHMARK_SUITES];
  }
  const selected = new Set(suites);
  return CANONICAL_BENCHMARK_SUITES.filter((name) => selected.has(name));
}

export async function runBenchmarkSuites(
  options: BenchmarkRunnerOptions,
): Promise<BenchmarkRunReport> {
  const suites = normalizeSuites(options.suites);
  const model = await resolveEngineModel(
    options.baseUrl,
    options.apiKey,
    options.model,
    options.timeoutMs,
  );

  options.onProgress?.(
    `[Engine] Target=${options.baseUrl} | Model=${model} | Suites=${suites.join(',')}`,
  );

  if (options.warmup !== false) {
    options.onProgress?.('[Engine] Sending 8-token warmup probe...');
    await probeChatCompletion({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      model,
      timeoutMs: options.timeoutMs,
      maxTokens: 8,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: `[run-nonce:${nextNonce()}] Reply with "ready".`,
        },
      ],
    });
  }

  const ctx: BenchmarkSuiteContext = {
    ...options,
    model,
  };

  const report: BenchmarkRunReport = {
    timestamp: new Date().toISOString(),
    baseUrl: options.baseUrl,
    model,
    suites,
  };

  for (const suite of suites) {
    switch (suite) {
      case 'prefill':
        report.prefill = await runPrefillScalingSuite(ctx);
        break;
      case 'prefix':
        report.prefix = await runPrefixCacheSuite(ctx);
        break;
      case 'concurrency':
        report.concurrency = await runConcurrencySuite(ctx);
        break;
      case 'thinking':
        report.thinking = await runThinkingBudgetSuite(ctx);
        break;
    }
  }

  return report;
}
