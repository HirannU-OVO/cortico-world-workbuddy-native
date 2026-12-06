import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkBuddyError } from '../src/errors.js';
import { PRE_REFRESH_WINDOW_MS, needsPreRefresh } from '../src/accounts.js';
import { setup, credential } from './helpers.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
for (const fails of [false, true]) test('late refresh ' + (fails ? 'failure' : 'success') + ' cannot replace or invalidate a newer login/import credential', async (t) => {
  const env = await setup(t), store = env.runtime.accounts, gate = deferred();
  const lease = store.credential(env.account.id);
  const refresh = store.refresh(env.account.id, lease, () => gate.promise, () => true);
  await store.save({ ...credential(), accessToken: 'fixture-new-login', refreshToken: 'fixture-new-login-refresh' }, 'Fresh login');
  assert.equal(store.credential(env.account.id).version, 2);
  if (fails) gate.reject(new WorkBuddyError('auth-invalid'));
  else gate.resolve({ accessToken: 'fixture-old-refresh', refreshToken: 'fixture-old-refresh-rotated' });
  const result = await refresh;
  assert.equal(result.version, 2);
  assert.equal(result.credential.accessToken, 'fixture-new-login');
  assert.equal(store.snapshot()[0].state, 'ready');
  const disk = await store.vault.read(env.account.id);
  assert.equal(disk.version, 2);
  assert.equal(disk.credential.accessToken, 'fixture-new-login');
  assert.equal(store.markInvalid(env.account.id, lease.version), false);
  assert.equal(store.snapshot()[0].state, 'ready');
});
test('all refresh commits join the same write queue, preserve device identity and advance versions monotonically', async (t) => {
  const env = await setup(t), store = env.runtime.accounts;
  const first = store.credential(env.account.id);
  const result = await store.refresh(env.account.id, first, async () => ({ accessToken: 'fixture-refreshed' }), () => true);
  assert.equal(result.version, 2);
  assert.equal(result.credential.deviceSalt, first.credential.deviceSalt);
  assert.equal((await store.vault.read(env.account.id)).version, 2);
  assert.equal(store.markInvalid(env.account.id, 1), false);
  assert.equal(store.markInvalid(env.account.id, 2), true);
});

test('snapshot exposes expiresAtMs, refreshExpiresAtMs, source, nickname, enterpriseId, region without leaking secrets', async (t) => {
  const env = await setup(t), store = env.runtime.accounts;
  const saved = await store.save({
    ...credential('meta'),
    expiresAtMs: 1_900_000_000_000,
    refreshExpiresAtMs: 1_910_000_000_000,
    source: 'oauth',
    nickname: 'MetaNick',
    enterpriseId: 'ent-meta',
    uin: '99001',
  }, 'Meta Account');
  const row = store.snapshot().find((item) => item.id === saved.id);
  assert.equal(row.expiresAtMs, 1_900_000_000_000);
  assert.equal(row.refreshExpiresAtMs, 1_910_000_000_000);
  assert.equal(row.source, 'oauth');
  assert.equal(row.nickname, 'MetaNick');
  assert.equal(row.enterpriseId, 'ent-meta');
  assert.equal(row.region, 'cn');
  const dumped = JSON.stringify(row);
  assert.ok(!dumped.includes('fixture-access-meta'));
  assert.ok(!dumped.includes('fixture-refresh-meta'));
  assert.ok(!dumped.includes('fixture-user-meta'));
  assert.ok(!dumped.includes('99001'));
});

test('5-minute pre-refresh threshold and transient failure resilience preserve valid token when expiresAtMs > now + 30s', async (t) => {
  const env = await setup(t), store = env.runtime.accounts;
  assert.equal(PRE_REFRESH_WINDOW_MS, 300_000);
  const now = 1_700_000_000_000;
  assert.equal(needsPreRefresh({ expiresAtMs: now + 299_000 }, now), true);
  assert.equal(needsPreRefresh({ expiresAtMs: now + 301_000 }, now), false);

  // Within 5-min window (120s left > 30s), transient network/5xx failure falls back to existing token
  await store.save({ ...credential(), accessToken: 'fixture-still-valid', expiresAtMs: now + 120_000 }, 'Resilient');
  const lease = store.credential(env.account.id);
  const kept = await store.refresh(
    env.account.id,
    lease,
    async () => { throw new WorkBuddyError('network'); },
    () => true,
    { now: () => now },
  );
  assert.equal(kept.credential.accessToken, 'fixture-still-valid');
  assert.equal(store.snapshot()[0].state, 'ready');

  // When forced (after 401/12153) or <= 30s remaining, transient failure still propagates
  await assert.rejects(
    () => store.refresh(
      env.account.id,
      lease,
      async () => { throw new WorkBuddyError('server'); },
      () => true,
      { now: () => now, force: true },
    ),
    { kind: 'server' },
  );
  await store.save({ ...credential(), accessToken: 'fixture-near-expiry', expiresAtMs: now + 20_000 }, 'NearExpiry');
  await assert.rejects(
    () => store.refresh(
      env.account.id,
      store.credential(env.account.id),
      async () => { throw new WorkBuddyError('network'); },
      () => true,
      { now: () => now },
    ),
    { kind: 'network' },
  );
});
