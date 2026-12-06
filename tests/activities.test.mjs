import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkBuddyError } from '../src/errors.js';
import { localDayKey } from '../src/activities.js';
import { setup, credential, jsonResponse } from './helpers.mjs';

test('check-in batch shares singleflight, skips already done, and claims only selected CN personal members', async (t) => {
  const checked = new Set(['Bearer fixture-access-a']), sent = [], waits = [];
  const env = await setup(t, async (url, init) => {
    const bearer = init.headers.Authorization;
    if (url.endsWith('/checkin-activity-status')) return jsonResponse({ code: 0, data: { active: true,
      today_checked_in: checked.has(bearer), daily_credit: 2, today_credit: checked.has(bearer) ? 2 : 0 } });
    if (url.endsWith('/daily-checkin')) { sent.push(bearer); checked.add(bearer); return jsonResponse({ code: 0, data: { credit: 2 } }); }
    assert.fail('Unexpected activity route ' + url);
  });
  const other = await env.runtime.accounts.save(credential('b'), 'Second');
  env.setEntry({ ...env.entry(), options: { ...env.entry().options, pool: { mode: 'auto', memberAccountIds: [env.account.id, other.id] } } });
  env.runtime.pause = async (ms) => { waits.push(ms); };
  const [a, b] = await Promise.all([env.runtime.activities.batch('checkin'), env.runtime.activities.batch('checkin')]);
  assert.deepEqual(a, b); assert.equal(a.ok, true); assert.deepEqual(sent, ['Bearer fixture-access-b']);
  assert.deepEqual(waits, [400]);
  assert.deepEqual(env.runtime.activities.snapshot().progress.map((row) => row.status), ['already', 'claimed']);
  const persisted = JSON.parse(await readFile(join(env.dir, 'daily-tasks.json'), 'utf8'));
  assert.equal(persisted.items.length, 2); assert.ok(!JSON.stringify(persisted).includes('fixture-access'));
});
test('growth redeems only available tiers with a persisted idempotency key and parses actual grant fields', async (t) => {
  let redeemed = false; const writes = [];
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/streak')) return jsonResponse({ code: 0, data: { cycle_id: 'fixture-cycle', streak: { days: 14 },
      redemption_status: { tier_7d_status: redeemed ? 'claimed' : 'available', tier_14d_status: 'locked' } } });
    if (url.endsWith('/heatmap')) return jsonResponse({ code: 0, data: { today: { is_active: false, score: 0 } } });
    if (url.endsWith('/redeem')) {
      const body = JSON.parse(init.body); writes.push(body);
      assert.match(body.client_token, /^[0-9a-f-]{36}$/);
      const doc = JSON.parse(await readFile(join(env.dir, 'daily-tasks.json'), 'utf8'));
      assert.equal(doc.items[0].clientToken, body.client_token); redeemed = true;
      return jsonResponse({ code: 0, data: { credit_granted: 3, energy_granted: 5 } });
    }
    assert.fail('Unexpected growth route');
  });
  const result = await env.runtime.activities.claim(env.account.id, 'growth');
  assert.equal(writes.length, 1); assert.equal(writes[0].tier, '7d');
  assert.equal(result.results[0].creditGranted, 3); assert.equal(result.results[0].energyGranted, 5);
  assert.equal(result.results[0].status, 'claimed');
  assert.ok(!JSON.stringify(env.runtime.activities.snapshot()).includes(writes[0].client_token));
});
test('ambiguous claim timeout stays pending and a subsequent click verifies without blind replay', async (t) => {
  let writes = 0, checked = false;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/checkin-activity-status')) return jsonResponse({ code: 0, data: { active: true, today_checked_in: checked } });
    writes++; throw new WorkBuddyError('timeout');
  });
  const first = await env.runtime.activities.claim(env.account.id, 'checkin');
  assert.equal(first.results[0].status, 'pending');
  await env.runtime.activities.claim(env.account.id, 'checkin');
  assert.equal(writes, 1);
  checked = true;
  const verified = await env.runtime.activities.claim(env.account.id, 'checkin');
  assert.equal(verified.results[0].status, 'already'); assert.equal(writes, 1);
});
test('benefit status failures remain partial/unknown; an empty-success claim still requires a confirming read', async (t) => {
  let claimed = false, writes = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/checkin-activity-status')) return jsonResponse({ code: 0, data: { active: false, today_checked_in: false } });
    if (url.endsWith('/streak')) return jsonResponse({ code: 0, data: { redemption_status: {} } });
    if (url.endsWith('/heatmap')) return jsonResponse({ code: 0, data: { today: { is_active: false } } });
    if (url.endsWith('/compensation-status')) return jsonResponse({ code: 0, data: { active: true, claimed, credit_num: 5 } });
    if (url.endsWith('/claim-compensation')) { writes++; claimed = true; return jsonResponse({ code: 0 }); }
    return new Response('{}', { status: 503 });
  });
  const status = await env.runtime.activities.refresh(env.account.id);
  assert.equal(status.partial, true); assert.equal(status.gift.state, 'unknown'); assert.equal(status.compensation.state, 'known');
  assert.equal(writes, 0);
  const result = await env.runtime.activities.claim(env.account.id, 'compensation');
  assert.equal(result.results[0].status, 'claimed'); assert.equal(writes, 1);
  assert.equal(result.results[0].creditGranted, null, 'empty claim data must not invent a reward amount');
});
test('global check-in is unsupported and local midnight invalidates yesterday progress without a write', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; assert.fail('Unsupported region must not call the CN endpoint'); });
  const account = await env.runtime.accounts.save({ ...credential('g'), domain: 'www.workbuddy.ai' }, 'Global');
  env.setEntry({ ...env.entry(), baseUrl: 'https://www.workbuddy.ai/v2', options: { region: 'global', pool: { mode: 'auto', memberAccountIds: [account.id] } } });
  const result = await env.runtime.activities.claim(account.id, 'checkin');
  assert.equal(result.results[0].status, 'unsupported'); assert.equal(sends, 0);
  const record = result.results[0]; record.day = '2000-01-01'; record.kind = 'checkin'; record.status = 'claimed';
  assert.notEqual(localDayKey(), record.day);
  assert.equal(env.runtime.activities.snapshot().progress[0].status, 'stale');
});
test('stop during a claim preserves its pre-send pending record and never publishes a late success', async (t) => {
  let started, release; const begun = new Promise((done) => { started = done; });
  const env = await setup(t, async (url) => {
    if (url.endsWith('/checkin-activity-status')) return jsonResponse({ code: 0, data: { active: true, today_checked_in: false } });
    started(); return new Promise((done) => { release = done; });
  });
  const task = env.runtime.activities.claim(env.account.id, 'checkin'), rejected = assert.rejects(task, { kind: 'cancelled' });
  await begun; const before = await readFile(join(env.dir, 'daily-tasks.json'), 'utf8');
  await env.runtime.stop(); await rejected;
  release(jsonResponse({ code: 0, data: { credit: 99 } }));
  await new Promise((done) => setTimeout(done, 2));
  assert.equal(await readFile(join(env.dir, 'daily-tasks.json'), 'utf8'), before);
  assert.equal(env.runtime.activities.snapshot().progress[0].status, 'pending');
});

