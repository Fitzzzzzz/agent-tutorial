import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileMemoryStore, tokenizeQuery } from './memory.js';

describe('FileMemoryStore', () => {
  let memoryDir: string;

  beforeEach(async () => {
    memoryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage05-mem-'));
  });

  afterEach(async () => {
    await fs.rm(memoryDir, { recursive: true, force: true });
  });

  it('persists entries across instances and syncs human-readable MEMORY.md', async () => {
    const store1 = new FileMemoryStore(memoryDir);
    const saved = await store1.save({
      title: '回复风格偏好',
      content: '回答保持简洁，优先给可执行代码和命令，避免长篇寒暄。',
      category: 'preference',
      tags: ['Style', 'style', 'concise'],
    });
    assert.equal(saved.updated, false);
    assert.equal(saved.entry.id, 'mem-001');
    assert.deepEqual(saved.entry.tags, ['style', 'concise']);

    // 验证 MEMORY.md 自动同步渲染
    const md = await fs.readFile(path.join(memoryDir, 'MEMORY.md'), 'utf-8');
    assert.match(md, /回复风格偏好/);
    assert.match(md, /mem-001/);

    // 模拟重启进程后的全新实例加载
    const store2 = new FileMemoryStore(memoryDir);
    const list = await store2.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].content, '回答保持简洁，优先给可执行代码和命令，避免长篇寒暄。');
  });

  it('updates idempotently by title and keeps monotonic IDs after delete', async () => {
    const store = new FileMemoryStore(memoryDir);
    const first = await store.save({
      title: 'Project Stack',
      content: 'TypeScript + VitePress',
      category: 'project',
      tags: ['ts'],
    });
    const second = await store.save({
      title: 'Deploy Target',
      content: 'GitHub Pages',
      category: 'project',
      tags: ['ci'],
    });
    assert.equal(first.entry.id, 'mem-001');
    assert.equal(second.entry.id, 'mem-002');

    // 同标题（忽略大小写和前后空格）原地更新，不新增条目
    const updated = await store.save({
      title: '  project stack ',
      content: 'TypeScript ESM + VitePress + Node 22',
      category: 'project',
      tags: ['ts', 'node22'],
    });
    assert.equal(updated.updated, true);
    assert.equal(updated.entry.id, 'mem-001');
    assert.equal((await store.list()).length, 2);

    // 删除 mem-001 后再新增，应分配 mem-003 而不与 mem-002 重号
    assert.equal(await store.delete('mem-001'), true);
    assert.equal(await store.delete('mem-999'), false);

    const third = await store.save({
      title: 'Error Handling Rule',
      content: 'Tool errors return strings instead of throwing',
      category: 'decision',
      tags: ['safety'],
    });
    assert.equal(third.entry.id, 'mem-003');
  });

  it('searches bilingual Chinese and English memories with weighted ranking', async () => {
    const store = new FileMemoryStore(memoryDir);
    await store.save({
      title: '数据库连接超时配置',
      content: '生产环境 PostgreSQL 连接池默认 timeout 为 5000ms。',
      category: 'project',
      tags: ['postgres', 'timeout'],
    });
    await store.save({
      title: '代码注释规范',
      content: '复杂算法需要补充中文注释，提及 timeout 场景要说明单位。',
      category: 'preference',
      tags: ['style'],
    });
    await store.save({
      title: 'MCP 传输协议决策',
      content: '本地工具统一采用 stdio JSON-RPC 2.0 传输。',
      category: 'decision',
      tags: ['mcp', 'protocol'],
    });

    // 中文查询命中数据库配置
    const zhHits = await store.search('数据库超时');
    assert.ok(zhHits.length >= 1);
    assert.equal(zhHits[0].entry.title, '数据库连接超时配置');

    // 英文标签/标题权重高于正文
    const enHits = await store.search('timeout');
    assert.equal(enHits.length, 2);
    assert.equal(enHits[0].entry.title, '数据库连接超时配置');

    // 仅按 category 过滤（空 query）
    const decisions = await store.search('', { category: 'decision' });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].entry.title, 'MCP 传输协议决策');
  });

  it('builds compact index prompt without dumping full content bodies', async () => {
    const store = new FileMemoryStore(memoryDir);
    await store.save({
      title: '安全审批原则',
      content: 'VERY_LONG_SECRET_BODY_SHOULD_NOT_BE_IN_INDEX',
      category: 'decision',
      tags: ['hitl', 'safety'],
    });

    const prompt = await store.buildIndexPrompt();
    assert.match(prompt, /\[mem-001\] \(decision\) 安全审批原则 \[hitl, safety\]/);
    assert.doesNotMatch(prompt, /VERY_LONG_SECRET_BODY_SHOULD_NOT_BE_IN_INDEX/);
  });

  it('serializes concurrent save calls without losing updates or colliding IDs', async () => {
    const store = new FileMemoryStore(memoryDir);
    const [first, second] = await Promise.all([
      store.save({
        title: 'Concurrent Entry A',
        content: 'First concurrent write',
        category: 'fact',
        tags: ['concurrency'],
      }),
      store.save({
        title: 'Concurrent Entry B',
        content: 'Second concurrent write',
        category: 'fact',
        tags: ['concurrency'],
      }),
    ]);

    assert.notEqual(first.entry.id, second.entry.id);
    assert.deepEqual([first.entry.id, second.entry.id].sort(), ['mem-001', 'mem-002']);

    const entries = await store.list();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.title).sort(), [
      'Concurrent Entry A',
      'Concurrent Entry B',
    ]);
  });

  it('handles punctuation-only, non-matching, and invalid-limit queries safely', async () => {
    const store = new FileMemoryStore(memoryDir);
    await store.save({
      title: '数据库连接超时配置',
      content: '生产环境 PostgreSQL 连接池默认 timeout 为 5000ms。',
      category: 'project',
      tags: ['postgres', 'timeout'],
    });

    assert.deepEqual(await store.search('???'), []);
    assert.deepEqual(await store.search('nonexistent'), []);

    const nanLimitHits = await store.search('timeout', { limit: Number.NaN });
    assert.equal(nanLimitHits.length, 1);
    assert.equal(nanLimitHits[0].entry.title, '数据库连接超时配置');
  });

  it('rejects empty title or content on save', async () => {
    const store = new FileMemoryStore(memoryDir);
    await assert.rejects(
      store.save({ title: '   ', content: 'Valid content', category: 'fact' }),
      /title/i,
    );
    await assert.rejects(
      store.save({ title: 'Valid title', content: '  \n\t ', category: 'fact' }),
      /content/i,
    );
  });

  it('handles empty store list and buildIndexPrompt gracefully', async () => {
    const store = new FileMemoryStore(memoryDir);
    assert.deepEqual(await store.list(), []);
    const prompt = await store.buildIndexPrompt();
    assert.match(prompt, /暂无已保存的长期记忆/);
  });
});

describe('tokenizeQuery', () => {
  it('tokenizes empty, single CJK char, mixed CJK+ASCII, and punctuation-only strings', () => {
    assert.deepEqual(tokenizeQuery('   '), []);
    assert.deepEqual(tokenizeQuery('猫'), ['猫']);
    assert.deepEqual(tokenizeQuery('??? !!!'), []);
    assert.deepEqual(tokenizeQuery('数据库 Timeout_v2 配置').sort(), [
      '据库',
      '数据',
      '配置',
      'timeout_v2',
    ].sort());
  });
});
