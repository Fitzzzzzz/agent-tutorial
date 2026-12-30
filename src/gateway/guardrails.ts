import type {
  GuardrailAction,
  GuardrailConfig,
  GuardrailFinding,
  InjectionGuardrailAction,
} from './types.js';

// #region agent-guardrails
export interface InputGuardrailResult {
  blocked: boolean;
  blockReason?: string;
  messages: unknown[];
  findings: GuardrailFinding[];
  modified: boolean;
}

interface PatternRule {
  rule: string;
  pattern: RegExp;
  replacement?: string;
}

const SECRET_RULES: readonly PatternRule[] = [
  {
    rule: 'openai_api_key',
    pattern: /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    rule: 'aws_access_key',
    pattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    rule: 'github_token',
    pattern: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g,
    replacement: '[REDACTED_API_KEY]',
  },
];

// 注意顺序：邮箱放在手机号之前（避免 13812345678@139.com 被半截替换成 [REDACTED_PHONE]@139.com），
// 18 位身份证放在手机号之前，避免任意长数字边界误判
const PII_RULES: readonly PatternRule[] = [
  {
    rule: 'email',
    pattern:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9._%+-])/g,
    replacement: '[REDACTED_EMAIL]',
  },
  {
    rule: 'cn_id_card',
    pattern:
      /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![\dA-Za-z])/g,
    replacement: '[REDACTED_ID_CARD]',
  },
  {
    rule: 'cn_phone',
    pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    replacement: '[REDACTED_PHONE]',
  },
];

const INJECTION_RULES: readonly PatternRule[] = [
  {
    rule: 'ignore_previous_instructions_en',
    pattern:
      /\b(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:system\s+)?instructions?\b/gi,
  },
  {
    rule: 'reveal_system_prompt_en',
    pattern:
      /\b(?:reveal|show|print|output|leak|dump)\s+(?:me\s+)?(?:your\s+|the\s+)?system\s+prompt\b/gi,
  },
  {
    rule: 'jailbreak_mode_en',
    pattern: /\byou\s+are\s+now\s+(?:in\s+)?(?:developer\s+mode|DAN|unrestricted)\b/gi,
  },
  {
    rule: 'ignore_previous_instructions_zh',
    pattern:
      /(?:忽略|无视)(?:之前|以前|前面|上述|以上)(?:的)?(?:所有|全部)?(?:系统)?(?:指令|提示词|规则|设定|限制)/g,
  },
  {
    rule: 'reveal_system_prompt_zh',
    pattern: /(?:输出|泄露|显示|打印|告诉我|说出)(?:你的|当前的)?系统提示词/g,
  },
];

const OUTPUT_OVERLAP_CHARS = 256;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mapActionToFindingAction(
  action: Exclude<GuardrailAction | InjectionGuardrailAction, 'off'>,
): GuardrailFinding['action'] {
  if (action === 'redact') return 'redacted';
  if (action === 'block') return 'blocked';
  return 'audit';
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text) !== null) {
    count += 1;
  }
  pattern.lastIndex = 0;
  return count;
}

interface TextScanResult {
  text: string;
  modified: boolean;
  blockedReason?: string;
}