test('daydone ledger persists across restart, skips repeat claims with zero HTTP calls unless force=true, and refreshes expired token before mutation', async (t) => {
  let calls = 0;
  let refreshes = 0;
  const env = await setup(t, async (url, init) => {
    calls++;
    if (url.endsWith('/plugin/auth/token/refresh')) {
      refreshes++;
      return jsonResponse({ code: 0, data: { accessToken: 'fixture-access-refreshed', refreshToken: 'fixture-refresh-refreshed', expiresIn: 3600 } });
    }
    if (url.endsWith('/checkin-activity-status')) {
      assert.equal(init.headers.Authorization, 'Bearer fixture-access-refreshed');
      return jsonResponse({ code: 0, data: { active: true, today_checked_in: refreshes > 0 && calls > 3 } });
    }
    if (url.endsWith('/daily-checkin')) {
      assert.equal(init.headers.Authorization, 'Bearer fixture-access-refreshed');
      return jsonResponse({ code: 0, data: { credit: 3 } });
    }
    if (url.endsWith('/get-user-resource')) {
      return jsonResponse({
        code: 0,
        data: { Response: { Data: { Accounts: [{ CapacityType: 1, CapacityRemain: 3, CapacitySize: 10 }], TotalCount: 1 } } },
      });
    }
    assert.fail('Unexpected route ' + url);
  });
  await env.runtime.accounts.save({ ...credential(), expiresAtMs: Date.now() - 10_000 }, 'Expired');
  env.runtime.noteCooldown(env.account.id, 'fixture-model', new WorkBuddyError('quota'));
  assert.throws(() => env.runtime.checkCooldown(env.account.id, 'fixture-model'), { kind: 'quota' });

  const claimed = await env.runtime.activities.claim(env.account.id, 'checkin');
  assert.equal(claimed.results[0].status, 'claimed');
  assert.equal(refreshes, 1);
  assert.equal(env.runtime.activeCooldown(env.account.id, 'fixture-model'), undefined, 'successful claim must reconcile credits and clear quota exclusion');

  const beforeSkipCalls = calls;
  const skipped = await env.runtime.activities.claim(env.account.id, 'checkin');
  assert.equal(skipped.status, 'skipped');
  assert.equal(calls, beforeSkipCalls, 'daydone must skip repeat claim with zero HTTP calls');

  const batchSkipped = await env.runtime.activities.batch('checkin');
  assert.equal(batchSkipped.result.results[0].status, 'skipped');
  assert.equal(calls, beforeSkipCalls, 'daydone must skip batch with zero HTTP calls');

  // Persist & reload across runtime restart
  const { WorkBuddyRuntime } = await import('../src/runtime.js');
  const reopened = new WorkBuddyRuntime(env.dir);
  await reopened.start();
  t.after(() => reopened.stop());
  reopened.bindEntry(env.entry);
  assert.equal(reopened.activities.isDoneToday('checkin', env.account.id), true);
  const afterRestart = await reopened.activities.claim(env.account.id, 'checkin');
  assert.equal(afterRestart.status, 'skipped');
  assert.equal(calls, beforeSkipCalls, 'persisted daydone must survive restart');

  // force: true bypasses daydone skip
  const forced = await reopened.activities.claim(env.account.id, 'checkin', undefined, { force: true });
  assert.equal(forced.results[0].status, 'already');
  assert.ok(calls > beforeSkipCalls);
});

