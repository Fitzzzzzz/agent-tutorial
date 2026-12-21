import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export type PermissionAction = 'auto' | 'ask' | 'deny';

export interface PolicyDecision {
  action: PermissionAction;
  reason: string;
  rule?: string;
}

export interface SafePathResult {
  absolutePath: string;
  relativePath: string;
}

// #region safe-path
function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const MAX_SYMLINK_HOPS = 40;

async function resolveRealTargetPath(targetPath: string): Promise<string> {
  // 逐级向上寻找最近的已存在祖先路径，防止新建嵌套路径或悬空符号链接逃逸
  let probe = targetPath;
  const pendingSegments: string[] = [];
  let symlinkHops = 0;

  while (true) {
    try {
      const realExisting = await fs.realpath(probe);
      return pendingSegments.length > 0
        ? path.join(realExisting, ...pendingSegments.reverse())
        : realExisting;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;

      // 悬空符号链接在 fs.realpath 中同样返回 ENOENT，必须显式追踪其真实指向
      const stat = await fs.lstat(probe).catch(() => null);
      if (stat?.isSymbolicLink()) {
        symlinkHops += 1;
        if (symlinkHops > MAX_SYMLINK_HOPS) {
          throw new Error(`符号链接层级过深或存在循环："${targetPath}"`);
        }
        const linkTarget = await fs.readlink(probe);
        const realParent = await fs.realpath(path.dirname(probe));
        probe = path.resolve(realParent, linkTarget);
        continue;
      }

      const parent = path.dirname(probe);
      if (parent === probe) {
        return pendingSegments.length > 0
          ? path.join(probe, ...pendingSegments.reverse())
          : probe;
      }
      pendingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Workspace 路径沙箱校验：
 * 1. 使用 path.relative 校验边界，杜绝 /work/app 与 /work/app-secret 的前缀碰撞漏洞
 * 2. 通过 fs.realpath 展开符号链接，杜绝目录内软链接指向工作区外敏感文件
 */
export async function resolveSafePath(
  workspaceRoot: string,
  targetPath: string,
): Promise<SafePathResult> {
  const realRoot = await fs.realpath(workspaceRoot);
  const lexicalTarget = path.resolve(realRoot, targetPath);

  if (!isWithinRoot(realRoot, lexicalTarget)) {
    throw new Error(`路径越界：拒绝访问工作区外的路径 "${targetPath}"`);
  }

  const realTarget = await resolveRealTargetPath(lexicalTarget);
  if (!isWithinRoot(realRoot, realTarget)) {
    throw new Error(`符号链接越界：目标 "${targetPath}" 解析后指向工作区外`);
  }

  return {
    absolutePath: realTarget,
    relativePath: path.relative(realRoot, realTarget) || '.',
  };
}
// #endregion safe-path

// #region policy-engine
interface DenyRule {
  id: string;
  description: string;
  pattern: RegExp;
}

const DANGEROUS_COMMAND_RULES: DenyRule[] = [
  {
    id: 'deny-rm-rf',
    description: '禁止执行递归强制删除命令 (rm -rf)',
    pattern: /\brm\b(?=[^\n;|&]*\s(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)\b)(?=[^\n;|&]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b)/i,
  },
  {
    id: 'deny-privilege-or-disk',
    description: '禁止提权或底层磁盘/权限破坏命令 (sudo / mkfs / dd / chmod 777 / chown -R)',
    pattern: /\b(?:sudo\b|mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=|chmod\s+(?:-[a-zA-Z]+\s+)*777\b|chown\s+-[a-zA-Z]*R\b)/i,
  },
  {
    id: 'deny-pipe-to-shell',
    description: '禁止下载远程脚本并直接管道交给 Shell 执行',
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
  },
  {
    id: 'deny-git-destructive',
    description: '禁止高危 Git 历史覆盖命令 (git push --force / git reset --hard)',
    pattern: /\bgit\s+(?:push\b[^\n;|&]*\s(?:--force\b|-f\b)|reset\s+--hard\b)/i,
  },
];

export function checkSensitivePath(workspaceRoot: string, rawPath: string): PolicyDecision | null {
  const normalized = path.resolve(workspaceRoot, rawPath);
  const rel = path.relative(workspaceRoot, normalized);
  const segments = rel.split(path.sep).filter(Boolean);

  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') {
      return {
        action: 'deny',
        rule: 'deny-git-internal',
        reason: `敏感路径拦截：禁止访问 .git 内部元数据 ("${rawPath}")`,
      };
    }
    if (lower === '.env' || (lower.startsWith('.env.') && lower !== '.env.example')) {
      return {
        action: 'deny',
        rule: 'deny-env-secret',
        reason: `敏感路径拦截：禁止读写密钥配置文件 "${seg}"（仅允许 .env.example）`,
      };
    }
  }

  return null;
}

/**
 * 分级安全策略引擎（优先级从高到低）：
 * 1. Hard Deny（高危命令 / 敏感路径）—— 不可被会话放行覆盖
 * 2. Session Grant（本会话用户已确认始终放行的工具）
 * 3. Tool Default（工具自身声明的 auto / ask / deny）
 */
export class PolicyEngine {
  private readonly sessionAllowedTools = new Set<string>();

  constructor(private readonly workspaceRoot: string) {}

  evaluate(
    toolName: string,
    defaultPermission: PermissionAction,
    args: Record<string, unknown>,
  ): PolicyDecision {
    // 1. 最高优先级：硬拒绝规则（不可被会话放行覆盖）
    if (toolName === 'run_command' && typeof args.command === 'string') {
      for (const rule of DANGEROUS_COMMAND_RULES) {
        if (rule.pattern.test(args.command)) {
          return {
            action: 'deny',
            rule: rule.id,
            reason: `高危命令拦截：${rule.description}`,
          };
        }
      }
    }

    const pathArg =
      typeof args.filePath === 'string'
        ? args.filePath
        : typeof args.dirPath === 'string'
          ? args.dirPath
          : undefined;
    if (pathArg) {
      const sensitive = checkSensitivePath(this.workspaceRoot, pathArg);
      if (sensitive) return sensitive;
    }

    // 2. 次优先级：本会话已授权放行的工具
    if (this.sessionAllowedTools.has(toolName)) {
      return {
        action: 'auto',
        rule: 'session-grant',
        reason: `工具 ${toolName} 已在本会话放行`,
      };
    }

    // 3. 兜底：工具默认安全策略
    return {
      action: defaultPermission,
      rule: 'tool-default',
      reason:
        defaultPermission === 'ask'
          ? `工具 ${toolName} 具备写操作或副作用，需要人工确认`
          : defaultPermission === 'deny'
            ? `工具 ${toolName} 默认禁止执行`
            : `只读工具 ${toolName} 自动放行`,
    };
  }

  allowForSession(toolName: string): void {
    this.sessionAllowedTools.add(toolName);
  }

  listSessionGrants(): string[] {
    return Array.from(this.sessionAllowedTools).sort();
  }

  resetSessionGrants(): void {
    this.sessionAllowedTools.clear();
  }
}
// #endregion policy-engine
