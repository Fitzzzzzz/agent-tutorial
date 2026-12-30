import type {
  BatchSlotTimelineRow,
  BenchmarkRunReport,
  KvAllocationSummary,
  KvRequestSpec,
  ProbeMetrics,
  SimulationRunReport,
} from './types.js';

function fmtNum(value: number | null, digits = 1, suffix = ''): string {
  if (value === null || !Number.isFinite(value)) {
    return '-';
  }
  return `${value.toFixed(digits)}${suffix}`;
}

function fmtInt(value: number | null, suffix = ''): string {
  if (value === null || !Number.isFinite(value)) {
    return '-';
  }
  return `${Math.round(value)}${suffix}`;
}

function fmtPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) {
    return '-';
  }
  return `${value.toFixed(digits)}%`;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += isWide ? 2 : 1;
  }
  return width;
}

function padRight(text: string, width: number): string {
  const pad = width - displayWidth(text);
  return pad <= 0 ? text : text + ' '.repeat(pad);
}

function padLeft(text: string, width: number): string {
  const pad = width - displayWidth(text);
  return pad <= 0 ? text : ' '.repeat(pad) + text;
}

function buildOwnerIndexMap(workload: KvRequestSpec[]): Map<string, string> {
  const map = new Map<string, string>();
  workload.forEach((req, idx) => {
    const token = idx < 9 ? String(idx + 1) : String.fromCharCode(65 + (idx - 9) % 26);
    map.set(req.id, token);
  });
  return map;
}

function renderKvBlockMapLines(
  summary: KvAllocationSummary,
  ownerIndex: Map<string, string>,
  colsPerRow = 16,
): string[] {
  const lines: string[] = [];
  const total = summary.blockMap.length;
  for (let start = 0; start < total; start += colsPerRow) {
    const end = Math.min(total, start + colsPerRow);
    const cells: string[] = [];
    for (let i = start; i < end; i += 1) {
      const cell = summary.blockMap[i];
      if (cell.kind === 'shared') {
        cells.push('[S]');
      } else if (cell.kind === 'reserved_waste') {
        cells.push('[X]');
      } else if (cell.kind === 'private') {
        const tag = ownerIndex.get(cell.owner) ?? 'P';
        cells.push(`[${tag}]`);
      } else {
        cells.push('[.]');
      }
    }
    const rangeLabel = `B${String(start).padStart(2, '0')}-${String(end - 1).padStart(2, '0')}`;
    lines.push(`  ${rangeLabel} | ${cells.join('')}`);
  }
  return lines;
}

function renderTimelineRows(
  rows: BatchSlotTimelineRow[],
  maxCols = 72,
): { lines: string[]; sampled: boolean; totalSteps: number } {
  const totalSteps = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const sampled = totalSteps > maxCols;
  const lines: string[] = [];

  for (const row of rows) {
    let rendered = '';
    if (!sampled) {
      rendered = row.cells.join('');
    } else {
      for (let col = 0; col < maxCols; col += 1) {
        const start = Math.floor((col * totalSteps) / maxCols);
        const end = Math.max(start + 1, Math.floor(((col + 1) * totalSteps) / maxCols));
        let symbol: 'P' | 'D' | '.' = '.';
        for (let idx = start; idx < end && idx < row.cells.length; idx += 1) {
          const c = row.cells[idx];
          if (c === 'P') {
            symbol = 'P';
            break;
          }
          if (c === 'D') {
            symbol = 'D';
          }
        }
        rendered += symbol;
      }
    }
    lines.push(`  Slot ${row.slotIndex} | ${rendered}`);
  }

  return { lines, sampled, totalSteps };
}

function renderBar(value: number | null, maxVal: number, width = 28): string {
  if (value === null || !Number.isFinite(value) || maxVal <= 0) {
    return '.'.repeat(width);
  }
  const filled = Math.max(1, Math.min(width, Math.round((value / maxVal) * width)));
  return '#'.repeat(filled) + '.'.repeat(width - filled);
}

function formatProbeStatus(probe: ProbeMetrics): string {
  return probe.ok ? 'OK' : `ERR(${probe.status})`;
}

