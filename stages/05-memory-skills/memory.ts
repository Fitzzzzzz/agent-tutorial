import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type MemoryCategory = 'preference' | 'project' | 'decision' | 'fact';

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'preference',
  'project',
  'decision',
  'fact',
] as const;

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveMemoryInput {
  title: string;
  content: string;
  category: MemoryCategory;
  tags?: string[];
}

export interface MemorySearchResult {
  entry: MemoryEntry;
  score: number;
}

// #region memory-search
/**
 * 零依赖中英文混合分词器：
 * - 英文/数字按连续词元切分（小写）
 * - 中文（CJK）无空格分隔，切分为连续 2-gram（单字查询保留单字）
 */
export function tokenizeQuery(text: string): string[] {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return [];

  const tokens = new Set<string>();

  for (const match of normalized.matchAll(/[a-z0-9_-]+/g)) {
    tokens.add(match[0]);
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seq = match[0];
    if (seq.length === 1) {
      tokens.add(seq);
    } else {
      for (let i = 0; i < seq.length - 1; i++) {
        tokens.add(seq.slice(i, i + 2));
      }
    }
  }

  return Array.from(tokens);
}

function scoreEntry(entry: MemoryEntry, rawQuery: string, tokens: string[]): number {
  const queryLower = rawQuery.trim().toLowerCase();
  const titleLower = entry.title.toLowerCase();
  const tagsLower = entry.tags.map((t) => t.toLowerCase());
  const contentLower = entry.content.toLowerCase();

  let score = 0;

  if (queryLower.length >= 2) {
    if (titleLower.includes(queryLower)) score += 6;
    if (tagsLower.some((t) => t.includes(queryLower))) score += 5;
    if (contentLower.includes(queryLower)) score += 2;
  }

  for (const tok of tokens) {
    if (titleLower.includes(tok)) score += 3;
    if (tagsLower.some((t) => t.includes(tok))) score += 2.5;
    if (contentLower.includes(tok)) score += 1;
  }

  return score;
}
// #endregion memory-search

// #region memory-store
function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned) seen.add(cleaned);
  }
  return Array.from(seen);
}

function nextMemoryId(entries: MemoryEntry[]): string {
  let maxNum = 0;
  for (const e of entries) {
    const m = /^mem-(\d+)$/.exec(e.id);
    if (m) {
      const n = Number(m[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `mem-${String(maxNum + 1).padStart(3, '0')}`;
}

function renderMarkdownView(entries: MemoryEntry[]): string {
  const lines: string[] = [
    '# Agent Long-Term Memory',
    '',
    '> 由 FileMemoryStore 自动同步生成的只读可读视图（真相源为同目录 `memories.json`）。',
    '',
  ];

  if (entries.length === 0) {
    lines.push('_暂无长期记忆条目。_', '');
    return lines.join('\n');
  }

  for (const category of MEMORY_CATEGORIES) {
    const group = entries.filter((e) => e.category === category);
    if (group.length === 0) continue;
    lines.push(`## ${category}`, '');
    for (const e of group) {
      const tagText = e.tags.length > 0 ? ` \`${e.tags.join('`, `')}\`` : '';
      lines.push(`- **${e.title}** (${e.id})${tagText}`);
      lines.push(`  - ${e.content.replace(/\r?\n+/g, '\n  - ')}`);
      lines.push(`  - _updated: ${e.updatedAt}_`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export class FileMemoryStore {
  private readonly jsonPath: string;
  private readonly mdPath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(public readonly memoryDir: string) {
    this.jsonPath = path.join(memoryDir, 'memories.json');
    this.mdPath = path.join(memoryDir, 'MEMORY.md');
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async atomicWrite(filePath: string, data: string): Promise<void> {
    const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmpPath, data, 'utf-8');
      await fs.rename(tmpPath, filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async readAll(): Promise<MemoryEntry[]> {
    try {
      const raw = await fs.readFile(this.jsonPath, 'utf-8');
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as MemoryEntry[]) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  private async writeAll(entries: MemoryEntry[]): Promise<void> {
    await fs.mkdir(this.memoryDir, { recursive: true });
    // 原子写入 JSON 真相源，避免进程异常写坏记忆文件
    await this.atomicWrite(this.jsonPath, `${JSON.stringify(entries, null, 2)}\n`);
    // 同步渲染人类可读的 MEMORY.md 视图
    await this.atomicWrite(this.mdPath, renderMarkdownView(entries));
  }

  async list(): Promise<MemoryEntry[]> {
    const entries = await this.readAll();
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(input: SaveMemoryInput): Promise<{ entry: MemoryEntry; updated: boolean }> {
    const title = input.title.trim();
    const content = input.content.trim();
    if (!title) {
      throw new Error('Memory title must not be empty');
    }
    if (!content) {
      throw new Error('Memory content must not be empty');
    }

    return this.withWriteLock(async () => {
      const entries = await this.readAll();
      const tags = normalizeTags(input.tags);
      const now = new Date().toISOString();

      const existing = entries.find((e) => e.title.toLowerCase() === title.toLowerCase());
      if (existing) {
        existing.title = title;
        existing.content = content;
        existing.category = input.category;
        existing.tags = tags;
        existing.updatedAt = now;
        await this.writeAll(entries);
        return { entry: existing, updated: true };
      }

      const entry: MemoryEntry = {
        id: nextMemoryId(entries),
        category: input.category,
        title,
        content,
        tags,
        createdAt: now,
        updatedAt: now,
      };
      entries.push(entry);
      await this.writeAll(entries);
      return { entry, updated: false };
    });
  }

  async delete(id: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const entries = await this.readAll();
      const filtered = entries.filter((e) => e.id !== id.trim());
      if (filtered.length === entries.length) return false;
      await this.writeAll(filtered);
      return true;
    });
  }

  async search(
    query: string,
    options?: { category?: MemoryCategory; limit?: number },
  ): Promise<MemorySearchResult[]> {
    const rawLimit = Number.isFinite(options?.limit) ? Math.floor(options!.limit!) : 5;
    const limit = Math.max(1, Math.min(rawLimit, 20));
    let entries = await this.readAll();
    if (options?.category) {
      entries = entries.filter((e) => e.category === options.category);
    }

    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return entries
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((entry) => ({ entry, score: 1 }));
    }

    const tokens = tokenizeQuery(trimmedQuery);
    return entries
      .map((entry) => ({ entry, score: scoreEntry(entry, trimmedQuery, tokens) }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt),
      )
      .slice(0, limit);
  }

  /**
   * 构建启动期注入 System Prompt 的紧凑长期记忆目录（不展开正文，护 Prompt Cache、省 Token）。
   */
  async buildIndexPrompt(maxEntries = 20): Promise<string> {
    const entries = (await this.list()).slice(0, maxEntries);
    if (entries.length === 0) {
      return '## 长期记忆目录\n（当前暂无已保存的长期记忆。当用户透露跨会话偏好、项目规范或重要决策时，请主动调用 memory_save 沉淀。）';
    }

    const lines = entries.map((e) => {
      const tagPart = e.tags.length > 0 ? ` [${e.tags.join(', ')}]` : '';
      return `- [${e.id}] (${e.category}) ${e.title}${tagPart}`;
    });

    return [
      '## 长期记忆目录（仅索引，不含正文）',
      '以下为跨会话沉淀的长期记忆标题；当回答需要其中的具体细节时，请调用 `memory_search` 按需读取：',
      ...lines,
    ].join('\n');
  }
}
// #endregion memory-store
