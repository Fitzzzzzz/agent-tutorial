import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type OpenAI from 'openai';

export type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam;

const SESSIONS_DIR = path.resolve(process.cwd(), '.sessions');

// #region session-types
export type SessionRecord =
  | { type: 'meta'; sessionId: string; createdAt: string; model: string }
  | { type: 'message'; ts: string; message: Message }
  | {
      type: 'compaction';
      ts: string;
      summary: string;
      compactedMessages: number;
      keptMessages: Message[];
    };

export interface SessionSummaryInfo {
  sessionId: string;
  createdAt: string;
  model: string;
  recordCount: number;
}
// #endregion session-types

export function createSessionId(): string {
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
  return `${stamp}-${rand}`;
}

export function getSessionFilePath(sessionId: string): string {
  return path.join(SESSIONS_DIR, `${sessionId}.jsonl`);
}

// #region jsonl-store
export async function appendRecord(sessionId: string, record: SessionRecord): Promise<void> {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
  const filePath = getSessionFilePath(sessionId);
  // JSONL 追加写：每条事件占一行，进程崩溃不破坏历史记录，且完整保留压缩前的原始审计日志
  await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf-8');
}

export async function initSession(sessionId: string, model: string): Promise<void> {
  await appendRecord(sessionId, {
    type: 'meta',
    sessionId,
    createdAt: new Date().toISOString(),
    model,
  });
}

/**
 * 从 JSONL 回放会话状态：
 * - 若存在 compaction 检查点，从最近一次检查点的摘要 + 保留消息开始，再叠加其后的新消息
 * - 否则回放全部历史消息
 * 注意：System Prompt 始终在运行时注入到 messages[0]，不落盘绑定旧版提示词
 */
export async function loadSessionMessages(
  sessionId: string,
  systemPrompt: string,
): Promise<Message[]> {
  const filePath = getSessionFilePath(sessionId);
  const raw = await fs.readFile(filePath, 'utf-8');
  const records: SessionRecord[] = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SessionRecord);

  // 找到最近一次 compaction 检查点位置
  let lastCompactionIdx = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i].type === 'compaction') {
      lastCompactionIdx = i;
      break;
    }
  }

  const messages: Message[] = [{ role: 'system', content: systemPrompt }];

  if (lastCompactionIdx >= 0) {
    const checkpoint = records[lastCompactionIdx];
    if (checkpoint.type === 'compaction') {
      messages.push({
        role: 'user',
        content: buildCompactionContextBlock(checkpoint.summary),
      });
      messages.push(...checkpoint.keptMessages);
    }
    for (let i = lastCompactionIdx + 1; i < records.length; i++) {
      const rec = records[i];
      if (rec.type === 'message') {
        messages.push(rec.message);
      }
    }
  } else {
    for (const rec of records) {
      if (rec.type === 'message') {
        messages.push(rec.message);
      }
    }
  }

  return messages;
}
// #endregion jsonl-store

export function buildCompactionContextBlock(summary: string): string {
  return [
    '[早期对话上下文摘要 — 由系统自动压缩生成，仅供衔接历史背景]',
    summary.trim(),
    '[摘要结束，以下为近期完整对话记录]',
  ].join('\n\n');
}

export async function listSessions(): Promise<SessionSummaryInfo[]> {
  try {
    const files = await fs.readdir(SESSIONS_DIR);
    const jsonlFiles = files.filter((f) => f.endsWith('.jsonl')).sort().reverse();

    const results: SessionSummaryInfo[] = [];
    for (const file of jsonlFiles) {
      const content = await fs.readFile(path.join(SESSIONS_DIR, file), 'utf-8');
      const lines = content.split('\n').filter((l) => l.trim().length > 0);
      if (lines.length === 0) continue;

      const first = JSON.parse(lines[0]) as SessionRecord;
      const sessionId = file.replace(/\.jsonl$/, '');
      results.push({
        sessionId,
        createdAt: first.type === 'meta' ? first.createdAt : 'unknown',
        model: first.type === 'meta' ? first.model : 'unknown',
        recordCount: lines.length,
      });
    }
    return results;
  } catch {
    return [];
  }
}
