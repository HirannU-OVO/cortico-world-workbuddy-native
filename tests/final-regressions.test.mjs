import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkBuddyError } from '../src/errors.js';
import { ConcurrencyGate } from '../src/async.js';
import { verifyGenerationEvidence } from '../scripts/acceptance.mjs';
import { setup, credential, request, sse, fixture, jsonResponse } from './helpers.mjs';
import { mountPanel, panelFixture } from './webui-harness.mjs';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('a newer credential lease waits out the stale refresh and then renews its own version', async (t) => {
  const env = await setup(t), store = env.runtime.accounts, oldGate = deferred();
  const oldLease = store.credential(env.account.id);
  const oldTask = store.refresh(env.account.id, oldLease, () => oldGate.promise, () => true);
  await store.save({ ...credential(), accessToken: 'fixture-relogin', refreshToken: 'fixture-relogin-refresh' }, 'New login');
  let renewals = 0;
  const newTask = store.refresh(env.account.id, store.credential(env.account.id), async (current) => {
    renewals++; assert.equal(current.accessToken, 'fixture-relogin');
    return { accessToken: 'fixture-latest', refreshToken: 'fixture-latest-refresh' };
  }, () => true);
  assert.equal(renewals, 0);
  oldGate.resolve({ accessToken: 'fixture-stale', refreshToken: 'fixture-stale-refresh' });
  await oldTask;
  const latest = await newTask;
  assert.equal(renewals, 1); assert.equal(latest.version, 3);
  assert.equal(latest.credential.accessToken, 'fixture-latest');
  assert.equal((await store.vault.read(env.account.id)).version, 3);
});

test('metadata failure after ciphertext replacement restores both original files byte for byte', async (t) => {
  const env = await setup(t), store = env.runtime.accounts;
  const cipherFile = store.vault.file(env.account.id), metadataFile = join(env.dir, 'accounts.json');
  const before = [await readFile(cipherFile), await readFile(metadataFile)];
  store.persistMetadata = async () => { throw new WorkBuddyError('storage'); };
  await assert.rejects(() => store.save({ ...credential(), accessToken: 'fixture-rejected-new-login' }, 'Rejected'), { kind: 'storage' });
  assert.deepEqual(await readFile(cipherFile), before[0]); assert.deepEqual(await readFile(metadataFile), before[1]);
  assert.equal(store.credential(env.account.id).version, 1);
  assert.equal(store.credential(env.account.id).credential.accessToken, 'fixture-access-a');
  assert.equal(store.error, null);
});

test('all authenticated metadata jobs share a two-operation ceiling', async (t) => {
  const env = await setup(t), release = deferred(), begun = deferred();
  let active = 0, high = 0, starts = 0;
  const operation = async () => {
    active++; high = Math.max(high, active); if (++starts === 2) begun.resolve();
    await release.promise; active--; return 'fixture-result';
  };
  const jobs = Array.from({ length: 5 }, () => env.runtime.authenticated(env.account.id, env.entry(), operation));
  await begun.promise; await turn(); assert.equal(starts, 2);
  release.resolve(); await Promise.all(jobs);
  assert.equal(starts, 5); assert.equal(high, 2);
});

test('cancelling a queued metadata operation removes it without running or consuming a permit', async () => {
  const gate = new ConcurrencyGate(1), hold = deferred(), begun = deferred(), cancel = new AbortController();
  const first = gate.run(async () => { begun.resolve(); await hold.promise; });
  await begun.promise;
  const queued = gate.run(() => assert.fail('Cancelled waiter ran'), cancel.signal);
  const rejected = assert.rejects(queued, { kind: 'cancelled' });
  cancel.abort(); await rejected; hold.resolve(); await first;
  assert.equal(await gate.run(() => 'next'), 'next'); assert.equal(gate.active, 0); assert.equal(gate.waiters.length, 0);
});

test('concurrent published catalog refreshes send once and persist the returned catalog', async (t) => {
  const hold = deferred(), begun = deferred(); let sends = 0;
  const env = await setup(t, async () => { sends++; begun.resolve(); await hold.promise;
    return jsonResponse({ code: 0, data: { models: [{ id: 'fixture-model', maxInputTokens: 8192, maxOutputTokens: 1024 }] } }); });
  const first = env.runtime.refreshModels(env.entry()), second = env.runtime.refreshModels(env.entry());
  await begun.promise; assert.equal(sends, 1); hold.resolve();
  assert.deepEqual(await first, await second); assert.equal(sends, 1);
  const doc = JSON.parse(await readFile(join(env.dir, 'catalog.json'), 'utf8'));
  assert.equal(doc.accounts[0].models[0].id, 'fixture-model');
});

