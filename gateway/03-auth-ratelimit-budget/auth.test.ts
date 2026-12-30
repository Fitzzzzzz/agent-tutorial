import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VirtualKeyStore,
  extractBearerToken,
  hashApiKey,
  verifyAdminKey,
} from './auth.js';

function createClock(initialMs = 1_750_000_000_000) {
  let now = initialMs;
  return {
    nowFn: () => now,
    advance(ms: number) {
      now += ms;
    },
    current() {
      return now;
    },
  };
}

test('issueKey generates gw-<8-hex>-<32-hex> key, stores only SHA-256 hash, and never leaks secrets in public views', () => {
  const clock = createClock();
  const store = new VirtualKeyStore(clock.nowFn);

  const { key, rawKey } = store.issueKey({
    tenantId: 'team-alpha',
    name: 'prod-agent',
    allowedModels: ['agent-local', 'agent-cloud'],
    rpmLimit: 60,
    tpmLimit: 100_000,
    budgetUsd: 25,
  });

  assert.match(rawKey, /^gw-[0-9a-f]{8}-[0-9a-f]{32}$/);
  assert.equal(key.tenantId, 'team-alpha');
  assert.equal(key.name, 'prod-agent');
  assert.equal(key.enabled, true);
  assert.equal(key.rpmLimit, 60);
  assert.equal(key.tpmLimit, 100_000);
  assert.equal(key.budgetUsd, 25);
  assert.equal(key.createdAt, new Date(clock.current()).toISOString());
  assert.ok(key.keyPrefix.startsWith(rawKey.slice(0, 11)));
  assert.notEqual(key.keyPrefix, rawKey);
  assert.ok(!key.keyPrefix.includes(rawKey.slice(12)));

  // Public views must NEVER expose keyHash or rawKey
  const keyHash = hashApiKey(rawKey);
  assert.match(keyHash, /^[0-9a-f]{64}$/);
  assert.equal('keyHash' in key, false);
  assert.equal('rawKey' in key, false);

  const listed = store.listKeys();
  assert.equal(listed.length, 1);
  assert.equal('keyHash' in listed[0], false);
  assert.equal('rawKey' in listed[0], false);
  assert.equal(JSON.stringify(listed).includes(rawKey), false);
  assert.equal(JSON.stringify(listed).includes(keyHash), false);

  const fetched = store.getKeyById(key.id);
  assert.ok(fetched);
  assert.equal('keyHash' in fetched, false);
  assert.equal('rawKey' in fetched, false);
  assert.equal(JSON.stringify(fetched).includes(rawKey), false);
  assert.equal(JSON.stringify(fetched).includes(keyHash), false);

  // Mutating returned allowedModels must not mutate internal store state
  fetched.allowedModels?.push('unauthorized-model');
  const fetchedAgain = store.getKeyById(key.id);
  assert.deepEqual(fetchedAgain?.allowedModels, ['agent-local', 'agent-cloud']);
});

test('issueKey honors explicit id and rawKey for deterministic bootstrap/testing and rejects duplicates', () => {
  const store = new VirtualKeyStore();

  const { key, rawKey } = store.issueKey({
    id: 'key-dev-1',
    tenantId: 'team-dev',
    name: 'dev-bootstrap',
    rpmLimit: 30,
    tpmLimit: 20_000,
    budgetUsd: 5,
    rawKey: 'gw-deadbeef-0123456789abcdef0123456789abcdef',
  });

  assert.equal(key.id, 'key-dev-1');
  assert.equal(rawKey, 'gw-deadbeef-0123456789abcdef0123456789abcdef');
  assert.equal(store.activeCount(), 1);

  // Duplicate rawKey throws descriptive Error
  assert.throws(
    () =>
      store.issueKey({
        id: 'key-dev-2',
        tenantId: 'team-dev',
        name: 'dup-raw-key',
        rpmLimit: 30,
        tpmLimit: 20_000,
        budgetUsd: 5,
        rawKey: 'gw-deadbeef-0123456789abcdef0123456789abcdef',
      }),
    /already exists|duplicate/i,
  );

  // Duplicate id throws descriptive Error
  assert.throws(
    () =>
      store.issueKey({
        id: 'key-dev-1',
        tenantId: 'team-dev',
        name: 'dup-id',
        rpmLimit: 30,
        tpmLimit: 20_000,
        budgetUsd: 5,
      }),
    /already exists|duplicate/i,
  );
});