test('claimGrowth falls back to /v2/activity/growth/redeem on 404, and batch(benefits/growthActivity) handles enterprise skip and ACP', async (t) => {
  const routes = [];
  let enterpriseId;
  let compClaimed = false;
  let giftClaimed = false;
  const env = await setup(t, async (url, init) => {
    routes.push((init.method ?? 'GET') + ' ' + new URL(url).pathname);
    if (url.endsWith('/v2/activity/growth/streak')) return new Response('{}', { status: 404 });
    if (url.endsWith('/activity/growth/streak')) {
      return jsonResponse({ code: 0, data: { cycle_id: 'c1', redemption_status: { tier_7d_status: 'available' } } });
    }
    if (url.endsWith('/v2/activity/growth/heatmap')) return new Response('{}', { status: 404 });
    if (url.endsWith('/activity/growth/heatmap')) {
      const redeemedOrDone = routes.some((r) => r.includes('/console/as/conversations/'));
      return jsonResponse({ code: 0, data: { today: { is_active: redeemedOrDone, score: redeemedOrDone ? 5 : 0 } } });
    }
    if (new URL(url).pathname === '/activity/growth/redeem') return new Response('{}', { status: 404 });
    if (new URL(url).pathname === '/v2/activity/growth/redeem') return jsonResponse({ code: 0, data: { credit_granted: 5 } });
    if (url.endsWith('/console/as/conversations/')) return jsonResponse({ code: 0, data: { id: 'conv-act' } });
    if (url.endsWith('/session')) return jsonResponse({ code: 0, data: { link: 'https://acp.codebuddy.cn/s1', token: 'fixture-acp-tok', sessionId: 'sess-1' } });
    if (url.endsWith('/api/v1/acp') && init.method === 'GET') return new Response('', { status: 200, headers: { 'acp-connection-id': 'cid-1' } });
    if (url.endsWith('/api/v1/acp') && init.method === 'POST') {
      const rpc = JSON.parse(init.body);
      return new Response(`data: {"jsonrpc":"2.0","id":${rpc.id},"result":{}}\n\n`, { status: 200 });
    }
    if (url.endsWith('/api/v1/acp') && init.method === 'DELETE') return new Response('', { status: 204 });
    if (url.endsWith('/compensation-status')) return jsonResponse({ code: 0, data: { active: true, claimed: compClaimed, credit_num: 2 } });
    if (url.endsWith('/claim-compensation')) { compClaimed = true; return jsonResponse({ code: 0, data: { credit_granted: 2 } }); }
    if (url.endsWith('/check-gift-claimed')) return jsonResponse({ code: 0, data: { active: true, claimed: giftClaimed, credit_num: 1 } });
    if (url.endsWith('/claim-gift')) { giftClaimed = true; return jsonResponse({ code: 0, data: { credit_granted: 1 } }); }
    if (url.endsWith('/get-user-resource')) return jsonResponse({ code: 0, data: { Response: { Data: { Accounts: [], TotalCount: 0 } } } });
    assert.fail('Unexpected route ' + url);
  });
  env.runtime.pause = async () => {};
  const ent = await env.runtime.accounts.save({ ...credential('ent'), enterpriseId: 'ent-1' }, 'Enterprise');
  enterpriseId = ent.id;
  env.setEntry({
    ...env.entry(),
    options: { ...env.entry().options, pool: { mode: 'auto', memberAccountIds: [env.account.id, enterpriseId] } },
  });

  // growth redeem 404 fallback
  const redeemRes = await env.runtime.activities.claim(env.account.id, 'growth');
  assert.equal(redeemRes.results[0].status, 'claimed');
  assert.ok(routes.includes('POST /activity/growth/redeem'));
  assert.ok(routes.includes('POST /v2/activity/growth/redeem'));

  // growthActivity batch
  const actRes = await env.runtime.activities.batch('growthActivity');
  assert.equal(actRes.ok, true);
  assert.equal(env.runtime.activities.isDoneToday('growthActivity', env.account.id), true);

  // benefits batch skips enterprise and claims compensation + gift for personal
  const benRes = await env.runtime.activities.batch('benefits');
  assert.equal(benRes.ok, true);
  assert.equal(benRes.result.results[0].status, 'done');
  assert.equal(benRes.result.results[1].accountId, enterpriseId);
  assert.equal(benRes.result.results[1].status, 'skipped');
  assert.equal(env.runtime.activities.isDoneToday('compensation', env.account.id), true);
  assert.equal(env.runtime.activities.isDoneToday('gift', env.account.id), true);
});
