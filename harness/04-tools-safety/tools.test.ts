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
    await fs.writeFile(path.join(workspace, 'long.txt'), 'H'.repeat(3000) + 'T'.repeat(3000), 'utf-8');
    await fs.mkdir(path.join(workspace, 'subdir'), { recursive: true });
    await fs.mkdir(path.join(workspace, 'node_modules'), { recursive: true });
    await fs.mkdir(path.join(workspace, '.git'), { recursive: true });
    await fs.symlink(path.join(workspace, '.env'), path.join(workspace, 'alias.txt'));
    await fs.symlink(path.join(workspace, '.git'), path.join(workspace, 'git-link'));
  });

  after(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it('smartTruncate preserves head and tail and handles boundary maxChars', () => {
    const input = 'A'.repeat(100) + 'B'.repeat(100);
    const out = smartTruncate(input, 50);
    assert.ok(out.startsWith('A'.repeat(30)));
    assert.ok(out.endsWith('B'.repeat(20)));
    assert.match(out, /中间省略 150 字符/);

    assert.equal(smartTruncate('short', 5), 'short');
    assert.equal(smartTruncate('short', 10), 'short');
    assert.equal(smartTruncate('short', 0), '');
    assert.equal(smartTruncate('short', -10), '');
  });

  it('lists and reads files inside workspace automatically, hiding node_modules/.git and enforcing bounds', async () => {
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

    const dirReadRes = await registry.execute('read_file', JSON.stringify({ filePath: 'subdir' }));
    assert.equal(dirReadRes.status, 'execution_error');
    assert.match(dirReadRes.output, /目录/);

    const longRes = await registry.execute('read_file', JSON.stringify({ filePath: 'long.txt' }));
    assert.equal(longRes.status, 'ok');
    assert.ok(longRes.output.startsWith('H'.repeat(2400)));
    assert.ok(longRes.output.endsWith('T'.repeat(1600)));
    assert.match(longRes.output, /中间省略 2000 字符/);
  });

  it('blocks in-workspace symlink bypasses to .env and .git', async () => {
    const policy = new PolicyEngine(workspace);
    const registry = createDefaultRegistry(policy, workspace);

    const readAliasRes = await registry.execute('read_file', JSON.stringify({ filePath: 'alias.txt' }));
    assert.equal(readAliasRes.status, 'execution_error');
    assert.match(readAliasRes.output, /敏感路径拦截/);

    const writeAliasRes = await registry.execute(
      'write_file',
      JSON.stringify({ filePath: 'alias.txt', content: 'OVERWRITE=1' }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(writeAliasRes.status, 'execution_error');
    assert.match(writeAliasRes.output, /敏感路径拦截/);
    assert.equal(await fs.readFile(path.join(workspace, '.env'), 'utf-8'), 'SECRET=topsecret');

    const listGitLinkRes = await registry.execute('list_dir', JSON.stringify({ dirPath: 'git-link' }));
    assert.equal(listGitLinkRes.status, 'execution_error');
    assert.match(listGitLinkRes.output, /敏感路径拦截/);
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

  it('runs safe shell commands, strips LLM_API_KEY, truncates stderr errors, and enforces timeout', async () => {
    const policy = new PolicyEngine(workspace);
    const registry = createDefaultRegistry(policy, workspace);

    const okRes = await registry.execute(
      'run_command',
      JSON.stringify({ command: 'echo hello-sandbox' }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.output, 'hello-sandbox');

    const prevKey = process.env.LLM_API_KEY;
    process.env.LLM_API_KEY = 'sk-super-secret-test-key';
    try {
      const envCheckRes = await registry.execute(
        'run_command',
        JSON.stringify({ command: 'printf "KEY=%s" "$LLM_API_KEY"' }),
        async () => ({ decision: 'allow_once' }),
      );
      assert.equal(envCheckRes.status, 'ok');
      assert.equal(envCheckRes.output, 'KEY=');
      assert.doesNotMatch(envCheckRes.output, /sk-super-secret-test-key/);
    } finally {
      if (prevKey === undefined) {
        delete process.env.LLM_API_KEY;
      } else {
        process.env.LLM_API_KEY = prevKey;
      }
    }

    const bigStderrRes = await registry.execute(
      'run_command',
      JSON.stringify({
        command: 'node -e "process.stderr.write(\'E\'.repeat(3000)); process.exit(1)"',
      }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(bigStderrRes.status, 'execution_error');
    assert.match(bigStderrRes.output, /中间省略 1800 字符/);
    assert.ok(
      bigStderrRes.output.length < 1600,
      `expected truncated error output without duplicated stderr, got length ${bigStderrRes.output.length}`,
    );

    const timeoutRes = await registry.execute(
      'run_command',
      JSON.stringify({ command: 'sleep 3', timeoutMs: 1000 }),
      async () => ({ decision: 'allow_once' }),
    );
    assert.equal(timeoutRes.status, 'execution_error');
    assert.match(timeoutRes.output, /超时/);
  });
});
