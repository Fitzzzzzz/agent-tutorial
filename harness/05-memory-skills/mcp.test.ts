import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpStdioClient, resolveDemoMcpServerCommand } from './mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoServerScript = path.join(__dirname, 'demo-mcp-server.ts');

describe('McpStdioClient + demo-mcp-server', () => {
  const activeClients: McpStdioClient[] = [];

  afterEach(async () => {
    while (activeClients.length > 0) {
      const c = activeClients.pop();
      await c?.close();
    }
  });

  it('completes initialize handshake, lists tools, and executes tools/call over stdio JSON-RPC', async () => {
    const spec = resolveDemoMcpServerCommand(demoServerScript);
    const client = new McpStdioClient({
      name: 'demo',
      command: spec.command,
      args: spec.args,
      timeoutMs: 8000,
    });
    activeClients.push(client);

    const info = await client.connect();
    assert.equal(info.name, 'stage05-demo-mcp');

    const tools = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['estimate_cost', 'lookup_glossary']);

    const glossary = await client.callTool('lookup_glossary', { term: 'MCP' });
    assert.equal(glossary.isError, false);
    assert.match(glossary.text, /Model Context Protocol/);

    const cost = await client.callTool('estimate_cost', {
      model: 'gpt-4o-mini',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      callsPerDay: 10,
    });
    assert.equal(cost.isError, false);
    assert.match(cost.text, /\$0\.7500/);
    assert.match(cost.text, /\$7\.5000/);

    // 未知工具返回可读错误而非崩溃连接
    const unknown = await client.callTool('non_existent_tool', {});
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /未知工具|Unknown tool/);

    // 非数字参数不会被 Number(null) 隐式转为 0
    const badArgs = await client.callTool('estimate_cost', {
      model: 'gpt-4o-mini',
      inputTokens: null,
      outputTokens: 100,
    });
    assert.equal(badArgs.isError, true);
    assert.match(badArgs.text, /非负数字/);
  });

  it('rejects pending calls promptly when child process exits unexpectedly', async () => {
    const client = new McpStdioClient({
      name: 'crash-server',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      timeoutMs: 5000,
    });
    activeClients.push(client);

    await assert.rejects(() => client.connect(), /退出|关闭|exited|closed/);
  });

  it('enforces per-request timeout on unresponsive server and closes child automatically', async () => {
    const client = new McpStdioClient({
      name: 'hang-server',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 400,
    });

    await assert.rejects(() => client.connect(), /超时|timeout/i);
    assert.equal(client.info, null);
    // connect() 失败后已自动清理子进程，再次 close() 应为无副作用空操作
    await client.close();
  });

  it('rejects connect on ENOENT spawn error and resolves subsequent close cleanly', async () => {
    const client = new McpStdioClient({
      name: 'missing-binary',
      command: '/nonexistent/binary/stage05-mcp-does-not-exist',
      args: [],
      timeoutMs: 3000,
    });

    await assert.rejects(() => client.connect(), /启动失败|ENOENT/i);
    assert.equal(client.info, null);
    await client.close();
  });

  it('strips LLM_API_KEY and sensitive *_SECRET/*_TOKEN/*_PASSWORD/*_API_KEY vars from child env', async () => {
    const envKeysToRestore = [
      'LLM_API_KEY',
      'STAGE05_TEST_SECRET',
      'STAGE05_TEST_TOKEN',
      'STAGE05_TEST_PASSWORD',
      'STAGE05_OTHER_API_KEY',
      'STAGE05_SAFE_VAR',
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of envKeysToRestore) {
      saved.set(k, process.env[k]);
    }

    process.env.LLM_API_KEY = 'sk-should-not-leak';
    process.env.STAGE05_TEST_SECRET = 'super-secret';
    process.env.STAGE05_TEST_TOKEN = 'secret-token';
    process.env.STAGE05_TEST_PASSWORD = 'secret-password';
    process.env.STAGE05_OTHER_API_KEY = 'other-key';
    process.env.STAGE05_SAFE_VAR = 'visible-value';

    const envProbeScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.id === undefined) return;
        if (req.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'env-probe', version: '1.0.0' } },
          }) + '\\n');
        } else if (req.method === 'tools/call') {
          const snapshot = {
            LLM_API_KEY: process.env.LLM_API_KEY ?? null,
            STAGE05_TEST_SECRET: process.env.STAGE05_TEST_SECRET ?? null,
            STAGE05_TEST_TOKEN: process.env.STAGE05_TEST_TOKEN ?? null,
            STAGE05_TEST_PASSWORD: process.env.STAGE05_TEST_PASSWORD ?? null,
            STAGE05_OTHER_API_KEY: process.env.STAGE05_OTHER_API_KEY ?? null,
            STAGE05_SAFE_VAR: process.env.STAGE05_SAFE_VAR ?? null,
          };
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { content: [{ type: 'text', text: JSON.stringify(snapshot) }] },
          }) + '\\n');
        }
      });
    `;

    try {
      const client = new McpStdioClient({
        name: 'env-probe',
        command: process.execPath,
        args: ['-e', envProbeScript],
        timeoutMs: 5000,
      });
      activeClients.push(client);

      await client.connect();
      const res = await client.callTool('probe_env', {});
      assert.equal(res.isError, false);
      const snapshot = JSON.parse(res.text) as Record<string, string | null>;
      assert.equal(snapshot.LLM_API_KEY, null);
      assert.equal(snapshot.STAGE05_TEST_SECRET, null);
      assert.equal(snapshot.STAGE05_TEST_TOKEN, null);
      assert.equal(snapshot.STAGE05_TEST_PASSWORD, null);
      assert.equal(snapshot.STAGE05_OTHER_API_KEY, null);
      assert.equal(snapshot.STAGE05_SAFE_VAR, 'visible-value');
    } finally {
      for (const k of envKeysToRestore) {
        const orig = saved.get(k);
        if (orig === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = orig;
        }
      }
    }
  });

  it('ignores malformed frames, null JSON, and server-initiated requests without resolving pending calls', async () => {
    const noisyServerScript = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.id === undefined) return;
        // 在真实响应前发送噪声行、null JSON、数组、以及与当前 req.id 相同的服务端主动请求
        process.stdout.write('not-json-banner\\n');
        process.stdout.write('null\\n');
        process.stdout.write('[]\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, method: 'ping' }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id }) + '\\n');
        if (req.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'noisy-server', version: '1.0.0' } },
          }) + '\\n');
        } else if (req.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { tools: [{ name: 'echo_ok', description: 'ok' }] },
          }) + '\\n');
        }
      });
    `;

    const client = new McpStdioClient({
      name: 'noisy-server',
      command: process.execPath,
      args: ['-e', noisyServerScript],
      timeoutMs: 5000,
    });
    activeClients.push(client);

    const info = await client.connect();
    assert.equal(info.name, 'noisy-server');

    const tools = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['echo_ok']);
  });
});