export function renderSimulationConsole(report: SimulationRunReport): string {
  const lines: string[] = [];
  const { kv, batching, pd } = report;
  const ownerIndex = buildOwnerIndexMap(kv.workload);

  lines.push('Gateway 05 推理引擎与 Serving 物理实验室（Offline Simulation）');
  lines.push(
    `[Sim] Timestamp: ${report.timestamp} | 3 Core Mechanics: KV Paging+CoW / Continuous Batching / PD Disaggregation`,
  );
  lines.push('');

  // Section 1: KV Cache
  lines.push(
    `[KV] 1. PagedAttention + CoW vs Contiguous KV Allocation (totalBlocks=${kv.totalBlocks}, blockSize=${kv.blockSize} tok/block, capacity=${kv.totalBlocks * kv.blockSize} tok)`,
  );
  lines.push(
    '  图例: [S]=共享前缀块  [1..4]=请求私有块  [X]=预留浪费块  [.]=空闲块',
  );
  lines.push('  --- Contiguous Pre-Allocation (按 maxModelLen 连续预占) ---');
  lines.push(...renderKvBlockMapLines(kv.contiguous, ownerIndex));
  lines.push('  --- PagedAttention + Copy-on-Write (按需分页 + 前缀共享) ---');
  lines.push(...renderKvBlockMapLines(kv.pagedCow, ownerIndex));
  lines.push('');
  lines.push(
    `  ${padRight('策略', 20)} | ${padLeft('准入/总数', 9)} | ${padLeft('OOM拒接', 7)} | ${padLeft('物理块(逻辑)', 13)} | ${padLeft('共享省块', 8)} | ${padLeft('浪费率', 7)} | ${padLeft('利用率', 7)}`,
  );
  lines.push('  ' + '-'.repeat(86));
  lines.push(
    `  ${padRight('Contiguous', 20)} | ${padLeft(`${kv.contiguous.admittedRequests}/${kv.contiguous.totalRequests}`, 9)} | ${padLeft(String(kv.contiguous.oomRejected), 7)} | ${padLeft(`${kv.contiguous.physicalBlocksUsed}(${kv.contiguous.logicalBlocksUsed})`, 13)} | ${padLeft(String(kv.contiguous.sharedBlocksSaved), 8)} | ${padLeft(fmtPct(kv.contiguous.wasteRatioPct), 7)} | ${padLeft(fmtPct(kv.contiguous.memoryUtilizationPct), 7)}`,
  );
  lines.push(
    `  ${padRight('PagedAttention+CoW', 20)} | ${padLeft(`${kv.pagedCow.admittedRequests}/${kv.pagedCow.totalRequests}`, 9)} | ${padLeft(String(kv.pagedCow.oomRejected), 7)} | ${padLeft(`${kv.pagedCow.physicalBlocksUsed}(${kv.pagedCow.logicalBlocksUsed})`, 13)} | ${padLeft(String(kv.pagedCow.sharedBlocksSaved), 8)} | ${padLeft(fmtPct(kv.pagedCow.wasteRatioPct), 7)} | ${padLeft(fmtPct(kv.pagedCow.memoryUtilizationPct), 7)}`,
  );
  lines.push(
    `[KV] 结论: 物理显存块节省 ${fmtPct(kv.physicalBlockReductionPct)} | 共享节省 ${kv.pagedCow.sharedBlocksSaved} 块 | CoW 分裂 ${kv.pagedCow.cowCopies} 次 | OOM 从 ${kv.contiguous.oomRejected} 降至 ${kv.pagedCow.oomRejected}`,
  );
  lines.push('');

  // Section 2: Static vs Continuous Batching
  lines.push(
    `[Scheduler] 2. Static Batching vs Continuous Batching (maxBatchSize=${batching.config.maxBatchSize}, requests=${batching.workload.length})`,
  );
  lines.push('  图例: P=Prefill  D=Decode  .=Idle/Bubble');

  const staticTl = renderTimelineRows(batching.staticBatch.timeline);
  const contTl = renderTimelineRows(batching.continuousBatch.timeline);
  lines.push(
    `  --- Static Batching (steps=${staticTl.totalSteps}${staticTl.sampled ? ', sampled to 72 cols' : ''}) ---`,
  );
  lines.push(...staticTl.lines);
  lines.push(
    `  --- Continuous Batching (steps=${contTl.totalSteps}${contTl.sampled ? ', sampled to 72 cols' : ''}) ---`,
  );
  lines.push(...contTl.lines);
  lines.push('');
  lines.push(
    `  ${padRight('批处理策略', 18)} | ${padLeft('Makespan', 10)} | ${padLeft('吞吐(tok/s)', 12)} | ${padLeft('平均排队', 10)} | ${padLeft('平均TTFT', 10)} | ${padLeft('有效槽位率', 10)}`,
  );
  lines.push('  ' + '-'.repeat(84));
  lines.push(
    `  ${padRight('Static Batch', 18)} | ${padLeft(fmtNum(batching.staticBatch.makespanMs, 1, 'ms'), 10)} | ${padLeft(fmtNum(batching.staticBatch.totalThroughputTokPerSec, 1), 12)} | ${padLeft(fmtNum(batching.staticBatch.avgQueueWaitMs, 1, 'ms'), 10)} | ${padLeft(fmtNum(batching.staticBatch.avgTtftMs, 1, 'ms'), 10)} | ${padLeft(fmtPct(batching.staticBatch.activeSlotRatio * 100), 10)}`,
  );
  lines.push(
    `  ${padRight('Continuous Batch', 18)} | ${padLeft(fmtNum(batching.continuousBatch.makespanMs, 1, 'ms'), 10)} | ${padLeft(fmtNum(batching.continuousBatch.totalThroughputTokPerSec, 1), 12)} | ${padLeft(fmtNum(batching.continuousBatch.avgQueueWaitMs, 1, 'ms'), 10)} | ${padLeft(fmtNum(batching.continuousBatch.avgTtftMs, 1, 'ms'), 10)} | ${padLeft(fmtPct(batching.continuousBatch.activeSlotRatio * 100), 10)}`,
  );
  lines.push(
    `[Scheduler] 结论: Continuous Batching 吞吐提升 +${fmtPct(batching.throughputGainPct)} | Makespan 缩短 ${fmtPct(batching.makespanReductionPct)} | 空泡槽位步数 ${batching.staticBatch.bubbleSlotSteps} -> ${batching.continuousBatch.bubbleSlotSteps}`,
  );
  lines.push('');

  // Section 3: Colocated vs PD Disaggregation
  lines.push(
    `[Scheduler] 3. Colocated vs PD Disaggregation (Prefill-Decode 干扰与长尾 ITL 隔离)`,
  );
  const maxBarRef = Math.max(
    pd.colocated.decodeMaxItlMs ?? 0,
    pd.disaggregated.decodeMaxItlMs ?? 0,
    1,
  );
  const metricPairs: Array<{
    name: string;
    col: number | null;
    dis: number | null;
  }> = [
    {
      name: 'ITL P50',
      col: pd.colocated.decodeItlP50Ms,
      dis: pd.disaggregated.decodeItlP50Ms,
    },
    {
      name: 'ITL P99',
      col: pd.colocated.decodeItlP99Ms,
      dis: pd.disaggregated.decodeItlP99Ms,
    },
    {
      name: 'Max ITL',
      col: pd.colocated.decodeMaxItlMs,
      dis: pd.disaggregated.decodeMaxItlMs,
    },
  ];

  for (const row of metricPairs) {
    lines.push(
      `  ${padRight(`${row.name} (Colocated)`, 24)} | ${renderBar(row.col, maxBarRef)} | ${padLeft(fmtNum(row.col, 1, 'ms'), 9)}`,
    );
    lines.push(
      `  ${padRight(`${row.name} (Disagg)`, 24)} | ${renderBar(row.dis, maxBarRef)} | ${padLeft(fmtNum(row.dis, 1, 'ms'), 9)}`,
    );
  }
  lines.push('');
  lines.push(
    `  Colocated     : makespan=${fmtNum(pd.colocated.makespanMs, 1, 'ms')} | avgTTFT=${fmtNum(pd.colocated.avgTtftMs, 1, 'ms')} | kvTransfer=${fmtNum(pd.colocated.kvTransferOverheadMs, 1, 'ms')}`,
  );
  lines.push(
    `  Disaggregated : makespan=${fmtNum(pd.disaggregated.makespanMs, 1, 'ms')} | avgTTFT=${fmtNum(pd.disaggregated.avgTtftMs, 1, 'ms')} | kvTransfer=${fmtNum(pd.disaggregated.kvTransferOverheadMs, 1, 'ms')}`,
  );
  lines.push(
    `[Sim] 结论: PD 分离将 Decode Max ITL 尖峰降低 ${fmtPct(pd.maxItlReductionPct)}（代价：额外 KV 跨节点传输开销 ${fmtNum(pd.disaggregated.kvTransferOverheadMs, 1, 'ms')}）`,
  );

  return lines.join('\n');
}

