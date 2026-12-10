import type OpenAI from 'openai';
import { buildCompactionContextBlock, type Message } from './session.js';

// #region token-budget
/**
 * 轻量级 Token 估算器（零外部 tokenizer 依赖）：
 * - 中文/CJK 字符约 1.5 char/token（保守按 ~0.75 token/char 估算）
 * - ASCII/代码约 4 char/token
 * 生产环境可替换为 tiktoken，但在预算阈值控制场景下估算误差通常在 ±15% 内
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.ceil(cjkCount * 0.75 + otherCount / 4);
}

export function estimateMessageTokens(msg: Message): number {
  let chars = 0;
  let text = '';

  if (typeof msg.content === 'string') {
    text += msg.content;
  } else if (Array.isArray(msg.content)) {
    text += JSON.stringify(msg.content);
  }

  if (msg.role === 'assistant' && 'tool_calls' in msg && msg.tool_calls) {
    text += JSON.stringify(msg.tool_calls);
  }

  // 每条消息存在约 4 token 的角色/格式固定开销
  chars = estimateTextTokens(text);
  return chars + 4;
}

export function estimateMessagesTokens(messages: Message[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}
// #endregion token-budget

// #region safe-split
/**
 * 计算安全的压缩切分点（绝不拆散 assistant(tool_calls) 与其配对的 role: "tool" 消息！）
 * 返回保留区间的起始下标 keptStartIndex；若消息太少不适合压缩，返回 -1。
 */
export function findSafeSplitIndex(messages: Message[], keepRecentUserTurns = 2): number {
  // 收集所有普通 user 消息的索引（跳过下标 0 的 system prompt）
  const userTurnIndices: number[] = [];
  for (let i = 1; i < messages.length; i++) {
    const m = messages[i];
    if (
      m.role === 'user' &&
      typeof m.content === 'string' &&
      !m.content.startsWith('[早期对话上下文摘要')
    ) {
      userTurnIndices.push(i);
    }
  }

  // 至少要留出比 keepRecentUserTurns 更多的轮次，才值得压缩早期历史
  if (userTurnIndices.length <= keepRecentUserTurns) {
    return -1;
  }

  // 从倒数第 keepRecentUserTurns 个 user 提问处切分，天然保证 tool_calls/tool 完整成对
  return userTurnIndices[userTurnIndices.length - keepRecentUserTurns];
}
// #endregion safe-split

// #region compact-messages
export interface CompactionResult {
  compacted: boolean;
  summary?: string;
  compactedCount?: number;
  keptMessages?: Message[];
  newMessages: Message[];
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * 上下文压缩（Compaction）：
 * 1. 保持 messages[0] 静态 System Prompt 纹丝不动（利于 Prompt Cache）
 * 2. 将较早的历史对话交由 LLM 浓缩为结构化交接摘要
 * 3. 保留最近 N 轮完整对话（含工具调用细节）
 */
export async function compactMessages(
  client: OpenAI,
  model: string,
  messages: Message[],
  keepRecentUserTurns = 2,
): Promise<CompactionResult> {
  const tokensBefore = estimateMessagesTokens(messages);
  const splitIdx = findSafeSplitIndex(messages, keepRecentUserTurns);

  if (splitIdx <= 1) {
    return {
      compacted: false,
      newMessages: messages,
      tokensBefore,
      tokensAfter: tokensBefore,
    };
  }

  const systemMsg = messages[0];
  const oldSlice = messages.slice(1, splitIdx);
  const keptMessages = messages.slice(splitIdx);

  // 将待压缩的早期历史渲染为紧凑文本，请模型提炼结构化摘要
  const transcript = oldSlice
    .map((m) => {
      if (m.role === 'assistant' && 'tool_calls' in m && m.tool_calls?.length) {
        const calls = m.tool_calls
          .map((tc) => `${tc.function.name}(${tc.function.arguments})`)
          .join(', ');
        return `ASSISTANT [tool_calls]: ${calls}`;
      }
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      return `${m.role.toUpperCase()}: ${content.slice(0, 1200)}`;
    })
    .join('\n');

  const response = await client.chat.completions.create({
    model,
    messages: [
      {
        role: 'system',
        content: [
          '你是上下文压缩助手。请把以下早期对话提炼为简洁、高密度的结构化交接摘要，供后续对话无缝衔接。',
          '请严格保留关键事实（文件路径、代码符号、版本号、报错信息、用户偏好与约束），去除寒暄和冗余工具输出。',
          '输出结构：',
          '1. 用户目标与约束',
          '2. 已确认的关键事实（文件/符号/命令结果）',
          '3. 已完成事项与当前结论',
          '4. 未完成或待跟进问题',
        ].join('\n'),
      },
      {
        role: 'user',
        content: `请压缩以下 ${oldSlice.length} 条历史消息：\n\n${transcript}`,
      },
    ],
  });

  const summary = response.choices[0]?.message?.content?.trim() || '(摘要为空)';
  const newMessages: Message[] = [
    systemMsg,
    { role: 'user', content: buildCompactionContextBlock(summary) },
    ...keptMessages,
  ];

  return {
    compacted: true,
    summary,
    compactedCount: oldSlice.length,
    keptMessages,
    newMessages,
    tokensBefore,
    tokensAfter: estimateMessagesTokens(newMessages),
  };
}
// #endregion compact-messages
