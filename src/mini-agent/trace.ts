import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentEvent, TokenUsage, TurnEndStatus } from './events.js';

export interface TraceRecord {
  ts: string;
  type: string;
  [key: string]: unknown;
}

export interface TraceSummary {
  traceId: string;
  filePath?: string;
  startedAt: string;
  userInput: string;
  status: TurnEndStatus | 'running';
  steps: number;
  toolCalls: number;
  durationMs: number;
  totalUsage: TokenUsage;
}

const TRACE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function createTraceId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const rand = Math.random().toString(36).slice(2, 6);
  return `tr-${stamp}-${rand}`;
}

// #region trace-recorder
/**
 * 结构化可观测 Trace 记录器：
 * 订阅同一条 AgentEvent 流，将高频 text_delta 聚合为紧凑 assistant_text，
 * 按行追加落盘至 .traces/<traceId>.jsonl，便于事后回放、定位慢步骤与核算 Token。
 */
export class TraceRecorder {
  public readonly filePath?: string;
  private readonly records: TraceRecord[] = [];
  private pendingText = '';
  private dirReady = false;

  constructor(
    public readonly traceId: string,
    private readonly traceDir?: string,
  ) {
    if (traceDir) {
      this.filePath = path.join(traceDir, `${traceId}.jsonl`);
    }
  }

  private async append(record: TraceRecord): Promise<void> {
    this.records.push(record);
    if (!this.filePath || !this.traceDir) return;
    if (!this.dirReady) {
      await fs.mkdir(this.traceDir, { recursive: true });
      this.dirReady = true;
    }
    await fs.appendFile(this.filePath, `${JSON.stringify(record)}\n`, 'utf-8');
  }

  private async flushPendingText(): Promise<void> {
    if (!this.pendingText) return;
    const text = this.pendingText;
    this.pendingText = '';
    await this.append({ ts: new Date().toISOString(), type: 'assistant_text', text });
  }

  async record(ev: AgentEvent): Promise<void> {
    if (ev.type === 'text_delta') {
      this.pendingText += ev.delta;
      return;
    }

    await this.flushPendingText();
    await this.append({ ts: new Date().toISOString(), ...ev });
  }

  getRecords(): TraceRecord[] {
    return [...this.records];
  }
}

export async function listTraces(traceDir: string, limit = 20): Promise<TraceSummary[]> {
  let files: string[];
  try {
    files = await fs.readdir(traceDir);
  } catch {
    return [];
  }

  const jsonlFiles = files.filter((f) => f.endsWith('.jsonl')).sort().reverse().slice(0, limit);
  const summaries: TraceSummary[] = [];

  for (const file of jsonlFiles) {
    const traceId = file.replace(/\.jsonl$/, '');
    const filePath = path.join(traceDir, file);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const lines = raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as TraceRecord);

      const start = lines.find((r) => r.type === 'turn_start');
      const end = [...lines].reverse().find((r) => r.type === 'turn_end');
      const toolCalls = lines.filter((r) => r.type === 'tool_call').length;

      summaries.push({
        traceId,
        filePath,
        startedAt: typeof start?.ts === 'string' ? start.ts : 'unknown',
        userInput: typeof start?.userInput === 'string' ? start.userInput : '',
        status: (end?.status as TurnEndStatus | undefined) ?? 'running',
        steps: typeof end?.steps === 'number' ? end.steps : 0,
        toolCalls,
        durationMs: typeof end?.durationMs === 'number' ? end.durationMs : 0,
        totalUsage: (end?.totalUsage as TokenUsage | undefined) ?? {
          promptTokens: 0,
          completionTokens: 0,
        },
      });
    } catch {
      // 跳过损坏或未写完的 trace 文件
    }
  }

  return summaries;
}

export async function readTrace(traceDir: string, traceId: string): Promise<TraceRecord[] | null> {
  if (!TRACE_ID_PATTERN.test(traceId)) {
    throw new Error(`非法的 traceId: "${traceId}"`);
  }
  const filePath = path.join(traceDir, `${traceId}.jsonl`);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    return raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as TraceRecord);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
// #endregion trace-recorder