export function renderBenchmarkConsole(report: BenchmarkRunReport): string {
  const lines: string[] = [];

  lines.push('Gateway 05 推理引擎实测压测报告（Live Benchmark）');
  lines.push(
    `[Engine] BaseURL=${report.baseUrl} | Model=${report.model} | Suites=${report.suites.join(',')} | Timestamp=${report.timestamp}`,
  );
  lines.push('');

  if (report.prefill) {
    lines.push('[Bench] Suite 1: Prefill Scaling（输入长度扩展 -> TTFT vs Decode 速率）');
    lines.push(
      `  ${padRight('Target', 10)} | ${padLeft('Status', 7)} | ${padLeft('PromptTok', 9)} | ${padLeft('Cached', 7)} | ${padLeft('TTFT', 9)} | ${padLeft('Prefill', 12)} | ${padLeft('Decode', 12)} | ${padLeft('TPOT', 8)}`,
    );
    lines.push('  ' + '-'.repeat(92));
    for (const pt of report.prefill.points) {
      const p = pt.probe;
      lines.push(
        `  ${padRight(pt.label, 10)} | ${padLeft(formatProbeStatus(p), 7)} | ${padLeft(fmtInt(p.promptTokens), 9)} | ${padLeft(fmtInt(p.cachedTokens), 7)} | ${padLeft(fmtNum(p.ttftMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(p.prefillTokensPerSec, 1, ' t/s'), 12)} | ${padLeft(fmtNum(p.decodeTokensPerSec, 1, ' t/s'), 12)} | ${padLeft(fmtNum(p.tpotMs, 1, 'ms'), 8)}`,
      );
    }
    lines.push(
      `[Bench] 结论: TTFT 增长倍率=${fmtNum(report.prefill.ttftGrowthRatio, 2, 'x')} | Decode 速率比=${fmtNum(report.prefill.decodeSpeedRatio, 2, 'x')}`,
    );
    lines.push('');
  }

  if (report.prefix) {
    const px = report.prefix;
    lines.push('[Bench] Suite 2: Prefix Cache（Cold Miss vs Warm Hit vs Prefix Bust）');
    lines.push(
      `  ${padRight('Case', 13)} | ${padLeft('Status', 7)} | ${padLeft('PromptTok', 9)} | ${padLeft('CachedTok', 9)} | ${padLeft('HitRatio', 8)} | ${padLeft('TTFT', 9)} | ${padLeft('Decode', 12)}`,
    );
    lines.push('  ' + '-'.repeat(84));
    for (const c of [px.coldMiss, px.warmHit, px.prefixBust]) {
      const p = c.probe;
      const ratioPct = p.cacheHitRatio !== null ? p.cacheHitRatio * 100 : null;
      lines.push(
        `  ${padRight(c.label, 13)} | ${padLeft(formatProbeStatus(p), 7)} | ${padLeft(fmtInt(p.promptTokens), 9)} | ${padLeft(fmtInt(p.cachedTokens), 9)} | ${padLeft(fmtPct(ratioPct), 8)} | ${padLeft(fmtNum(p.ttftMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(p.decodeTokensPerSec, 1, ' t/s'), 12)}`,
      );
    }
    lines.push(
      `  LCP (warm_hit vs cold_miss)   : ratio=${fmtPct(px.hitVsColdAlignment.lcpRatio * 100)} | lcpChars=${px.hitVsColdAlignment.lcpChars} | firstDiff@${px.hitVsColdAlignment.firstDiffOffset}`,
    );
    if (px.hitVsColdAlignment.firstDiffOffset !== -1) {
      lines.push(
        `    diffA: "${px.hitVsColdAlignment.diffContextA}"`,
      );
      lines.push(
        `    diffB: "${px.hitVsColdAlignment.diffContextB}"`,
      );
    }
    lines.push(
      `  LCP (prefix_bust vs cold_miss): ratio=${fmtPct(px.bustVsColdAlignment.lcpRatio * 100)} | lcpChars=${px.bustVsColdAlignment.lcpChars} | firstDiff@${px.bustVsColdAlignment.firstDiffOffset}`,
    );
    if (px.bustVsColdAlignment.firstDiffOffset !== -1) {
      lines.push(
        `    diffA: "${px.bustVsColdAlignment.diffContextA}"`,
      );
      lines.push(
        `    diffB: "${px.bustVsColdAlignment.diffContextB}"`,
      );
    }
    lines.push(
      `[Bench] 结论: Warm Hit 相对 Cold Miss 加速=${fmtNum(px.ttftSpeedupHitVsMiss, 2, 'x')} | Prefix Bust 相对 Warm Hit 劣化=${fmtNum(px.ttftPenaltyBustVsHit, 2, 'x')}`,
    );
    lines.push('');
  }

  if (report.concurrency) {
    const cc = report.concurrency;
    lines.push('[Bench] Suite 3: Concurrency Scaling & Prefill-Decode Interference');
    lines.push(
      `  ${padRight('Level', 8)} | ${padLeft('OK', 5)} | ${padLeft('WallMs', 9)} | ${padLeft('AvgTTFT', 9)} | ${padLeft('MaxTTFT', 9)} | ${padLeft('AvgDec(t/s)', 11)} | ${padLeft('AggDec(t/s)', 11)} | ${padLeft('MaxITL', 9)}`,
    );
    lines.push('  ' + '-'.repeat(88));
    for (const lvl of cc.levels) {
      const okCount = lvl.probes.filter((p) => p.ok).length;
      lines.push(
        `  ${padRight(`C=${lvl.concurrency}`, 8)} | ${padLeft(`${okCount}/${lvl.concurrency}`, 5)} | ${padLeft(fmtNum(lvl.wallClockMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(lvl.avgTtftMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(lvl.maxTtftMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(lvl.avgDecodeTokPerSec, 1), 11)} | ${padLeft(fmtNum(lvl.aggregateDecodeTokPerSec, 1), 11)} | ${padLeft(fmtNum(lvl.maxItlMs, 1, 'ms'), 9)}`,
      );
    }
    lines.push('');
    lines.push(
      `  Interference (injectDelay=${cc.interference.injectDelayMs}ms):`,
    );
    lines.push(
      `    baselineShort   : status=${formatProbeStatus(cc.interference.baselineShort)} | TTFT=${fmtNum(cc.interference.baselineShort.ttftMs, 1, 'ms')} | ITL P50=${fmtNum(cc.interference.baselineShort.itlP50Ms, 1, 'ms')} | MaxITL=${fmtNum(cc.interference.baselineShort.maxItlMs, 1, 'ms')}`,
    );
    lines.push(
      `    interferedShort : status=${formatProbeStatus(cc.interference.interferedShort)} | TTFT=${fmtNum(cc.interference.interferedShort.ttftMs, 1, 'ms')} | ITL P50=${fmtNum(cc.interference.interferedShort.itlP50Ms, 1, 'ms')} | MaxITL=${fmtNum(cc.interference.interferedShort.maxItlMs, 1, 'ms')}`,
    );
    lines.push(
      `    longPrefill     : status=${formatProbeStatus(cc.interference.longPrefill)} | prompt=${fmtInt(cc.interference.longPrefill.promptTokens)} | TTFT=${fmtNum(cc.interference.longPrefill.ttftMs, 1, 'ms')}`,
    );
    lines.push(
      `[Bench] 结论: 长 Prefill 注入导致短流 Max ITL 放大倍率=${fmtNum(cc.interference.maxItlAmplification, 2, 'x')}`,
    );
    lines.push('');
  }

  if (report.thinking) {
    const th = report.thinking;
    lines.push('[Bench] Suite 4: Thinking / Output Budget（短输出 vs 长推理延迟结构）');
    lines.push(
      `  ${padRight('Mode', 10)} | ${padLeft('Status', 8)} | ${padLeft('MaxTok', 6)} | ${padLeft('OutTok', 6)} | ${padLeft('Reason/Content', 14)} | ${padLeft('TTFT', 9)} | ${padLeft('DecodeMs', 9)} | ${padLeft('TotalMs', 9)} | ${padLeft('Prefill%', 8)} | ${padLeft('Decode%', 8)}`,
    );
    lines.push('  ' + '-'.repeat(114));
    for (const c of [th.concise, th.deep]) {
      const p = c.probe;
      const outTok = p.ok ? (p.completionTokens ?? p.chunkCount) : null;
      const charRatio = p.ok ? `${p.reasoningChars}/${p.contentChars}` : '-';
      lines.push(
        `  ${padRight(c.label, 10)} | ${padLeft(formatProbeStatus(p), 8)} | ${padLeft(String(c.maxTokens), 6)} | ${padLeft(fmtInt(outTok), 6)} | ${padLeft(charRatio, 14)} | ${padLeft(fmtNum(p.ttftMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(p.decodeMs, 1, 'ms'), 9)} | ${padLeft(fmtNum(p.totalMs, 1, 'ms'), 9)} | ${padLeft(fmtPct(c.prefillSharePct), 8)} | ${padLeft(fmtPct(c.decodeSharePct), 8)}`,
      );
    }
    lines.push(
      `[Bench] 结论: Deep 相对 Concise 总耗时倍率=${fmtNum(th.totalTimeRatio, 2, 'x')}（长输出阶段几乎全部由 Decode 显存带宽主导）`,
    );
  }

  return lines.join('\n').trimEnd();
}

