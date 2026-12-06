import test from 'node:test';
import assert from 'node:assert/strict';
import { rankAccounts, failurePolicy, MANUAL_FAILURE } from '../src/pool.js';
import { setup, credential, request, sse, fixture } from './helpers.mjs';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';

test('pool ranking filters missing vs omitting catalogs, cooldowns, and orders by 9-level upstream priority', () => {
  const now = Date.UTC(2026, 11, 6, 0, 0, 0);
  const rows = ['a', 'b', 'c'].map((id) => ({ id, state: 'ready', region: 'cn', expiresAtMs: 1000 }));
  const catalogs = new Map([
    ['a', { models: [{ id: 'fixture' }] }],
    ['b', { models: [{ id: 'fixture' }] }],
    // 'c' has missing catalog (unrefreshed backup) -> still allowed!
  ]);
  const pool = { mode: 'auto', memberAccountIds: ['a', 'b', 'c'], priority: { a: 0, b: 2, c: 1 } };
  assert.deepEqual(rankAccounts(rows, { pool, catalogs, model: 'fixture', now }), ['a', 'c', 'b']);

  // Catalog explicitly omitting 'fixture' excludes the account.
  const omittingCatalogs = new Map([...catalogs, ['c', { models: [{ id: 'other' }] }]]);
  assert.deepEqual(rankAccounts(rows, { pool, catalogs: omittingCatalogs, model: 'fixture', now }), ['a', 'b']);

  // Fresh total balance orders higher first when none are at-risk.
  assert.deepEqual(rankAccounts(rows, {
    pool,
    catalogs,
    model: 'fixture',
    now,
    health: new Map([['b', { state: 'known', stale: false, total: 5 }]]),
  }), ['b', 'a', 'c']);

  // Account-scoped, account-model-scoped, and model-busy cooldowns.
  assert.deepEqual(rankAccounts(rows, {
    pool, catalogs, model: 'fixture', now: 0,
    cooldowns: new Map([['*\0fixture', { retryAt: 100 }]]),
  }), []);
  assert.deepEqual(rankAccounts(rows, {
    pool, catalogs, model: 'fixture', now: 0,
    cooldowns: new Map([['a\0*', { retryAt: 100 }], ['b\0fixture', { retryAt: 100 }]]),
  }), ['c']);

  // 9-level sorting: at-risk first, earliest deadline, incumbent tie-break, largest at-risk amount, highest total, freshest token, id.
  const r2 = [
    { id: 'acc-1', state: 'ready', region: 'cn', expiresAtMs: 2000 },
    { id: 'acc-2', state: 'ready', region: 'cn', expiresAtMs: 3000 },
    { id: 'acc-3', state: 'ready', region: 'cn', expiresAtMs: 4000 },
    { id: 'acc-4', state: 'ready', region: 'cn', expiresAtMs: 1000 },
  ];
  const p2 = { mode: 'auto', memberAccountIds: r2.map((r) => r.id) };
  const c2 = new Map(r2.map((r) => [r.id, { models: [{ id: 'fixture' }] }]));
  const h2 = new Map([
    ['acc-1', { state: 'known', stale: false, total: 500, expiringSoon: 0, resettingSoon: 0 }],
    ['acc-2', { state: 'known', stale: false, total: 100, expiringSoon: 10, nearestExpiryMs: now + 3600_000 }],
    ['acc-3', { state: 'known', stale: false, total: 100, expiringSoon: 20, nearestExpiryMs: now + 3600_000 }],
    ['acc-4', { state: 'known', stale: false, total: 50, resettingSoon: 30, nearestResetMs: now + 1800_000 }],
  ]);
  // acc-4 has earliest deadline (1800s), then acc-2 wins tie on 3600s over acc-3 because acc-2 is incumbent, then acc-1 (not at risk).
  assert.deepEqual(rankAccounts(r2, {
    pool: p2, catalogs: c2, health: h2, model: 'fixture', now, lastSuccessfulAccountId: 'acc-2',
  }), ['acc-4', 'acc-2', 'acc-3', 'acc-1']);

  // Failure policy checks.
  assert.equal(MANUAL_FAILURE.softRate, 'auto');
  for (const kind of ['quota', 'account-rate', 'soft-rate', 'auth-invalid', 'account-restricted', 'model-unavailable', 'gateway-auth', 'server', 'network']) {
    assert.equal(failurePolicy({ mode: 'auto' }, kind), 'auto');
  }
  for (const kind of ['invalid-request', 'content-reject', 'channel-reject', 'model-busy', 'model-queue']) {
    assert.equal(failurePolicy({ mode: 'auto' }, kind), 'stop');
  }
  assert.equal(failurePolicy({ mode: 'manual' }, 'quota'), 'auto');
  assert.equal(failurePolicy({ mode: 'manual' }, 'soft-rate'), 'auto');
  assert.equal(failurePolicy({ mode: 'manual' }, 'auth-invalid'), 'stop');
  assert.equal(failurePolicy({ mode: 'manual', manualFailure: { modelBusy: 'wait' } }, 'model-busy'), 'wait');
});
async function poolSetup(t, response, mode = 'manual', count = 2) {
  const sends = [], waits = [];
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/refresh')) return new Response('{}', { status: 401 });
    sends.push({ bearer: init.headers.Authorization, model: JSON.parse(init.body).model });
    return response(init, sends.length);
  });
  const ids = [env.account.id];
  for (let i = 1; i < count; i++) {
    const account = await env.runtime.accounts.save(credential(String.fromCharCode(97 + i)), 'Fixture ' + i); ids.push(account.id);
    env.runtime.catalogs.set(account.id, structuredClone({ ...env.runtime.catalogs.get(ids[0]), accountId: account.id }));
  }
  env.setEntry({ ...env.entry(), options: { ...env.entry().options, pool: { mode, memberAccountIds: ids, manualAccountId: ids[0] } } });
  env.runtime.pause = async (ms, signal) => { assert.ok(!signal.aborted); waits.push(ms); };
  return { ...env, sends, waits, ids };
}
test('manual quota fallback changes only the request lease, preserves model/preference, and respects two-second spacing', async (t) => {
  const env = await poolSetup(t, async (init) => init.headers.Authorization === 'Bearer fixture-access-a'
    ? new Response('{}', { status: 402 }) : sse(await fixture('text.sse')));
  const result = await env.client.respond(request);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(env.sends.map((row) => row.bearer), ['Bearer fixture-access-a', 'Bearer fixture-access-b']);
  assert.ok(env.sends.every((row) => row.model === 'fixture-model'));
  assert.equal(env.runtime.lastSuccessfulAccountId, env.ids[1]);
  assert.equal(env.entry().options.pool.manualAccountId, env.ids[0]);
  assert.deepEqual(env.waits, [2000]);
  assert.deepEqual(env.runtime.attemptAudit.map((row) => row.accountId), env.ids);
  await env.client.respond(request);
  assert.equal(env.sends[2].bearer, 'Bearer fixture-access-b', 'cached quota failure should avoid another futile primary send');
});
for (const kind of ['busy', 'committed', 'diagnostic']) test('pool never rotates for ' + kind, async (t) => {
  const env = await poolSetup(t, async () => kind === 'committed'
    ? sse('data: {"choices":[{"delta":{"content":"visible"}}]}\n\ndata: {"code":14018}\n\n')
    : new Response(kind === 'busy' ? '{"code":14003}' : '{}', { status: kind === 'diagnostic' ? 402 : 429 }), 'auto');
  await assert.rejects(() => env.client.respond(request, { diagnostic: kind === 'diagnostic' }));
  assert.equal(env.sends.length, 1); assert.deepEqual(env.waits, []);
});
test('attempt budget covers every pool member + 2 and policy forbids model-busy rotation', async (t) => {
  const env = await poolSetup(t, async () => new Response('{}', { status: 402 }), 'auto', 4);
  await assert.rejects(() => env.client.respond(request), { kind: 'quota' });
  assert.equal(env.sends.length, 4);
  assert.equal(env.runtime.accounts.rows.length, 4);
  assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({ ...env.entry(), options: { ...env.entry().options,
    pool: { ...env.entry().options.pool, manualFailure: { modelBusy: 'auto' } } } }));
});
