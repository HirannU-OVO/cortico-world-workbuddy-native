import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePriceDocument, resolvePrices, promotionState } from '../src/prices.js';
import { setup, credential, request, jsonResponse } from './helpers.mjs';

test('prices resolve the current promotion window, keep badge-only separate, and never fall back invalid zones to UTC', () => {
  const cache = { ...parsePriceDocument({ models: [{ id: 'fixture-model', credits: 'x0.79 credits' }], modelPromotions: [
    { id: 'fixture-night', modelIds: ['fixture-model'], badge: { label: 'Night' }, priority: 5,
      discount: { discountedCredits: '0x', displayMode: 'replace' }, schedule: { timezone: 'Asia/Shanghai',
        validFrom: '2026-12-01', validUntil: '2026-12-05', daily: [{ start: '23:00', end: '7:50' }] } },
  ] }), asOf: '2026-12-05T16:00:00Z', stale: false };
  const night = resolvePrices(cache, Date.parse('2026-12-05T15:30:00Z')).models[0];
  assert.equal(night.baseMultiplier, 0.79); assert.equal(night.effectiveMultiplier, 0); assert.equal(night.promoId, 'fixture-night');
  assert.equal(resolvePrices(cache, Date.parse('2026-12-05T04:00:00Z')).models[0].effectiveMultiplier, 0.79);
  assert.equal(resolvePrices(cache, Date.parse('2026-12-06T15:30:00Z')).models[0].promoId, null);
  assert.equal(promotionState({ schedule: { timezone: 'Bad/Zone', daily: [{ start: '0:00', end: '23:59' }] } }), 'unknown');
  assert.equal(promotionState({ schedule: { timezone: 'UTC', validUntil: 'bad' } }), 'unknown');
  const badgeOnly = parsePriceDocument({ models: [{ id: 'x', credits: 'x2' }], modelTiers: [{ modelIds: ['x'], badge: { label: 'Pro' } }] });
  assert.equal(resolvePrices(badgeOnly).models[0].effectiveMultiplier, 2);
});
test('production price refresh is reachable, scoped by account and preserves unknown prices instead of free', async (t) => {
  const env = await setup(t, async () => jsonResponse({ code: 0, data: { models: [{ id: 'fixture-model', credits: 'unknown' }] } }));
  const value = await env.runtime.refreshPrices(env.account.id);
  assert.equal(value.models[0].effectiveMultiplier, null);
  assert.equal(env.runtime.snapshot().prices[0].accountId, env.account.id);
});
test('queue refresh retains original request headers/account/model, coalesces reads and never creates another Chat', async (t) => {
  let chats = 0, reads = 0, originalHeaders;
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/chat/completions')) { chats++; originalHeaders = init.headers;
      return jsonResponse({ code: 6020, data: { queue_position: 8, queue_size: 12 } }); }
    if (url.endsWith('/chat/queue/status')) {
      reads++; assert.deepEqual(init.headers, originalHeaders); assert.equal(JSON.parse(init.body).model, 'fixture-model');
      return jsonResponse({ code: 0, data: { status: 'waiting', queue_position: 2, queue_size: 7, message: 'queue.untranslated.key' } });
    }
    assert.fail('Unexpected queue route');
  });
  await assert.rejects(() => env.client.respond(request), { kind: 'model-queue' });
  const [captured] = env.runtime.queues.snapshot(); assert.equal(captured.position, 8);
  const [a, b] = await Promise.all([env.runtime.queues.refresh(captured.localRequestId), env.runtime.queues.refresh(captured.localRequestId)]);
  assert.deepEqual(a, b); assert.equal(a.position, 2); assert.equal(reads, 1); assert.equal(chats, 1);
  await env.runtime.queues.refresh(captured.localRequestId); assert.equal(reads, 1, '15-second read cache');
  assert.ok(!JSON.stringify(env.runtime.snapshot()).includes('fixture-access'));
  await env.runtime.accounts.save({ ...credential(), accessToken: 'fixture-new-session' }, 'New session');
  assert.equal((await env.runtime.queues.refresh(captured.localRequestId)).state, 'expired'); assert.equal(reads, 1);
});
test('unknown queue id cannot send a context-free query; stop clears all contexts', async (t) => {
  const env = await setup(t);
  assert.throws(() => env.runtime.queues.refresh('fixture-unknown'), { kind: 'queue-context-unavailable' });
  await env.runtime.stop(); assert.deepEqual(env.runtime.queues.snapshot(), []);
});
test('job writes default off, scheduler ticks do not overlap, and stop removes the single timer', async (t) => {
  const env = await setup(t); assert.equal(env.runtime.jobs.enabled, false);
  let ticks = 0, release;
  const gate = new Promise((done) => { release = done; });
  env.runtime.refreshReadOnlyJobs = async () => { ticks++; await gate; };
  env.runtime.jobs.configure({ options: { jobs: { readOnly: true } } });
  await new Promise((done) => setTimeout(done, 5));
  env.runtime.jobs.schedule(0); env.runtime.jobs.schedule(0);
  assert.equal(ticks, 1); release();
  await new Promise((done) => setTimeout(done, 2));
  await env.runtime.stop(); assert.equal(env.runtime.jobs.nextRunAt, 0);
});
