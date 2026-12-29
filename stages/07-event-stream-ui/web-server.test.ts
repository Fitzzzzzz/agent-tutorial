import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { MiniAgent, type AgentEvent, type LlmStreamFn } from '../../src/mini-agent/index.js';
import { createWebAppServer } from './web-server.js';

async function readSseEvents(
  res: Response,
  onEvent?: (ev: AgentEvent) => Promise<void> | void,
): Promise<AgentEvent[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events: AgentEvent[] = [];

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split('\n\n');
    buf = frames.pop() ?? '';
    for (const frame of frames) {
      const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
      if (!dataLine) continue;
      const ev = JSON.parse(dataLine.slice(6)) as AgentEvent;
      events.push(ev);
      await onEvent?.(ev);
    }
  }
  return events;
}

describe('Stage 07 Web SSE Server', () => {
  let workspace: string;
  let traceDir: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'stage07-web-ws-'));
    traceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stage07-web-tr-'));
  });

  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(traceDir, { recursive: true, force: true });
  });

  it('serves HTML UI, streams SSE events, resolves cross-request HITL approval, and exposes /api/traces', async () => {
    let step = 0;
    const provider: LlmStreamFn = async function* () {
      step++;
      if (step === 1) {
        yield {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'w1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ filePath: 'web-out.txt', content: 'from-web-gui' }),
              },
            },
          ],
        };
        return;
      }
      yield { type: 'text_delta', delta: 'Web 审批写入完成' };
    };

    const agent = new MiniAgent({ workspaceRoot: workspace, provider, traceDir });
    const server = createWebAppServer({ agent, traceDir });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1) GET / 返回前端 HTML
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /Mini Agent Studio/);

      // 2) POST /api/chat 开启 SSE，收到 need_approval 时发 POST /api/approve 放行
      const chatRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '帮我写 web-out.txt' }),
      });
      assert.equal(chatRes.status, 200);
      assert.match(chatRes.headers.get('content-type') ?? '', /text\/event-stream/);

      const events = await readSseEvents(chatRes, async (ev) => {
        if (ev.type === 'need_approval') {
          const approveRes = await fetch(`${base}/api/approve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ approvalId: ev.approvalId, decision: 'allow_once' }),
          });
          assert.equal(approveRes.status, 200);
        }
      });

      assert.ok(events.some((e) => e.type === 'need_approval'));
      assert.ok(events.some((e) => e.type === 'approval_resolved' && e.decision === 'allow_once'));
      assert.ok(events.some((e) => e.type === 'turn_end' && e.status === 'completed'));

      const saved = await fs.readFile(path.join(workspace, 'web-out.txt'), 'utf-8');
      assert.equal(saved, 'from-web-gui');

      // 3) GET /api/traces & /api/traces/:id 可读取落盘轨迹
      const listRes = await fetch(`${base}/api/traces`);
      assert.equal(listRes.status, 200);
      const traces = (await listRes.json()) as Array<{ traceId: string }>;
      assert.equal(traces.length, 1);

      const detailRes = await fetch(`${base}/api/traces/${traces[0].traceId}`);
      assert.equal(detailRes.status, 200);
      const records = (await detailRes.json()) as Array<{ type: string }>;
      assert.ok(records.some((r) => r.type === 'turn_end'));

      // 4) 路径穿越 traceId 返回 400
      const badTrace = await fetch(`${base}/api/traces/..%2Fetc%2Fpasswd`);
      assert.equal(badTrace.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