test('an undeclared native tool is rejected before Core can receive a tool item', async (t) => {
  const frame = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function',
    function: { name: 'undeclared', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
  const env = await setup(t, async () => sse('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n'));
  const items = [];
  await assert.rejects(() => env.client.respond(request, { onEvent(event) {
    if (event.item?.type === 'function_call') items.push(event.item);
  } }), { kind: 'protocol' });
  assert.deepEqual(items, []); assert.equal(env.runtime.lastSuccess, null);
});

test('generation evidence keeps requested and upstream-reported models distinct', async (t) => {
  const text = (await fixture('text.sse')).replace('"model":"fixture-model"', '"model":"fixture-upstream-other"');
  const env = await setup(t, async () => sse(text));
  const result = await env.client.respond(request, { sessionId: 'fixture-main' });
  assert.equal(result.origin.model, 'fixture-model');
  assert.equal(env.runtime.lastSuccess.responseModel, 'fixture-upstream-other');
  assert.equal(env.runtime.lastModelId, 'fixture-upstream-other');
  assert.equal(verifyGenerationEvidence(result, env.runtime.snapshot(), 'workbuddy-native', 'fixture-model', 'fixture-main'), false);
});

test('length-limited output never becomes a successful main-turn or session binding', async (t) => {
  const text = (await fixture('text.sse')).replace('"finish_reason":"stop"', '"finish_reason":"length"');
  const env = await setup(t, async () => sse(text));
  const result = await env.client.respond(request, { sessionId: 'fixture-main' });
  assert.equal(result.response.status, 'incomplete'); assert.equal(env.runtime.lastSuccess, null);
  assert.equal(env.runtime.sessionBindings.size, 0);
});

test('an observer throwing a network-shaped error is still a callback failure and never replays', async (t) => {
  let sends = 0;
  const text = await fixture('text.sse'), env = await setup(t, async () => { sends++; return sse(text); });
  await assert.rejects(() => env.client.respond(request, { onEvent() { throw new WorkBuddyError('network'); } }), { kind: 'callback' });
  assert.equal(sends, 1);
});

test('an expired model-wide cooldown cannot hide an active account-specific failure', async (t) => {
  const env = await setup(t);
  env.runtime.cooldowns.set('*\0fixture-model', { kind: 'model-busy', retryAt: Date.now() - 1 });
  env.runtime.cooldowns.set(env.account.id + '\0fixture-model', { kind: 'quota', blocked: true });
  assert.throws(() => env.runtime.checkCooldown(env.account.id, 'fixture-model'), { kind: 'quota' });
});

test('a partial activity read preserves 429 cooldown across a subsequent claim click', async (t) => {
  let checkReads = 0, writes = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/checkin-activity-status')) { checkReads++; return jsonResponse({ code: 0 }, 429, { 'retry-after': '90' }); }
    if (url.endsWith('/streak')) return jsonResponse({ code: 0, data: { redemption_status: {} } });
    if (url.endsWith('/heatmap')) return jsonResponse({ code: 0, data: { today: { is_active: false } } });
    if (url.endsWith('/compensation-status') || url.endsWith('/check-gift-claimed'))
      return jsonResponse({ code: 0, data: { active: false, claimed: false } });
    writes++; assert.fail('A limited status must never lead to a claim');
  });
  const result = await env.runtime.activities.refresh(env.account.id);
  assert.equal(result.partial, true); assert.ok(result.nextAt > Date.now());
  assert.equal(env.runtime.jobs.states.get('activities:' + env.account.id).state, 'partial');
  await assert.rejects(() => env.runtime.activities.claim(env.account.id, 'checkin'), { kind: 'soft-rate' });
  assert.equal(checkReads, 1); assert.equal(writes, 0);
});

test('growth rechecks each tier after earlier claims change eligibility', async (t) => {
  const writes = []; let redeemed = false;
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/streak')) return jsonResponse({ code: 0, data: { cycle_id: 'fixture-cycle',
      redemption_status: { tier_7d_status: redeemed ? 'claimed' : 'available', tier_14d_status: redeemed ? 'locked' : 'available' } } });
    if (url.endsWith('/heatmap')) return jsonResponse({ code: 0, data: { today: { is_active: false } } });
    if (url.endsWith('/redeem')) { writes.push(JSON.parse(init.body).tier); redeemed = true;
      return jsonResponse({ code: 0, data: { credit_granted: 3 } }); }
    assert.fail('Unexpected fixture route');
  });
  const result = await env.runtime.activities.claim(env.account.id, 'growth');
  assert.deepEqual(writes, ['7d']); assert.equal(result.results[1].status, 'skipped');
});

test('focus polling cannot re-enable a still-pending action or submit it twice', async (t) => {
  const data = panelFixture(), hold = deferred(), begun = deferred(); let posts = 0, snapshots = 0;
  const panel = await mountPanel(t, async ({ path }) => {
    if (path.endsWith('/models.refresh')) { posts++; begun.resolve(); await hold.promise; return { ok: true, result: { models: [] } }; }
    if (path.includes('/snapshot?')) { snapshots++; return data.snapshot; }
    return path === '/api/providers' ? data.list : data.detail;
  });
  const button = panel.button('刷新本账号目录'), action = button.click();
  await begun.promise; const before = snapshots;
  await globalThis.window.emit('focus'); await panel.settle(() => snapshots > before); await turn();
  assert.equal(button.disabled, true); await button.click(); assert.equal(posts, 1);
  hold.resolve(); await action; assert.equal(button.disabled, false);
});

test('a stale delete revision is rejected before cancelling an existing Chat', async (t) => {
  const begun = deferred(), hold = deferred(); let sentSignal;
  const text = await fixture('text.sse');
  const env = await setup(t, async (_url, init) => { sentSignal = init.signal; begun.resolve(); await hold.promise; return sse(text); });
  const response = env.client.respond(request); await begun.promise;
  await writeFile(join(env.dir, 'config.json'), JSON.stringify(env.entry()));
  await assert.rejects(() => env.runtime.removeAccount({ accountId: env.account.id, expectedRevision: '0'.repeat(64) }), { kind: 'configuration' });
  assert.equal(sentSignal.aborted, false); hold.resolve();
  assert.equal((await response).response.status, 'completed'); assert.equal(env.runtime.accounts.rows.length, 1);
});
