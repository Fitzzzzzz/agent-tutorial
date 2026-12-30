import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  CreateKeyInput,
  VirtualKeyPublicView,
  VirtualKeyRecord,
} from './types.js';

export type AuthResult =
  | { ok: true; key: VirtualKeyPublicView }
  | {
      ok: false;
      reason: 'missing_key' | 'invalid_key' | 'revoked_key' | 'expired_key';
      message: string;
    };

export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!trimmed) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  return match ? match[1] : null;
}

export function verifyAdminKey(
  provided: string | null | undefined,
  expectedAdminKey: string,
): boolean {
  if (!provided || !expectedAdminKey) return false;
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = createHash('sha256')
    .update(expectedAdminKey, 'utf8')
    .digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function generateVirtualKey(): string {
  const prefixHex = randomBytes(4).toString('hex');
  const secretHex = randomBytes(16).toString('hex');
  return `gw-${prefixHex}-${secretHex}`;
}

function computeKeyPrefix(rawKey: string): string {
  if (rawKey.length > 14) {
    return `${rawKey.slice(0, 11)}...`;
  }
  const visibleLen = Math.max(1, Math.floor(rawKey.length / 2));
  return `${rawKey.slice(0, visibleLen)}...`;
}

function toPublicView(record: VirtualKeyRecord): VirtualKeyPublicView {
  const { keyHash: _omitted, allowedModels, ...rest } = record;
  return {
    ...rest,
    ...(allowedModels !== undefined ? { allowedModels: [...allowedModels] } : {}),
  };
}

// #region virtual-key-auth
/**
 * 虚拟 API Key 鉴权与模型访问控制（ACL）存储：
 * - 签发（issueKey）时返回一次性明文 `gw-<8-hex>-<32-hex>`，服务端仅保存 SHA-256 哈希与脱敏前缀
 * - 认证（authenticate）校验 Bearer Key 存在性、哈希匹配、吊销状态与过期时间
 * - 授权（authorizeModel）按 allowedModels 白名单（空或 `['*']` 表示放行所有模型）校验请求模型或解析别名
 */
export class VirtualKeyStore {
  private readonly nowFn: () => number;
  private readonly byId = new Map<string, VirtualKeyRecord>();
  private readonly byHash = new Map<string, VirtualKeyRecord>();

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  issueKey(input: CreateKeyInput): { key: VirtualKeyPublicView; rawKey: string } {
    const id = input.id?.trim() || `key_${randomBytes(6).toString('hex')}`;
    if (this.byId.has(id)) {
      throw new Error(`Virtual key id "${id}" already exists`);
    }

    const rawKey = input.rawKey !== undefined ? input.rawKey.trim() : generateVirtualKey();
    if (!rawKey) {
      throw new Error('Virtual key rawKey must be a non-empty string');
    }

    const keyHash = hashApiKey(rawKey);
    if (this.byHash.has(keyHash)) {
      throw new Error('Duplicate virtual API key: a key with the same secret already exists');
    }

    if (input.expiresAt !== undefined && Number.isNaN(Date.parse(input.expiresAt))) {
      throw new Error(`Invalid expiresAt timestamp: "${input.expiresAt}"`);
    }

    const record: VirtualKeyRecord = {
      id,
      tenantId: input.tenantId,
      name: input.name,
      keyHash,
      keyPrefix: computeKeyPrefix(rawKey),
      enabled: true,
      ...(input.allowedModels !== undefined
        ? { allowedModels: [...input.allowedModels] }
        : {}),
      rpmLimit: input.rpmLimit,
      tpmLimit: input.tpmLimit,
      budgetUsd: input.budgetUsd,
      createdAt: new Date(this.nowFn()).toISOString(),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };

    this.byId.set(record.id, record);
    this.byHash.set(record.keyHash, record);

    return {
      key: toPublicView(record),
      rawKey,
    };
  }

  authenticate(authHeader: string | undefined): AuthResult {
    if (!authHeader || !authHeader.trim()) {
      return {
        ok: false,
        reason: 'missing_key',
        message: 'Missing Authorization header',
      };
    }

    const trimmed = authHeader.trim();
    if (/^Bearer\s*$/i.test(trimmed)) {
      return {
        ok: false,
        reason: 'missing_key',
        message: 'Missing Bearer token in Authorization header',
      };
    }

    const token = extractBearerToken(trimmed);
    if (!token) {
      return {
        ok: false,
        reason: 'invalid_key',
        message: 'Authorization header must use a valid Bearer token',
      };
    }

    const record = this.byHash.get(hashApiKey(token));
    if (!record) {
      return {
        ok: false,
        reason: 'invalid_key',
        message: 'Invalid virtual API key',
      };
    }

    if (!record.enabled || record.revokedAt !== undefined) {
      return {
        ok: false,
        reason: 'revoked_key',
        message: `Virtual API key "${record.id}" has been revoked`,
      };
    }

    if (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= this.nowFn()) {
      return {
        ok: false,
        reason: 'expired_key',
        message: `Virtual API key "${record.id}" has expired`,
      };
    }

    return {
      ok: true,
      key: toPublicView(record),
    };
  }

  authorizeModel(
    key: VirtualKeyPublicView,
    requestedModel: string,
    resolvedAlias: string,
  ): boolean {
    if (!key.allowedModels || key.allowedModels.length === 0) {
      return true;
    }
    if (key.allowedModels.includes('*')) {
      return true;
    }
    return (
      key.allowedModels.includes(requestedModel) ||
      key.allowedModels.includes(resolvedAlias)
    );
  }

  revokeKey(id: string): VirtualKeyPublicView | null {
    const record = this.byId.get(id);
    if (!record) return null;
    if (record.enabled && record.revokedAt === undefined) {
      record.enabled = false;
      record.revokedAt = new Date(this.nowFn()).toISOString();
    }
    return toPublicView(record);
  }

  getKeyById(id: string): VirtualKeyPublicView | null {
    const record = this.byId.get(id);
    return record ? toPublicView(record) : null;
  }

  listKeys(): VirtualKeyPublicView[] {
    return Array.from(this.byId.values(), (record) => toPublicView(record));
  }

  activeCount(): number {
    const now = this.nowFn();
    let count = 0;
    for (const record of this.byId.values()) {
      if (!record.enabled || record.revokedAt !== undefined) continue;
      if (record.expiresAt !== undefined && Date.parse(record.expiresAt) <= now) continue;
      count += 1;
    }
    return count;
  }
}
// #endregion virtual-key-auth
