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

  it('enforces per-request timeout on unresponsive server', async () => {
    const client = new McpStdioClient({
      name: 'hang-server',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 400,
    });
    activeClients.push(client);

    await assert.rejects(() => client.connect(), /超时|timeout/i);
  });
});