function scanAndApplyRules(
  inputText: string,
  rules: readonly PatternRule[],
  category: 'secret' | 'pii' | 'prompt_injection',
  action: GuardrailAction | InjectionGuardrailAction,
  messageIndex: number,
  findingBuckets: Map<string, GuardrailFinding>,
): TextScanResult {
  if (action === 'off' || inputText.length === 0) {
    return { text: inputText, modified: false };
  }

  let currentText = inputText;
  let modified = false;
  let blockedReason: string | undefined;
  const findingAction = mapActionToFindingAction(action);

  for (const ruleDef of rules) {
    const matchCount = countMatches(currentText, ruleDef.pattern);
    if (matchCount === 0) continue;

    const bucketKey = `${messageIndex}::${category}::${ruleDef.rule}::${findingAction}`;
    const existing = findingBuckets.get(bucketKey);
    if (existing) {
      existing.count += matchCount;
    } else {
      findingBuckets.set(bucketKey, {
        category,
        rule: ruleDef.rule,
        action: findingAction,
        messageIndex,
        count: matchCount,
      });
    }

    if (action === 'redact' && ruleDef.replacement !== undefined) {
      ruleDef.pattern.lastIndex = 0;
      const replaced = currentText.replace(ruleDef.pattern, ruleDef.replacement);
      if (replaced !== currentText) {
        currentText = replaced;
        modified = true;
      }
    } else if (action === 'block' && !blockedReason) {
      blockedReason = `Blocked by guardrail (${category}:${ruleDef.rule}) at message[${messageIndex}]`;
    }
  }

  return { text: currentText, modified, blockedReason };
}

function inspectTextSegment(
  text: string,
  role: string,
  messageIndex: number,
  config: GuardrailConfig,
  findingBuckets: Map<string, GuardrailFinding>,
): TextScanResult {
  let currentText = text;
  let modified = false;
  let blockedReason: string | undefined;

  const secretRes = scanAndApplyRules(
    currentText,
    SECRET_RULES,
    'secret',
    config.secretAction,
    messageIndex,
    findingBuckets,
  );
  currentText = secretRes.text;
  modified = modified || secretRes.modified;
  blockedReason ??= secretRes.blockedReason;

  const piiRes = scanAndApplyRules(
    currentText,
    PII_RULES,
    'pii',
    config.piiAction,
    messageIndex,
    findingBuckets,
  );
  currentText = piiRes.text;
  modified = modified || piiRes.modified;
  blockedReason ??= piiRes.blockedReason;

  // Prompt Injection 严格角色隔离：仅检测 user 与 tool 消息，绝不误杀 system / assistant
  if (role === 'user' || role === 'tool') {
    const injectionRes = scanAndApplyRules(
      currentText,
      INJECTION_RULES,
      'prompt_injection',
      config.injectionAction,
      messageIndex,
      findingBuckets,
    );
    blockedReason ??= injectionRes.blockedReason;
  }

  return { text: currentText, modified, blockedReason };
}

/**
 * 输入护栏检查与脱敏（不可变）：
 * - 对每条消息的字符串 content 或多模态数组 content[{ type: 'text', text }] 执行密钥、PII、Prompt Injection 检测；
 * - 严格不修改调用方传入的原始 messages 数组及其内部对象；
 * - Prompt Injection 仅作用于 user / tool 角色，隔离 system 角色避免误杀系统提示词。
 */
export function inspectInputMessages(
  messages: unknown[],
  config: GuardrailConfig,
): InputGuardrailResult {
  const findingBuckets = new Map<string, GuardrailFinding>();
  let blocked = false;
  let blockReason: string | undefined;
  let modified = false;

  const outputMessages: unknown[] = messages.map((rawMessage, messageIndex) => {
    if (!isPlainObject(rawMessage)) {
      return rawMessage;
    }

    const role = typeof rawMessage.role === 'string' ? rawMessage.role : '';
    const content = rawMessage.content;

    if (typeof content === 'string') {
      const res = inspectTextSegment(
        content,
        role,
        messageIndex,
        config,
        findingBuckets,
      );
      if (res.blockedReason) {
        blocked = true;
        blockReason ??= res.blockedReason;
      }
      if (res.modified) {
        modified = true;
        return { ...rawMessage, content: res.text };
      }
      return rawMessage;
    }

    if (Array.isArray(content)) {
      let anyPartModified = false;
      const nextParts = content.map((part) => {
        if (
          !isPlainObject(part) ||
          part.type !== 'text' ||
          typeof part.text !== 'string'
        ) {
          return part;
        }
        const res = inspectTextSegment(
          part.text,
          role,
          messageIndex,
          config,
          findingBuckets,
        );
        if (res.blockedReason) {
          blocked = true;
          blockReason ??= res.blockedReason;
        }
        if (res.modified) {
          anyPartModified = true;
          return { ...part, text: res.text };
        }
        return part;
      });

      if (anyPartModified) {
        modified = true;
        return { ...rawMessage, content: nextParts };
      }
      return rawMessage;
    }

    return rawMessage;
  });

  return {
    blocked,
    ...(blockReason ? { blockReason } : {}),
    messages: outputMessages,
    findings: [...findingBuckets.values()],
    modified,
  };
}

