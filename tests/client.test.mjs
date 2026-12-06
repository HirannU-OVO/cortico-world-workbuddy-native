import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, credential, request, sse, fixture, jsonResponse } from './helpers.mjs';
import { WORKBUDDY_FALLBACK_SYSTEM_PROMPT } from '../src/vendor/body.js';

test('client calls reconcileDepletedAccounts and pre-refreshes tokens within 5-minute window', async (t) => {
  let reconciled = 0;
  let refreshed = 0;
  const sentAuth = [];
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/plugin/auth/token/refresh')) {
      refreshed++;
      return jsonResponse({ code: 0, data: { accessToken: 'fixture-access-refreshed', refreshToken: 'fixture-refresh-new', expiresIn: 3600 } });
    }
    sentAuth.push(init.headers.Authorization);
    return sse(await fixture('text.sse'));
  });
  await env.runtime.accounts.save({
    ...credential(),
    expiresAtMs: Date.now() + 200_000, // Within 5 min (300_000 ms), outside 30s!
  }, 'Expiring soon');
  env.runtime.reconcileDepletedAccounts = async () => { reconciled++; };

  const result = await env.client.respond(request);
  assert.equal(result.response.status, 'completed');
  assert.equal(reconciled, 1);
  assert.equal(refreshed, 1);
  assert.deepEqual(sentAuth, ['Bearer fixture-access-refreshed']);
});

test('client runs up to 4 channel-reject rescue rungs on the same account without cooling it down', async (t) => {
  const bodies = [];
  const env = await setup(t, async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length < 5) return jsonResponse({ code: 11128, msg: 'channel rejected' }, 400);
    return sse(await fixture('text.sse'));
  });

  const rescueReq = {
    ...request,
    instructions: 'Custom opening. SecondSentence',
    input: [
      { type: 'message', role: 'assistant', content: 'Earlier assistant reply.' },
      { type: 'message', role: 'user', content: 'Hello' },
    ],
  };
  const result = await env.client.respond(rescueReq);
  assert.equal(result.response.status, 'completed');
  assert.equal(bodies.length, 5); // 1 initial + 4 rescue rungs
  assert.ok(bodies[1].messages[0].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));
  assert.ok(bodies[2].messages[0].content.includes('\u200b'));
  assert.ok(bodies[4].messages[1].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));
  assert.equal(env.runtime.cooldowns.size, 0);
});

test('client records switchedFrom and failoverReason in attemptAudit and lastSuccess on failover', async (t) => {
  const cooled = [];
  const env = await setup(t, async (_url, init) => {
    if (init.headers.Authorization === 'Bearer fixture-access-a') {
      return jsonResponse({ code: 6004, msg: 'rate limited' }, 429);
    }
    return sse(await fixture('text.sse'));
  });
  const second = await env.runtime.accounts.save(credential('b'), 'Backup');
  env.runtime.catalogs.set(second.id, structuredClone({ ...env.runtime.catalogs.get(env.account.id), accountId: second.id }));
  env.setEntry({
    ...env.entry(),
    options: { ...env.entry().options, pool: { mode: 'auto', memberAccountIds: [env.account.id, second.id], priority: { [env.account.id]: 0, [second.id]: 1 } } },
  });
  env.runtime.pause = async () => {};
  const origNote = env.runtime.noteCooldown.bind(env.runtime);
  env.runtime.noteCooldown = (id, model, err) => { cooled.push({ id, model, kind: err.kind }); origNote(id, model, err); };

  const result = await env.client.respond(request);
  assert.equal(result.response.status, 'completed');
  assert.equal(cooled.length, 1);
  assert.equal(cooled[0].id, env.account.id);
  assert.equal(cooled[0].kind, 'account-rate');
  assert.equal(env.runtime.lastSuccess.accountId, second.id);
  assert.equal(env.runtime.lastSuccess.switchedFrom, env.account.id);
  assert.equal(env.runtime.lastSuccess.failoverReason, 'account-rate');
  assert.equal(env.runtime.attemptAudit[1].switchedFrom, env.account.id);
  assert.equal(env.runtime.attemptAudit[1].failoverReason, 'account-rate');
});

