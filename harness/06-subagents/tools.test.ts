import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createReadOnlyTools, resolveSafeReadPath, smartTruncate } from './tools.js';

describe('Stage 06 read-only tools', () => {
  let tmpBase: string;
  let workspace: string;
  let siblingDir: string;

  before(async () => {
    tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'stage06-tools-'));
    workspace = path.join(tmpBase, 'app');
    siblingDir = path.join(tmpBase, 'app-secret');
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fs.mkdir(siblingDir, { recursive: true });

    await fs.writeFile(
      path.join(workspace, 'src', 'sample.ts'),
      ['line1: alpha', 'line2: beta(foo', 'line3: gamma', 'line4: delta'].join('\n'),
      'utf-8',
    );
    await fs.writeFile(path.join(workspace, '.env'), 'SECRET=123', 'utf-8');
    await fs.writeFile(path.join(workspace, '.env.example'), 'LLM_API_KEY=', 'utf-8');
    await fs.writeFile(path.join(workspace, '.git', 'config'), '[core]', 'utf-8');
    await fs.writeFile(path.join(siblingDir, 'leak.txt'), 'secret', 'utf-8');
    await fs.symlink(path.join(siblingDir, 'leak.txt'), path.join(workspace, 'escape-link.txt'));
    await fs.symlink(path.join(workspace, '.env'), path.join(workspace, 'env-alias.txt'));
  });

  after(async () => {
    await fs.rm(tmpBase, { recursive: true, force: true });
  });

  it('smartTruncate preserves head and tail and handles small inputs', () => {
    assert.equal(smartTruncate('abc', 10), 'abc');
    assert.equal(smartTruncate('abc', 0), '');
    const long = 'A'.repeat(80) + 'B'.repeat(80);
    const cut = smartTruncate(long, 40);
    assert.ok(cut.startsWith('A'.repeat(24)));
    assert.ok(cut.endsWith('B'.repeat(16)));
  });

  it('blocks path traversal, sibling prefix collision, symlink escape, and .env/.git', async () => {
    await assert.rejects(() => resolveSafeReadPath(workspace, '../app-secret/leak.txt'), /越界/);
    await assert.rejects(() => resolveSafeReadPath(workspace, path.join(siblingDir, 'leak.txt')), /越界/);
    await assert.rejects(() => resolveSafeReadPath(workspace, 'escape-link.txt'), /越界|符号链接/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.env'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.ENV'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, 'env-alias.txt'), /敏感路径/);
    await assert.rejects(() => resolveSafeReadPath(workspace, '.git/config'), /敏感路径/);

    const ok = await resolveSafeReadPath(workspace, '.env.example');
    assert.equal(ok.relativePath, '.env.example');
  });

  it('lists directory entries and reads line slices cleanly', async () => {
    const tools = createReadOnlyTools();
    const listOut = await tools.get('list_dir')!.execute({}, { workspaceRoot: workspace });
    assert.match(listOut, /src\//);
    assert.doesNotMatch(listOut, /\.git/);

    const slice = await tools
      .get('read_file')!
      .execute({ filePath: 'src/sample.ts', startLine: 2, endLine: 3 }, { workspaceRoot: workspace });
    assert.match(slice, /2: line2: beta\(foo/);
    assert.match(slice, /3: line3: gamma/);
    assert.doesNotMatch(slice, /line1: alpha/);

    const badRange = await tools
      .get('read_file')!
      .execute({ filePath: 'src/sample.ts', startLine: 4, endLine: 2 }, { workspaceRoot: workspace });
    assert.match(badRange, /Error:/);

    const dirErr = await tools
      .get('read_file')!
      .execute({ filePath: 'src' }, { workspaceRoot: workspace });
    assert.match(dirErr, /目录/);
  });

  it('greps files with regex fallback for invalid regex and respects AbortSignal', async () => {
    const tools = createReadOnlyTools();
    const grepTool = tools.get('grep_files')!;

    // 非法正则 "beta(" 自动降级为字面字符串搜索，同时绝不泄露 .env
    const hit = await grepTool.execute({ pattern: 'beta(' }, { workspaceRoot: workspace });
    assert.match(hit, /src\/sample\.ts:2:.*beta\(foo/);
    assert.doesNotMatch(hit, /SECRET=123/);

    // 预取消信号应立刻中止
    const controller = new AbortController();
    controller.abort('stop');
    await assert.rejects(
      () => grepTool.execute({ pattern: 'alpha' }, { workspaceRoot: workspace, signal: controller.signal }),
      /Abort|取消/i,
    );
  });
});