test('extractBearerToken parses valid Bearer headers and rejects missing/malformed headers', () => {
  assert.equal(extractBearerToken(undefined), null);
  assert.equal(extractBearerToken(''), null);
  assert.equal(extractBearerToken('   '), null);
  assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), null);
  assert.equal(extractBearerToken('Bearer'), null);
  assert.equal(extractBearerToken('Bearer   '), null);
  assert.equal(extractBearerToken('Bearer token with spaces'), null);
  assert.equal(extractBearerToken('Bearer gw-12345678-abcdef'), 'gw-12345678-abcdef');
  assert.equal(extractBearerToken('bearer   gw-12345678-abcdef  '), 'gw-12345678-abcdef');
});

test('authenticate validates active, missing, non-Bearer, unknown, revoked, and expired keys', () => {
  const clock = createClock(1_750_000_000_000);
  const store = new VirtualKeyStore(clock.nowFn);

  const active = store.issueKey({
    id: 'k-active',
    tenantId: 'team-a',
    name: 'active',
    rpmLimit: 60,
    tpmLimit: 50_000,
    budgetUsd: 10,
  });

  const expiring = store.issueKey({
    id: 'k-expiring',
    tenantId: 'team-b',
    name: 'expiring',
    rpmLimit: 60,
    tpmLimit: 50_000,
    budgetUsd: null,
    expiresAt: new Date(clock.current() + 10_000).toISOString(),
  });

  // Valid key
  const okRes = store.authenticate(`Bearer ${active.rawKey}`);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.key.id, 'k-active');
    assert.equal(okRes.key.tenantId, 'team-a');
    assert.equal('keyHash' in okRes.key, false);
  }

  // Missing header / empty Bearer
  const missing1 = store.authenticate(undefined);
  assert.equal(missing1.ok, false);
  if (!missing1.ok) assert.equal(missing1.reason, 'missing_key');

  const missing2 = store.authenticate('   ');
  assert.equal(missing2.ok, false);
  if (!missing2.ok) assert.equal(missing2.reason, 'missing_key');

  const missing3 = store.authenticate('Bearer   ');
  assert.equal(missing3.ok, false);
  if (!missing3.ok) assert.equal(missing3.reason, 'missing_key');

  // Non-Bearer header
  const nonBearer = store.authenticate('Basic abc123');
  assert.equal(nonBearer.ok, false);
  if (!nonBearer.ok) {
    assert.ok(nonBearer.reason === 'missing_key' || nonBearer.reason === 'invalid_key');
  }

  // Unknown key
  const unknown = store.authenticate('Bearer gw-00000000-ffffffffffffffffffffffffffffffff');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.reason, 'invalid_key');

  // Expiring key is valid before expiresAt
  assert.equal(store.activeCount(), 2);
  const beforeExpiry = store.authenticate(`Bearer ${expiring.rawKey}`);
  assert.equal(beforeExpiry.ok, true);

  // At exact expiresAt (expiresAt <= nowFn()), key is expired
  clock.advance(10_000);
  const atExpiry = store.authenticate(`Bearer ${expiring.rawKey}`);
  assert.equal(atExpiry.ok, false);
  if (!atExpiry.ok) assert.equal(atExpiry.reason, 'expired_key');
  assert.equal(store.activeCount(), 1);

  // Revoked key returns revoked_key immediately
  const revokedView = store.revokeKey('k-active');
  assert.ok(revokedView);
  assert.equal(revokedView.enabled, false);
  assert.equal(revokedView.revokedAt, new Date(clock.current()).toISOString());
  assert.equal(store.activeCount(), 0);

  const afterRevoke = store.authenticate(`Bearer ${active.rawKey}`);
  assert.equal(afterRevoke.ok, false);
  if (!afterRevoke.ok) assert.equal(afterRevoke.reason, 'revoked_key');
});