test('client builds multimodal image requests via host.readBlob', async (t) => {
  const sent = [];
  const env = await setup(t, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return sse(await fixture('text.sse'));
  });
  env.host.readBlob = (handle) => (handle === 'blob:pic' ? Buffer.from('img-data') : null);
  env.setEntry({ ...env.entry(), multimodal: true });

  const result = await env.client.respond(request, {
    context: [{
      item: { type: 'message', role: 'user', content: 'Look at image' },
      context: { blobs: [{ handle: 'blob:pic', mime: 'image/png', fallbackText: '[blob:pic]' }] },
    }],
  });
  assert.equal(result.response.status, 'completed');
  assert.deepEqual(sent[0].messages.find((m) => m.role === 'user').content, [
    { type: 'text', text: 'Look at image' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('img-data').toString('base64')}` } },
  ]);
});

test('client falls back along model priority chain on free daily quota, model-busy, and per-attempt timeout', async (t) => {
  const sentModels = [];
  const env = await setup(t, async (_url, init) => {
    const parsed = JSON.parse(init.body);
    sentModels.push(parsed.model);
    if (parsed.model === 'hy4flash-free') return jsonResponse({ code: 14018, msg: 'quota exhausted' }, 402);
    if (parsed.model === 'deepseek-v4.1-flash') return jsonResponse({ code: 14003, msg: 'model busy' }, 429);
    return sse(await fixture('text.sse'));
  });
  env.runtime.pause = async () => {};
  env.runtime.catalogs.set(env.account.id, {
    accountId: env.account.id,
    models: [
      { id: 'hy4flash-free', isTimedFree: true, effectiveMultiplier: 0 },
      { id: 'deepseek-v4.1-flash', isTimedFree: false, effectiveMultiplier: 0.03 },
      { id: 'glm-5.3-flash', isTimedFree: false, effectiveMultiplier: 0.03 },
    ],
  });
  env.runtime.credits.set(env.account.id, { state: 'known', total: 200, asOf: new Date().toISOString(), stale: false });
  env.setEntry({
    ...env.entry(),
    spec: { model: 'hy4flash-free', thinking: false },
    options: { ...env.entry().options, fallbackModels: ['deepseek-v4.1-flash', 'glm-5.3-flash'] },
  });

  const result = await env.client.respond(request);
  assert.equal(result.response.status, 'completed');
  assert.equal(result.origin.model, 'glm-5.3-flash');
  assert.deepEqual(sentModels, ['hy4flash-free', 'deepseek-v4.1-flash', 'glm-5.3-flash']);
  assert.equal(env.runtime.lastSuccess.model, 'glm-5.3-flash');
  assert.equal(env.runtime.lastSuccess.switchedFromModel, 'hy4flash-free');
  assert.equal(env.runtime.lastSuccess.modelFailoverReason, 'quota');

  // Next request skips already-cooled-down hy4flash-free and deepseek-v4.1-flash directly!
  sentModels.length = 0;
  const second = await env.client.respond(request);
  assert.equal(second.response.status, 'completed');
  assert.deepEqual(sentModels, ['glm-5.3-flash']);
});

test('client does not fall back on content-reject and supports per-attempt timeout fallback', async (t) => {
  const sentModels = [];
  const env = await setup(t, async (_url, init) => {
    const parsed = JSON.parse(init.body);
    sentModels.push(parsed.model);
    if (parsed.model === 'slow-model') {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    if (parsed.model === 'policy-model') return jsonResponse({ code: 11140, msg: 'content policy' }, 403);
    return sse(await fixture('text.sse'));
  });
  env.runtime.pause = async () => {};
  env.runtime.catalogs.set(env.account.id, {
    accountId: env.account.id,
    models: [{ id: 'slow-model' }, { id: 'fast-model' }, { id: 'policy-model' }],
  });
  env.setEntry({
    ...env.entry(),
    spec: { model: 'slow-model', thinking: false },
    options: { ...env.entry().options, requestTimeoutMs: 1000, fallbackModels: ['fast-model'] },
  });

  const res = await env.client.respond(request);
  assert.equal(res.response.status, 'completed');
  assert.deepEqual(sentModels, ['slow-model', 'fast-model']);
  assert.equal(env.runtime.lastSuccess.modelFailoverReason, 'timeout');

  // content-reject must NOT fall back
  sentModels.length = 0;
  env.setEntry({
    ...env.entry(),
    spec: { model: 'policy-model', thinking: false },
    options: { ...env.entry().options, fallbackModels: ['fast-model'] },
  });
  await assert.rejects(() => env.client.respond(request), { kind: 'content-reject' });
  assert.deepEqual(sentModels, ['policy-model']);
});
