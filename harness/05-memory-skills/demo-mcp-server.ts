import * as readline from 'node:readline';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const GLOSSARY: Record<string, { fullName: string; definition: string; chapter: string }> = {
  mcp: {
    fullName: 'Model Context Protocol',
    definition:
      '由 Anthropic 提出的开放协议，通过 JSON-RPC 2.0（stdio / HTTP）标准化 Agent 与外部工具、数据源的发现与调用。',
    chapter: 'Stage 05（长期记忆与能力扩展）',
  },
  'progressive disclosure': {
    fullName: 'Progressive Disclosure（渐进式披露）',
    definition:
      '启动时仅注入轻量元数据目录（name + description），任务命中时再按需加载完整操作手册（SKILL.md），以节省 Token 并保护 Prompt Cache。',
    chapter: 'Stage 05（长期记忆与能力扩展）',
  },
  'prompt cache': {
    fullName: 'Prompt Caching（前缀 KV 缓存）',
    definition:
      '模型服务端缓存完全一致的提示词前缀，保持 System Prompt 静态稳定可显著降低首字延迟与输入费用。',
    chapter: 'Stage 03（上下文工程与会话持久化）',
  },
  compaction: {
    fullName: 'Context Compaction（上下文压缩）',
    definition:
      '当对话接近预算阈值时，按安全轮次边界切分早期历史并提炼结构化交接摘要，同时保留近期完整热区对话。',
    chapter: 'Stage 03（上下文工程与会话持久化）',
  },
  hitl: {
    fullName: 'Human-in-the-Loop（人工介入审批）',
    definition:
      '对具备写文件、执行命令等副作用的工具暂停执行并交由人类确认，支持将拒绝理由反馈给模型以调整方案。',
    chapter: 'Stage 04（工具系统与安全边界）',
  },
};

// 每百万 Token 单价（美元，教学示例价目表）
const MODEL_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'claude-sonnet': { input: 3.0, output: 15.0 },
};

const TOOLS = [
  {
    name: 'lookup_glossary',
    description: '查询本地 Agent 架构术语库，返回精确定义及对应教程章节（支持 MCP、HITL、Compaction 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        term: {
          type: 'string',
          description: '要查询的术语名称，例如 "MCP"、"HITL" 或 "Progressive Disclosure"',
        },
      },
      required: ['term'],
    },
  },
  {
    name: 'estimate_cost',
    description: '按内置模型价格表精确计算单次、每日与每月（30天）Token 费用（美元）。',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: '模型名称：gpt-4o-mini / gpt-4o / deepseek-chat / claude-sonnet',
        },
        inputTokens: {
          type: 'number',
          description: '单次请求的输入 Token 数',
        },
        outputTokens: {
          type: 'number',
          description: '单次请求的输出 Token 数',
        },
        callsPerDay: {
          type: 'number',
          description: '每日请求次数（可选，默认 1）',
        },
      },
      required: ['model', 'inputTokens', 'outputTokens'],
    },
  },
];

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handleToolCall(
  name: string,
  args: Record<string, unknown>,
): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  if (name === 'lookup_glossary') {
    const rawTerm = typeof args.term === 'string' ? args.term.trim() : '';
    if (!rawTerm) {
      return { content: [{ type: 'text', text: 'Error: 缺少参数 term' }], isError: true };
    }
    const key = rawTerm.toLowerCase();
    const hit =
      GLOSSARY[key] ??
      Object.entries(GLOSSARY).find(([k]) => k.includes(key) || key.includes(k))?.[1];
    if (!hit) {
      return {
        content: [
          {
            type: 'text',
            text: `未在术语库中找到 "${rawTerm}"。当前收录：${Object.keys(GLOSSARY).join(', ')}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `${hit.fullName}\n定义：${hit.definition}\n关联章节：${hit.chapter}`,
        },
      ],
    };
  }

  if (name === 'estimate_cost') {
    const modelName = typeof args.model === 'string' ? args.model.trim().toLowerCase() : '';
    const inputTokens = typeof args.inputTokens === 'number' ? args.inputTokens : Number.NaN;
    const outputTokens = typeof args.outputTokens === 'number' ? args.outputTokens : Number.NaN;
    const callsPerDay =
      args.callsPerDay === undefined
        ? 1
        : typeof args.callsPerDay === 'number'
          ? args.callsPerDay
          : Number.NaN;

    const pricing = MODEL_PRICING_PER_1M[modelName];
    if (!pricing) {
      return {
        content: [
          {
            type: 'text',
            text: `Error: 未知模型 "${modelName}"，可选：${Object.keys(MODEL_PRICING_PER_1M).join(', ')}`,
          },
        ],
        isError: true,
      };
    }
    if (!Number.isFinite(inputTokens) || inputTokens < 0 || !Number.isFinite(outputTokens) || outputTokens < 0) {
      return {
        content: [{ type: 'text', text: 'Error: inputTokens 与 outputTokens 必须为非负数字' }],
        isError: true,
      };
    }
    if (!Number.isFinite(callsPerDay) || callsPerDay <= 0) {
      return {
        content: [{ type: 'text', text: 'Error: callsPerDay 必须为正数' }],
        isError: true,
      };
    }

    const perCall = (inputTokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * pricing.output;
    const perDay = perCall * callsPerDay;
    const perMonth = perDay * 30;
    return {
      content: [
        {
          type: 'text',
          text: [
            `模型：${modelName}（输入 $${pricing.input}/1M，输出 $${pricing.output}/1M）`,
            `单次成本：$${perCall.toFixed(4)}（${inputTokens} in / ${outputTokens} out）`,
            `每日成本（${callsPerDay} 次/天）：$${perDay.toFixed(4)}`,
            `月度估算（30 天）：$${perMonth.toFixed(4)}`,
          ].join('\n'),
        },
      ],
    };
  }

  return {
    content: [{ type: 'text', text: `Error: 未知工具 "${name}"` }],
    isError: true,
  };
}

// #region mcp-demo-server
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(0);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const req = parsed as JsonRpcRequest;

  // Notification（无 id）无需响应
  if (req.id === undefined) return;

  switch (req.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'stage05-demo-mcp', version: '0.1.0' },
        },
      });
      break;

    case 'ping':
      send({ jsonrpc: '2.0', id: req.id, result: {} });
      break;

    case 'tools/list':
      send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
      break;

    case 'tools/call': {
      const params =
        req.params && typeof req.params === 'object' && !Array.isArray(req.params)
          ? req.params
          : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: handleToolCall(toolName, toolArgs),
      });
      break;
    }

    default:
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
  }
});
// #endregion mcp-demo-server