export function renderMarkdownReport(input: {
  sim?: SimulationRunReport;
  bench?: BenchmarkRunReport;
}): string {
  const sections: string[] = [];
  sections.push('# Gateway 05: Inference Engine & Serving Physics Lab Report');
  sections.push('');

  if (input.sim) {
    const { kv, batching, pd } = input.sim;
    const ownerIndex = buildOwnerIndexMap(kv.workload);

    sections.push('## Offline Simulation');
    sections.push(`- Timestamp: \`${input.sim.timestamp}\``);
    sections.push('');

    sections.push('### 1. PagedAttention + CoW vs Contiguous KV Cache');
    sections.push('');
    sections.push(
      '| Strategy | Admitted | OOM Rejected | Physical Blocks | Logical Blocks | Shared Saved | CoW Copies | Waste % | Utilization % |',
    );
    sections.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    sections.push(
      `| Contiguous | ${kv.contiguous.admittedRequests}/${kv.contiguous.totalRequests} | ${kv.contiguous.oomRejected} | ${kv.contiguous.physicalBlocksUsed} | ${kv.contiguous.logicalBlocksUsed} | ${kv.contiguous.sharedBlocksSaved} | ${kv.contiguous.cowCopies} | ${fmtPct(kv.contiguous.wasteRatioPct)} | ${fmtPct(kv.contiguous.memoryUtilizationPct)} |`,
    );
    sections.push(
      `| PagedAttention + CoW | ${kv.pagedCow.admittedRequests}/${kv.pagedCow.totalRequests} | ${kv.pagedCow.oomRejected} | ${kv.pagedCow.physicalBlocksUsed} | ${kv.pagedCow.logicalBlocksUsed} | ${kv.pagedCow.sharedBlocksSaved} | ${kv.pagedCow.cowCopies} | ${fmtPct(kv.pagedCow.wasteRatioPct)} | ${fmtPct(kv.pagedCow.memoryUtilizationPct)} |`,
    );
    sections.push('');
    sections.push(
      `- Physical Block Reduction: **${fmtPct(kv.physicalBlockReductionPct)}**`,
    );
    sections.push('');
    sections.push('```text');
    sections.push('Contiguous Block Map ([1..4]=private, [X]=reserved_waste, [.]=free):');
    sections.push(...renderKvBlockMapLines(kv.contiguous, ownerIndex));
    sections.push('');
    sections.push('PagedAttention + CoW Block Map ([S]=shared, [1..4]=private, [.]=free):');
    sections.push(...renderKvBlockMapLines(kv.pagedCow, ownerIndex));
    sections.push('```');
    sections.push('');

    sections.push('### 2. Static vs Continuous Batching');
    sections.push('');
    sections.push(
      '| Strategy | Makespan (ms) | Throughput (tok/s) | Avg Queue Wait (ms) | Avg TTFT (ms) | Active Slot Ratio | Bubble Steps |',
    );
    sections.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    sections.push(
      `| Static Batching | ${fmtNum(batching.staticBatch.makespanMs)} | ${fmtNum(batching.staticBatch.totalThroughputTokPerSec)} | ${fmtNum(batching.staticBatch.avgQueueWaitMs)} | ${fmtNum(batching.staticBatch.avgTtftMs)} | ${fmtPct(batching.staticBatch.activeSlotRatio * 100)} | ${batching.staticBatch.bubbleSlotSteps} |`,
    );
    sections.push(
      `| Continuous Batching | ${fmtNum(batching.continuousBatch.makespanMs)} | ${fmtNum(batching.continuousBatch.totalThroughputTokPerSec)} | ${fmtNum(batching.continuousBatch.avgQueueWaitMs)} | ${fmtNum(batching.continuousBatch.avgTtftMs)} | ${fmtPct(batching.continuousBatch.activeSlotRatio * 100)} | ${batching.continuousBatch.bubbleSlotSteps} |`,
    );
    sections.push('');
    sections.push(
      `- Throughput Gain: **+${fmtPct(batching.throughputGainPct)}** | Makespan Reduction: **${fmtPct(batching.makespanReductionPct)}**`,
    );
    sections.push('');
    const staticTl = renderTimelineRows(batching.staticBatch.timeline);
    const contTl = renderTimelineRows(batching.continuousBatch.timeline);
    sections.push('```text');
    sections.push('Static Batching Timeline (P=Prefill D=Decode .=Idle):');
    sections.push(...staticTl.lines);
    sections.push('');
    sections.push('Continuous Batching Timeline (P=Prefill D=Decode .=Idle):');
    sections.push(...contTl.lines);
    sections.push('```');
    sections.push('');

    sections.push('### 3. Colocated vs PD Disaggregation');
    sections.push('');
    sections.push(
      '| Strategy | Makespan (ms) | Decode ITL P50 (ms) | Decode ITL P99 (ms) | Decode Max ITL (ms) | Avg TTFT (ms) | KV Transfer Overhead (ms) |',
    );
    sections.push('| :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
    sections.push(
      `| Colocated | ${fmtNum(pd.colocated.makespanMs)} | ${fmtNum(pd.colocated.decodeItlP50Ms)} | ${fmtNum(pd.colocated.decodeItlP99Ms)} | ${fmtNum(pd.colocated.decodeMaxItlMs)} | ${fmtNum(pd.colocated.avgTtftMs)} | ${fmtNum(pd.colocated.kvTransferOverheadMs)} |`,
    );
    sections.push(
      `| Disaggregated | ${fmtNum(pd.disaggregated.makespanMs)} | ${fmtNum(pd.disaggregated.decodeItlP50Ms)} | ${fmtNum(pd.disaggregated.decodeItlP99Ms)} | ${fmtNum(pd.disaggregated.decodeMaxItlMs)} | ${fmtNum(pd.disaggregated.avgTtftMs)} | ${fmtNum(pd.disaggregated.kvTransferOverheadMs)} |`,
    );
    sections.push('');
    sections.push(
      `- Max ITL Reduction: **${fmtPct(pd.maxItlReductionPct)}**`,
    );
    sections.push('');
  }

  if (input.bench) {
    const b = input.bench;
    sections.push('## Live Benchmark');
    sections.push(`- Timestamp: \`${b.timestamp}\``);
    sections.push(`- Base URL: \`${b.baseUrl}\``);
    sections.push(`- Model: \`${b.model}\``);
    sections.push(`- Suites: \`${b.suites.join(', ')}\``);
    sections.push('');

    if (b.prefill) {
      sections.push('### Suite 1: Prefill Scaling');
      sections.push('');
      sections.push(
        '| Target | Status | Prompt Tokens | Cached Tokens | TTFT (ms) | Prefill (tok/s) | Decode (tok/s) | TPOT (ms) |',
      );
      sections.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const pt of b.prefill.points) {
        const p = pt.probe;
        sections.push(
          `| ${pt.label} | ${formatProbeStatus(p)} | ${fmtInt(p.promptTokens)} | ${fmtInt(p.cachedTokens)} | ${fmtNum(p.ttftMs)} | ${fmtNum(p.prefillTokensPerSec)} | ${fmtNum(p.decodeTokensPerSec)} | ${fmtNum(p.tpotMs)} |`,
        );
      }
      sections.push('');
      sections.push(
        `- TTFT Growth Ratio: **${fmtNum(b.prefill.ttftGrowthRatio, 2, 'x')}** | Decode Speed Ratio: **${fmtNum(b.prefill.decodeSpeedRatio, 2, 'x')}**`,
      );
      sections.push('');
    }

    if (b.prefix) {
      const px = b.prefix;
      sections.push('### Suite 2: Prefix Cache Alignment');
      sections.push('');
      sections.push(
        '| Case | Status | Prompt Tokens | Cached Tokens | Hit Ratio | TTFT (ms) | Decode (tok/s) |',
      );
      sections.push('| :--- | :--- | ---: | ---: | ---: | ---: | ---: |');
      for (const c of [px.coldMiss, px.warmHit, px.prefixBust]) {
        const p = c.probe;
        sections.push(
          `| ${c.label} | ${formatProbeStatus(p)} | ${fmtInt(p.promptTokens)} | ${fmtInt(p.cachedTokens)} | ${fmtPct(p.cacheHitRatio !== null ? p.cacheHitRatio * 100 : null)} | ${fmtNum(p.ttftMs)} | ${fmtNum(p.decodeTokensPerSec)} |`,
        );
      }
      sections.push('');
      sections.push(
        `- Warm Hit vs Cold Miss LCP Ratio: **${fmtPct(px.hitVsColdAlignment.lcpRatio * 100)}** (first diff @ ${px.hitVsColdAlignment.firstDiffOffset})`,
      );
      sections.push(
        `- Prefix Bust vs Cold Miss LCP Ratio: **${fmtPct(px.bustVsColdAlignment.lcpRatio * 100)}** (first diff @ ${px.bustVsColdAlignment.firstDiffOffset})`,
      );
      sections.push(
        `- TTFT Speedup (Hit vs Miss): **${fmtNum(px.ttftSpeedupHitVsMiss, 2, 'x')}** | TTFT Penalty (Bust vs Hit): **${fmtNum(px.ttftPenaltyBustVsHit, 2, 'x')}**`,
      );
      sections.push('');
    }

    if (b.concurrency) {
      const cc = b.concurrency;
      sections.push('### Suite 3: Concurrency & Prefill-Decode Interference');
      sections.push('');
      sections.push(
        '| Concurrency | OK | Wall Clock (ms) | Avg TTFT (ms) | Max TTFT (ms) | Avg Decode (tok/s) | Aggregate Decode (tok/s) | Max ITL (ms) |',
      );
      sections.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
      for (const lvl of cc.levels) {
        const okCount = lvl.probes.filter((p) => p.ok).length;
        sections.push(
          `| ${lvl.concurrency} | ${okCount}/${lvl.concurrency} | ${fmtNum(lvl.wallClockMs)} | ${fmtNum(lvl.avgTtftMs)} | ${fmtNum(lvl.maxTtftMs)} | ${fmtNum(lvl.avgDecodeTokPerSec)} | ${fmtNum(lvl.aggregateDecodeTokPerSec)} | ${fmtNum(lvl.maxItlMs)} |`,
        );
      }
      sections.push('');
      sections.push(
        `- Interference Max ITL: baseline **${fmtNum(cc.interference.baselineShort.maxItlMs, 1, 'ms')}** -> interfered **${fmtNum(cc.interference.interferedShort.maxItlMs, 1, 'ms')}** (amplification **${fmtNum(cc.interference.maxItlAmplification, 2, 'x')}**) with injectDelay=${cc.interference.injectDelayMs}ms`,
      );
      sections.push('');
    }

    if (b.thinking) {
      const th = b.thinking;
      sections.push('### Suite 4: Thinking / Output Budget');
      sections.push('');
      sections.push(
        '| Mode | Status | Max Tokens | Output Tokens | Reason/Content Chars | TTFT (ms) | Decode (ms) | Total (ms) | Prefill Share | Decode Share |',
      );
      sections.push(
        '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      );
      for (const c of [th.concise, th.deep]) {
        const p = c.probe;
        const outTok = p.ok ? (p.completionTokens ?? p.chunkCount) : null;
        const charRatio = p.ok ? `${p.reasoningChars}/${p.contentChars}` : '-';
        sections.push(
          `| ${c.label} | ${formatProbeStatus(p)} | ${c.maxTokens} | ${fmtInt(outTok)} | ${charRatio} | ${fmtNum(p.ttftMs)} | ${fmtNum(p.decodeMs)} | ${fmtNum(p.totalMs)} | ${fmtPct(c.prefillSharePct)} | ${fmtPct(c.decodeSharePct)} |`,
        );
      }
      sections.push('');
      sections.push(
        `- Total Time Ratio (Deep / Concise): **${fmtNum(th.totalTimeRatio, 2, 'x')}**`,
      );
      sections.push('');
    }
  }

  return sections.join('\n').trimEnd() + '\n';
}