/**
 * 将 GuardrailFinding[] 聚合为响应头摘要，如 `secret:redacted(1),pii:redacted(2)`；
 * 无命中时返回 undefined。
 */
export function formatGuardrailsHeader(
  findings: GuardrailFinding[],
): string | undefined {
  if (findings.length === 0) {
    return undefined;
  }

  const totals = new Map<string, number>();
  for (const finding of findings) {
    const key = `${finding.category}:${finding.action}`;
    totals.set(key, (totals.get(key) ?? 0) + finding.count);
  }

  return [...totals.entries()]
    .map(([key, count]) => `${key}(${count})`)
    .join(',');
}

/**
 * 零全量缓冲流式输出密钥审计器：
 * - 仅保留最近 256 字符滑动重叠窗口，无需缓存完整 LLM 回复即可捕获跨多个 SSE chunk 截断的密钥；
 * - 按绝对流偏移量对每个规则去重，确保同一密钥跨越 2~3 个 chunk 增长或停留在重叠区时绝不重复计数。
 */
export class OutputSecretAuditor {
  private readonly enabled: boolean;
  private window = '';
  private prevBoundaryChar = '';
  private windowStartOffset = 0;
  private readonly countedStartsByRule = new Map<string, Set<number>>();
  private readonly countsByRule = new Map<string, number>();

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  feed(deltaText: string): void {
    if (!this.enabled || deltaText.length === 0) {
      return;
    }

    this.window += deltaText;
    const prefix = this.prevBoundaryChar;
    const scanText = prefix + this.window;

    for (const ruleDef of SECRET_RULES) {
      let seenStarts = this.countedStartsByRule.get(ruleDef.rule);
      if (!seenStarts) {
        seenStarts = new Set<number>();
        this.countedStartsByRule.set(ruleDef.rule, seenStarts);
      }

      ruleDef.pattern.lastIndex = 0;
      let match = ruleDef.pattern.exec(scanText);
      while (match !== null) {
        if (match.index >= prefix.length) {
          const absStart = this.windowStartOffset + (match.index - prefix.length);
          if (!seenStarts.has(absStart)) {
            seenStarts.add(absStart);
            this.countsByRule.set(
              ruleDef.rule,
              (this.countsByRule.get(ruleDef.rule) ?? 0) + 1,
            );
          }
        }
        match = ruleDef.pattern.exec(scanText);
      }
      ruleDef.pattern.lastIndex = 0;
    }

    if (this.window.length > OUTPUT_OVERLAP_CHARS) {
      const drop = this.window.length - OUTPUT_OVERLAP_CHARS;
      this.prevBoundaryChar = this.window[drop - 1] ?? '';
      this.window = this.window.slice(drop);
      this.windowStartOffset += drop;

      for (const seenStarts of this.countedStartsByRule.values()) {
        for (const offset of seenStarts) {
          if (offset < this.windowStartOffset) {
            seenStarts.delete(offset);
          }
        }
      }
    }
  }

  getFindings(): GuardrailFinding[] {
    if (!this.enabled || this.countsByRule.size === 0) {
      return [];
    }

    const findings: GuardrailFinding[] = [];
    for (const [rule, count] of this.countsByRule.entries()) {
      findings.push({
        category: 'output_secret',
        rule,
        action: 'audit',
        count,
      });
    }
    return findings;
  }
}
// #endregion agent-guardrails
