import test from 'node:test';
import assert from 'node:assert/strict';
import { personalCredits, enterpriseCredits, personalPage } from '../src/credits.js';
import { WireApi } from '../src/wire.js';
import { rankAccounts } from '../src/pool.js';
import { setup, credential, jsonResponse, request, sse, fixture } from './helpers.mjs';

const row = (amount = '1.25') => ({ CapacityType: 4, CycleCapacityRemainPrecise: amount, CycleCapacitySize: 100,
  CycleEndTime: '2099-01-01T00:00:00Z' });
const envelope = (rows, extra = {}) => ({ code: 0, data: { Response: { Data: { Accounts: rows, ...extra } } } });
test('credit parser preserves fractions/unknowns, separates reset and expiry, and never infers enterprise zero', () => {
  const result = personalCredits([row(), { CapacityType: 1, CapacityRemain: 5, ExpiredTime: '2000-01-01T00:00:00Z' },
    { CapacityType: 1, CapacityRemainPrecise: '-2' }]);
  assert.equal(result.total, 1.25);
  assert.equal(result.packages[0].expiresAt, null);
  assert.ok(result.packages[0].resetsAt);
  assert.equal(personalCredits([]).total, 0);
  assert.equal(personalCredits([row()], { complete: false }).total, null);
  for (const amount of [null, 'bad', '1.2junk']) assert.throws(() => personalCredits([{ ...row(), CycleCapacityRemainPrecise: amount }]), { kind: 'protocol' });
  assert.throws(() => personalPage({ Response: { Data: {} } }, 1, 100), { kind: 'protocol' });
  assert.equal(enterpriseCredits({ Data: { limitNum: 1000, credit: 250 } }).total, 750);
  assert.throws(() => enterpriseCredits({ Data: { credit: 0 } }), { kind: 'protocol' });
});
test('production Wire credits follows pagination and uses the enterprise endpoint exclusively when identified', async () => {
  const calls = [], entry = { baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' } };
  const api = new WireApi(entry, { fetchImpl: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/get-enterprise-user-usage')) return jsonResponse({ code: 0, data: { limitNum: 50, credit: 3 } });
    const page = JSON.parse(init.body).PageNumber;
    return jsonResponse(envelope(page === 1 ? [row('1'), row('2')] : [row('3')], { TotalCount: 3, PageNumber: page }));
  } });
  assert.equal((await api.credits(credential(), undefined, { pageSize: 2 })).total, 6);
  assert.deepEqual(calls.map((item) => JSON.parse(item.init.body).PageNumber), [1, 2]);
  assert.ok(calls.every((item) => !item.init.headers['X-Refresh-Token']));
  assert.equal((await api.credits({ ...credential(), enterpriseId: 'fixture-enterprise' })).total, 47);
  assert.ok(calls[2].url.endsWith('/billing/meter/get-enterprise-user-usage'));
});
test('credit refresh is singleflight, persists a safe health cache and retains old value/asOf on failure', async (t) => {
  let sends = 0, release, started;
  const begun = new Promise((done) => { started = done; }), gate = new Promise((done) => { release = done; });
  const env = await setup(t, async () => { sends++; started(); await gate; return sends === 1 ? jsonResponse(envelope([row('7.5')])) : new Response('{}', { status: 503 }); });
  const first = env.runtime.refreshCredits(env.account.id), second = env.runtime.refreshCredits(env.account.id);
  await begun; assert.equal(sends, 1); release();
  const [a, b] = await Promise.all([first, second]); assert.deepEqual(a, b); assert.equal(a.total, 7.5);
  assert.equal(env.runtime.accounts.snapshot()[0].credits.total, 7.5);
  await assert.rejects(() => env.runtime.refreshCredits(env.account.id), { kind: 'server' });
  const stale = env.runtime.creditSnapshot(env.account.id);
  assert.equal(stale.total, 7.5); assert.equal(stale.asOf, a.asOf); assert.equal(stale.stale, true); assert.equal(stale.lastError, 'server');
});
test('incomplete pagination is partial/unknown, not a reported balance of zero or first-page total', async (t) => {
  const env = await setup(t, async (_url, init) => JSON.parse(init.body).PageNumber === 1
    ? jsonResponse(envelope(Array.from({ length: 100 }, () => row('1')), { TotalCount: 101 })) : new Response('{}', { status: 503 }));
  await assert.rejects(() => env.runtime.refreshCredits(env.account.id), { kind: 'server' });
  const result = env.runtime.creditSnapshot(env.account.id);
  assert.equal(result.state, 'partial'); assert.equal(result.total, null); assert.equal(result.knownSubtotal, 100); assert.equal(result.stale, true);
});
test('generation invalidates credit cache; per-session projection only exists when a session id was actually supplied', async (t) => {
  let calls = 0;
  const env = await setup(t, async () => { calls++; return sse(await fixture('text.sse')); });
  env.runtime.credits.set(env.account.id, { state: 'known', total: 5, packages: [], asOf: new Date().toISOString(), stale: false });
  await env.client.respond(request, { sessionId: 'fixture-main-session' });
  assert.equal(env.runtime.creditSnapshot(env.account.id).stale, true); assert.equal(calls, 1);
  const projection = env.runtime.snapshot().sessionCredits;
  assert.equal(projection.hostModelAreaMounted, false);
  assert.equal(projection.sessions[0].sessionId, 'fixture-main-session');
  assert.equal(projection.sessions[0].accountId, env.account.id);
});
test('stop cancels credit jobs and ignores a transport that completes late', async (t) => {
  let release, started; const begun = new Promise((done) => { started = done; });
  const env = await setup(t, async () => { started(); return new Promise((done) => { release = done; }); });
  const pending = env.runtime.refreshCredits(env.account.id), rejected = assert.rejects(pending, { kind: 'cancelled' });
  await begun; await env.runtime.stop(); await rejected;
  release(jsonResponse(envelope([row('99')])));
  await new Promise((done) => setTimeout(done, 2));
  assert.equal(env.runtime.creditSnapshot(env.account.id).total, null);
  assert.deepEqual(env.runtime.jobs.snapshot().pending, []);
});
test('zero credits exclude only models explicitly known to cost credits; unknown/free remain eligible', () => {
  const rows = [{ id: 'a', region: 'cn', state: 'ready' }], pool = { memberAccountIds: ['a'] };
  const health = new Map([['a', { state: 'known', total: 0, stale: false }]]);
  for (const [multiplier, eligible] of [[0, true], [1, false], [undefined, true]]) {
    const catalogs = new Map([['a', { models: [{ id: 'fixture', creditMultiplier: multiplier }] }]]);
    assert.equal(rankAccounts(rows, { pool, health, catalogs, model: 'fixture' }).length > 0, eligible);
  }
});
test('personal credits track 72-hour expiringSoon/nearestExpiryMs and resettingSoon/nearestResetMs while enterprise excludes resettingSoon', () => {
  const now = Date.UTC(2026, 11, 6, 0, 0, 0);
  const within24h = new Date(now + 24 * 3600_000).toISOString();
  const within48h = new Date(now + 48 * 3600_000).toISOString();
  const beyond96h = new Date(now + 96 * 3600_000).toISOString();
  const parsed = personalCredits([
    { CapacityType: 1, CapacityRemainPrecise: '12.5', ExpiredTime: within48h },
    { CapacityType: 1, CapacityRemainPrecise: '30', ExpiredTime: beyond96h },
    { CapacityType: 4, CycleCapacityRemainPrecise: '50', CycleCapacitySize: 100, CycleEndTime: within24h },
  ], { now });
  assert.equal(parsed.total, 92.5);
  assert.equal(parsed.expiringSoon, 12.5);
  assert.equal(parsed.nearestExpiryMs, Date.parse(within48h));
  assert.equal(parsed.resettingSoon, 50);
  assert.equal(parsed.nearestResetMs, Date.parse(within24h) + 1000);

  const ent = enterpriseCredits({ Data: { limitNum: 1000, credit: 200, cycleResetTime: within24h } });
  assert.equal(ent.total, 800);
  assert.equal(ent.expiringSoon, 0);
  assert.equal(ent.nearestExpiryMs, null);
  assert.equal(ent.resettingSoon, 0);
  assert.equal(ent.nearestResetMs, null);
});
