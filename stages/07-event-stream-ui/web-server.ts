import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createOpenAIStreamProvider,
  listTraces,
  MiniAgent,
  readTrace,
  type ApprovalDecision,
} from '../../src/mini-agent/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'public', 'index.html');
const MAX_BODY_BYTES = 64 * 1024;

export interface WebAppServerOptions {
  agent: MiniAgent;
  traceDir: string;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('请求体超过 64KB 上限');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('请求体必须为 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

// #region web-sse-server
/**
 * 零依赖原生 HTTP + SSE Web 服务端：
 * - POST /api/chat   -> 启动 MiniAgent.runTurn() 并以 text/event-stream 推送每条 AgentEvent
 * - POST /api/approve -> 将网页审批按钮的决策路由回同一个 agent.resolveApproval()
 * - GET  /api/traces -> 查看 .traces/ 下落盘的结构化 JSONL 轨迹
 */
export function createWebAppServer(options: WebAppServerOptions): http.Server {
  const { agent, traceDir } = options;

  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    try {
      // 1) 单页前端 HTML
      if (method === 'GET' && url.pathname === '/') {
        const html = await fs.readFile(HTML_PATH, 'utf-8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      // 2) 下行 SSE 对话事件流
      if (method === 'POST' && url.pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!message) {
          sendJson(res, 400, { error: 'message 不能为空' });
          return;
        }
        if (agent.isBusy()) {
          sendJson(res, 409, { error: '当前有未完成的对话轮次，请等待完成或停止后再发' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });

        const controller = new AbortController();
        // 注意：监听 res.close（而非 req.close）才能在客户端中途断开时精准取消推理
        res.on('close', () => {
          if (!res.writableEnded) controller.abort('SSE 客户端已断开');
        });

        try {
          for await (const ev of agent.runTurn(message, { signal: controller.signal })) {
            if (res.writableEnded) break;
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          }
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // 3) 上行 HITL 审批决策
      if (method === 'POST' && url.pathname === '/api/approve') {
        const body = await readJsonBody(req);
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId : '';
        const decision = body.decision;
        if (
          !approvalId ||
          (decision !== 'allow_once' && decision !== 'allow_session' && decision !== 'deny')
        ) {
          sendJson(res, 400, { error: '缺少合法的 approvalId 或 decision' });
          return;
        }
        const payload: ApprovalDecision =
          decision === 'deny'
            ? {
                decision: 'deny',
                reason: typeof body.reason === 'string' ? body.reason : undefined,
              }
            : { decision };

        const ok = agent.resolveApproval(approvalId, payload);
        if (!ok) {
          sendJson(res, 404, { error: `审批请求 "${approvalId}" 不存在或已过期` });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // 4) Trace 列表与详情查询
      if (method === 'GET' && url.pathname === '/api/traces') {
        const list = await listTraces(traceDir, 20);
        sendJson(res, 200, list);
        return;
      }

      if (method === 'GET' && url.pathname.startsWith('/api/traces/')) {
        const traceId = decodeURIComponent(url.pathname.slice('/api/traces/'.length));
        try {
          const records = await readTrace(traceDir, traceId);
          if (!records) {
            sendJson(res, 404, { error: '未找到指定 Trace' });
            return;
          }
          sendJson(res, 200, records);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}
// #endregion web-sse-server

function parseWebArgs(argv: string[]): { port: number; workspace: string; traceDir: string } {
  let port = Number(process.env.PORT || 3070);
  let workspace = process.cwd();
  let traceDir = path.resolve(process.cwd(), '.traces');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspace = path.resolve(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      workspace = path.resolve(arg.slice('--workspace='.length));
    } else if (arg === '--trace-dir' && argv[i + 1]) {
      traceDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--trace-dir=')) {
      traceDir = path.resolve(arg.slice('--trace-dir='.length));
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`非法端口号: ${port}`);
  }
  return { port, workspace, traceDir };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const apiKey = process.env.LLM_API_KEY;
  const baseURL = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
  const model = process.env.LLM_MODEL || 'gpt-4o-mini';
  if (!apiKey) {
    console.error('缺少环境变量 LLM_API_KEY，请先配置 .env 文件。');
    process.exit(1);
  }

  const { port, workspace, traceDir } = parseWebArgs(process.argv.slice(2));
  fs.realpath(workspace)
    .then((workspaceRoot) => {
      const provider = createOpenAIStreamProvider({ apiKey, baseURL, model });
      const agent = new MiniAgent({ workspaceRoot, provider, traceDir });
      const server = createWebAppServer({ agent, traceDir });
      server.listen(port, '127.0.0.1', () => {
        console.log(`Stage 07 Web GUI 已启动：http://127.0.0.1:${port}`);
        console.log(`模型：${model} | 受限工作区：${workspaceRoot} | Trace 目录：${traceDir}`);
      });
    })
    .catch((err) => {
      console.error('启动 Web GUI 失败:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
