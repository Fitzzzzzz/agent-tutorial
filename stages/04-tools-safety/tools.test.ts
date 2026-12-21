import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createDefaultRegistry, smartTruncate } from './tools.js';
import { PolicyEngine } from './security.js';

describe('Stage 04 builtin tools', () => {
  let workspace: string;

  before(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'stage04-tools-'));
    await fs.writeFile(path.join(workspace, 'hello.txt'), 'world', 'utf-8');
    await fs.writeFile(path.join(workspace, '.env'), 'SECRET=topsecret', 'utf-8');
    await fs.mkdir(path.join(workspace, 'node_modules'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
  });

  after(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('smartTruncate preserves head and tail', () => {
    const input = 'A'.repeat(100) + 'B'.repeat(100);
    const out = smartTruncate(input, 50);
    assert.ok(out.startsWith('A'.repeat(30)));
    assert.ok(out.endsWith('B'.repeat(20)));
    assert.match(out, /中间省略 150 字符/);
  });

  it('lists and reads files inside workspace automatically, hiding node_modules/.git', async () => {
    const policy = new PolicyEngine(workspace);
    const registry = createDefaultRegistry(policy, workspace);

    const listRes = await registry.execute('list_dir', '{}');
    assert.equal(listRes.status, 'ok');
    assert.match(listRes.output, /hello\.txt/);
    assert.doesNotMatch(listRes.output, /node_modules|\.git/);

    const readRes = await registry.execute('read_file', JSON.stringify({ filePath: 'hello.txt' }));
    assert.equal(readRes.status, 'ok');
    assert.equal(readRes.output, 'world');

    const envRes = await registry.execute('read_file', JSON.stringify({ filePath: '.env' }));
    assert.equal(envRes.status, 'policy_denied');
  });

  it('writes nested files after approval and blocks traversal', async () => {
    const policy = new PolicyEngine(workspace);
    const registry = createDefaultRegistry(policy, workspace);

    const writeRes = await registry.execute(
      'write_file',
      JSON.stringify({ filePath: 'notes/demo.txt', content: 'safe write' }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(writeRes.status, 'ok');
    const saved = await fs.readFile(path.join(workspace, 'notes', 'demo.txt'), 'utf-8');
    assert.equal(saved, 'safe write');

    const escapeRes = await registry.execute(
      'write_file',
      JSON.stringify({ filePath: '../escape.txt', content: 'bad' }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(escapeRes.status, 'execution_error');
    assert.match(escapeRes.output, /越界/);
  });

  it('runs safe shell commands and enforces command timeout protection', async () => {
    const policy = new PolicyEngine(workspace);
    const registry = createDefaultRegistry(policy, workspace);

    const okRes = await registry.execute(
      'run_command',
      JSON.stringify({ command: 'echo hello-sandbox' }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.output, 'hello-sandbox');

    const timeoutRes = await registry.execute(
      'run_command',
      JSON.stringify({ command: 'sleep 3', timeoutMs: 1000 }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(timeoutRes.status, 'execution_error');
    assert.match(timeoutRes.output, /超时|killed|SIGTERM/i);
  });
});