test('revokeKey is idempotent and returns null for unknown ID', () => {
  const clock = createClock(1_750_000_000_000);
  const store = new VirtualKeyStore(clock.nowFn);

  assert.equal(store.revokeKey('non-existent'), null);

  const { key } = store.issueKey({
    id: 'k-1',
    tenantId: 'team-a',
    name: 'revocable',
    rpmLimit: 10,
    tpmLimit: 1000,
    budgetUsd: 1,
  });

  const first = store.revokeKey(key.id);
  assert.ok(first);
  assert.equal(first.enabled, false);
  const firstRevokedAt = first.revokedAt;
  assert.ok(firstRevokedAt);

  // Advancing clock and revoking again keeps original revokedAt
  clock.advance(5_000);
  const second = store.revokeKey(key.id);
  assert.ok(second);
  assert.equal(second.enabled, false);
  assert.equal(second.revokedAt, firstRevokedAt);
});

test('authorizeModel enforces wildcard, empty/undefined allow-all, and strict model/alias ACL', () => {
  const store = new VirtualKeyStore();

  const unrestrictedUndefined = store.issueKey({
    tenantId: 't1',
    name: 'unrestricted-undef',
    rpmLimit: 60,
    tpmLimit: 10_000,
    budgetUsd: null,
  }).key;

  const unrestrictedEmpty = store.issueKey({
    tenantId: 't1',
    name: 'unrestricted-empty',
    allowedModels: [],
    rpmLimit: 60,
    tpmLimit: 10_000,
    budgetUsd: null,
  }).key;

  const unrestrictedStar = store.issueKey({
    tenantId: 't1',
    name: 'unrestricted-star',
    allowedModels: ['*'],
    rpmLimit: 60,
    tpmLimit: 10_000,
    budgetUsd: null,
  }).key;

  const localOnly = store.issueKey({
    tenantId: 't2',
    name: 'local-only',
    allowedModels: ['agent-local'],
    rpmLimit: 60,
    tpmLimit: 10_000,
    budgetUsd: 5,
  }).key;

  for (const key of [unrestrictedUndefined, unrestrictedEmpty, unrestrictedStar]) {
    assert.equal(store.authorizeModel(key, 'agent-local', 'agent-local'), true);
    assert.equal(store.authorizeModel(key, 'agent-cloud', 'agent-cloud'), true);
    assert.equal(store.authorizeModel(key, 'gpt-4o', 'agent-default'), true);
  }

  // Restricted key allows via requestedModel OR resolvedAlias
  assert.equal(store.authorizeModel(localOnly, 'agent-local', 'agent-local'), true);
  assert.equal(store.authorizeModel(localOnly, 'agent-local', 'fallback-alias'), true);
  assert.equal(store.authorizeModel(localOnly, 'qwen2.5-7b', 'agent-local'), true);

  // Denies models outside ACL
  assert.equal(store.authorizeModel(localOnly, 'agent-cloud', 'agent-cloud'), false);
  assert.equal(store.authorizeModel(localOnly, 'gpt-4o', 'agent-default'), false);
});

test('verifyAdminKey uses constant-time comparison and handles arbitrary lengths safely', () => {
  const expected = 'admin-super-secret-key-2026';

  assert.equal(verifyAdminKey(expected, expected), true);
  assert.equal(verifyAdminKey('admin-super-secret-key-2025', expected), false);
  assert.equal(verifyAdminKey('short', expected), false);
  assert.equal(verifyAdminKey('a'.repeat(500), expected), false);
  assert.equal(verifyAdminKey('', expected), false);
  assert.equal(verifyAdminKey(null, expected), false);
  assert.equal(verifyAdminKey(undefined, expected), false);
  assert.equal(verifyAdminKey(expected, ''), false);
});
