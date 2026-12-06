import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkBuddyRuntime, runtimeFor } from '../src/runtime.js';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';
import { fakeNative, setup, fixture, sse, credential, request, tempDir, logger, jsonResponse } from './helpers.mjs';

test('constructors, create, status and doctor do not start timers, call upstream or write files', async (t) => {
  let fetches = 0, timers = 0;
  fakeNative(async () => { fetches++; throw new Error('offline'); });
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = globalThis.setTimeout, interval = globalThis.setInterval;
  globalThis.setTimeout = (...args) => { timers++; return original(...args); };
  globalThis.setInterval = (...args) => { timers++; return interval(...args); };
  try {
    const runtime = runtimeFor(dir);
    const entry = { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', spec: { model: 'fixture-model', thinking: false } };
    const instance = WORKBUDDY_PROVIDER.create('fixture', entry, { stateDir: dir, log: logger });
    assert.equal(instance.control, runtime);
    for (let i = 0; i < 10; i++) { assert.equal(runtime.snapshot().state, 'stopped'); runtime.doctor(); }
    assert.equal(timers, 0);
    assert.equal(fetches, 0);
  } finally { globalThis.setTimeout = original; globalThis.setInterval = interval; }
});
test('local account identity is random, duplicate login is stable, and plaintext metadata omits identity', async (t) => {
  fakeNative();
  const dir = await tempDir();
  const runtime = new WorkBuddyRuntime(dir);
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();
  const first = await runtime.accounts.save(credential(), 'Fixture alias');
  const salt = runtime.accounts.credential(first.id).credential.deviceSalt;
  const second = await runtime.accounts.save({ ...credential(), accessToken: 'fixture-relogin' }, 'Renamed');
  assert.equal(first.id, second.id);
  assert.equal(runtime.accounts.credential(first.id).credential.deviceSalt, salt);
  assert.equal(runtime.accounts.snapshot().length, 1);
  const meta = await readFile(join(dir, 'accounts.json'), 'utf8');
  assert.ok(!meta.includes('fixture-user-a'));
  assert.ok(!meta.includes('fixture-relogin'));
  const reopened = new WorkBuddyRuntime(dir);
  await reopened.start();
  assert.equal(reopened.accounts.credential(first.id).credential.accessToken, 'fixture-relogin');
  await reopened.stop();
  for (const bad of [{ ...credential(), uid: '' }, { ...credential(), domain: 'evil.test' }, { $wbEncrypted: true }]) {
    await assert.rejects(() => runtime.accounts.save(bad, 'Rejected'));
  }
});
test('corrupt metadata remains unchanged and does not crash an empty diagnostic World', async (t) => {
  fakeNative();
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'accounts.json'), '{bad');
  const runtime = new WorkBuddyRuntime(dir);
  await runtime.start();
  assert.equal(runtime.snapshot().accountStoreError, 'account-metadata-unreadable');
  runtime.doctor(); runtime.snapshot();
  assert.equal(await readFile(join(dir, 'accounts.json'), 'utf8'), '{bad');
  await runtime.stop();
});
test('stop aborts an uncooperative transport, waits for callers, and ignores late results', async (t) => {
  let resolveFetch, started;
  const begun = new Promise((done) => { started = done; });
  const env = await setup(t, () => { started(); return new Promise((done) => { resolveFetch = done; }); });
  const result = env.client.respond(request);
  const rejected = assert.rejects(result, { kind: 'cancelled' });
  await begun;
  await env.runtime.stop();
  await rejected;
  const frozen = JSON.stringify(env.runtime.snapshot());
  resolveFetch(sse(await fixture('text.sse')));
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(JSON.stringify(env.runtime.snapshot()), frozen);
  assert.equal(env.runtime.tasks.size, 0);
  assert.equal(env.runtime.inFlight.size, 0);
  await assert.rejects(() => env.client.respond(request), { kind: 'stopped' });
  await env.runtime.start();
  assert.equal(env.runtime.running, true);
});
test('doctor encryption status and the login guard agree, whichever backend is in play', async (t) => {
  // 这条测试保护的是「同一份状态下，doctor 与 requireNativeHost 给出同一个答案」。
  // 曾经 doctor 只看 safeStorage、守卫却认 DPAPI，于是 doctor 报 error 而登录放行。
  const dpapi = await import('../src/dpapi.js');
  const host = fakeNative(async () => { throw new Error('offline'); });
  const available = host.isEncryptionAvailable;
  host.isEncryptionAvailable = () => false;
  const dir = await tempDir(), runtime = new WorkBuddyRuntime(dir);
  t.after(async () => { host.isEncryptionAvailable = available; await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();

  const encryption = runtime.doctor().checks.find((check) => check.key === 'encryption');
  assert.ok(encryption, 'doctor 必须报加密状态');

  if (dpapi.dpapiAvailable()) {
    // 本机 DPAPI 可用：即使 safeStorage 关掉，加密仍是 ok，且后端应标成 DPAPI。
    assert.equal(encryption.status, 'ok');
    assert.ok(String(encryption.detail ?? '').length > 0, 'detail 应给出实际后端名');
  } else {
    // 真的没有加密路径：doctor 报 error，登录必须在联网前被拒。
    assert.equal(encryption.status, 'error');
    await assert.rejects(() => runtime.startLogin(), /encryption/i);
  }
});

test('pool-state.json persists per-account cooldowns and global model-busy, reconciles depleted credits, and supports cooldown.clear', async (t) => {
  const { WorkBuddyError } = await import('../src/errors.js');
  const { invokeRuntime } = await import('../src/world.js');
  let creditTotal = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/get-user-resource')) {
      return jsonResponse({
        code: 0,
        data: { Response: { Data: { Accounts: [{ CapacityType: 1, CapacityRemain: creditTotal, CapacitySize: 10 }], TotalCount: 1 } } },
      });
    }
    assert.fail('Unexpected URL ' + url);
  });

  // soft-rate (429) must be strictly per-account, never global *
  env.runtime.noteCooldown(env.account.id, 'fixture-model', new WorkBuddyError('soft-rate', { status: 429 }));
  assert.equal(env.runtime.cooldowns.has('*\0fixture-model'), false);
  assert.ok(env.runtime.cooldowns.has(env.account.id + '\0fixture-model'));

  // model-busy (14003) is global model cooldown for 120s
  const beforeBusy = Date.now();
  env.runtime.noteCooldown(env.account.id, 'busy-model', new WorkBuddyError('model-busy', { code: 14003 }));
  const busyEntry = env.runtime.cooldowns.get('*\0busy-model');
  assert.ok(busyEntry && busyEntry.retryAt >= beforeBusy + 119_000);

  // quota (402/14018) is per-account
  env.runtime.noteCooldown(env.account.id, 'fixture-model', new WorkBuddyError('quota', { status: 402 }));
  await env.runtime.poolWriting;

  // Reload from pool-state.json across restart
  const reopened = new WorkBuddyRuntime(env.dir);
  await reopened.start();
  t.after(() => reopened.stop());
  assert.throws(() => reopened.checkCooldown(env.account.id, 'fixture-model'), { kind: 'quota' });
  assert.throws(() => reopened.checkCooldown(env.account.id, 'busy-model'), { kind: 'model-busy' });

  // Bypass 1-min throttle for test, then reconcile depleted accounts when credits > 0
  reopened.bindEntry(env.entry);
  reopened.lastDepletedCheck.set(env.account.id, 0);
  creditTotal = 12;
  const rec = await reopened.reconcileDepletedAccounts(env.entry());
  assert.deepEqual(rec.cleared, [env.account.id]);
  assert.equal(reopened.cooldowns.has(env.account.id + '\0*'), false);

  // Clear remaining cooldown via invokeRuntime
  const cleared = await invokeRuntime(reopened, 'cooldown.clear', [{ modelId: 'busy-model' }]);
  assert.equal(cleared.ok, true);
  assert.equal(reopened.cooldowns.has('*\0busy-model'), false);
});

test('WireApi.busy batches CN models by 50 and skips Global; WireApi.models merges Global CLI + App catalogs; WireApi.probeModel sends 25k volume', async (t) => {
  const { WireApi } = await import('../src/wire.js');
  const { invokeRuntime } = await import('../src/world.js');
  const seenBusyBatches = [];
  const seenProbeBodies = [];
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/v2/chat/busy')) {
      const parsed = JSON.parse(init.body);
      seenBusyBatches.push(parsed.models);
      return jsonResponse({
        code: 0,
        data: parsed.models.map((model, i) => ({ model, busy_level: i === 0 ? 'congested' : 'idle' })),
      });
    }
    if (url.endsWith('/v2/chat/completions')) {
      const parsed = JSON.parse(init.body);
      seenProbeBodies.push(parsed);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"credit":0.72}}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/v3/config')) {
      const ua = init.headers['User-Agent'];
      if (ua === 'CLI/2.63.2 CodeBuddy/2.63.2') {
        return jsonResponse({
          code: 0,
          data: {
            models: [
              { id: 'deepseek-v4.1-flash-sg', name: 'DS Flash', maxInputTokens: 64000, maxOutputTokens: 8192, creditMultiplier: 0.03 },
              { id: 'cli-only', name: 'CLI Only', maxInputTokens: 64000, maxOutputTokens: 8192, creditMultiplier: 0.5 },
            ],
            agents: [{ name: 'cli', models: ['deepseek-v4.1-flash-sg', 'cli-only'] }],
          },
        });
      }
      return jsonResponse({
        code: 0,
        data: {
          models: [
            { id: 'deepseek-v4.1-flash-sg', name: 'DS Flash', maxInputTokens: 64000, maxOutputTokens: 8192, creditMultiplier: 0.11 },
            { id: 'hy4free', name: 'HY4 Free', maxInputTokens: 64000, maxOutputTokens: 8192, creditMultiplier: 0 },
          ],
          modelPromotions: [
            { id: 'night-free', modelIds: ['deepseek-v4.1-flash-sg'], badge: { label: '限时免费' }, priority: 10, discount: { discountedCredits: '0x', displayMode: 'replace' } },
          ],
          agents: [{ name: 'cli', models: ['deepseek-v4.1-flash-sg', 'hy4free'] }],
        },
      });
    }
    assert.fail('Unexpected URL ' + url);
  });

  // Busy batching > 50 models on CN
  const wire = new WireApi(env.entry());
  const many = Array.from({ length: 55 }, (_, i) => 'm-' + i);
  const busy = await wire.busy(credential(), many);
  assert.equal(seenBusyBatches.length, 2);
  assert.equal(seenBusyBatches[0].length, 50);
  assert.equal(seenBusyBatches[1].length, 5);
  assert.equal(busy['m-0'], 'congested');
  assert.equal(busy['m-54'], 'idle');

  // Global busy is skipped
  const globalCred = { ...credential('g'), domain: 'www.workbuddy.ai' };
  const globalEntry = { kind: 'workbuddy-native', baseUrl: 'https://www.workbuddy.ai/v2', options: { region: 'global' }, spec: { model: 'deepseek-v4.1-flash-sg', thinking: false } };
  const globalWire = new WireApi(globalEntry);
  assert.deepEqual(await globalWire.busy(globalCred, ['m-0']), {});

  // Global /v3/config merge preserves primary CLI price (0.03) + grafts desktop hy4free & promo metadata
  const merged = await globalWire.models(globalCred);
  const shared = merged.models.find((m) => m.id === 'deepseek-v4.1-flash-sg');
  assert.equal(shared.baseMultiplier, 0.03);
  assert.equal(shared.promoLabel, '限时免费');
  assert.equal(shared.isTimedFree, true);
  assert.ok(merged.models.some((m) => m.id === 'hy4free'));
  assert.ok(merged.models.some((m) => m.id === 'cli-only'));
  assert.equal(merged.priceDoc.models.find((m) => m.id === 'deepseek-v4.1-flash-sg').baseMultiplier, 0.03);
  assert.equal(merged.priceDoc.models.find((m) => m.id === 'deepseek-v4.1-flash-sg').promos[0].label, '限时免费');

  // account.probe & busy.refresh RPCs
  const probeRes = await invokeRuntime(env.runtime, 'account.probe', [{ accountId: env.account.id, modelId: 'fixture-model' }]);
  assert.equal(probeRes.ok, true);
  assert.equal(probeRes.credit, 0.72);
  assert.equal(seenProbeBodies[0].max_tokens, 1);
  assert.ok(seenProbeBodies[0].messages[1].content.length > 100_000, 'default 25k input token probe payload');

  const busyRes = await invokeRuntime(env.runtime, 'busy.refresh', [{ accountId: env.account.id }]);
  assert.equal(busyRes.ok, true);
  assert.equal(busyRes.levels['fixture-model'], 'congested');
  assert.equal(env.runtime.snapshot().busyLevels['fixture-model'], 'congested');
});

test('backup account without refreshed catalog does not fail availability and lazily refreshes in refreshReadOnlyJobs', async (t) => {
  let fetched = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/v3/config')) {
      fetched++;
      return jsonResponse({ code: 0, data: { models: [{ id: 'fixture-model', maxInputTokens: 8192, maxOutputTokens: 1024 }] } });
    }
    assert.fail('Unexpected URL ' + url);
  });
  const backup = await env.runtime.accounts.save(credential('b'), 'Backup');
  env.runtime.catalogs.clear();
  env.setEntry({
    ...env.entry(),
    options: { ...env.entry().options, pool: { mode: 'auto', memberAccountIds: [env.account.id, backup.id] } },
  });
  // Backup account without catalog must not fail availability or selectedAccount
  assert.equal(env.runtime.availability(env.entry()).ready, true);
  assert.doesNotThrow(() => env.runtime.selectedAccount(env.entry()));
  await env.runtime.refreshReadOnlyJobs();
  assert.equal(fetched, 2);
  assert.ok(env.runtime.catalogs.has(backup.id));
});

test('invokeRuntime exposes import-desktop.all, desktop.sync, transfer.export, transfer.preview, transfer.import, daily.growthActivityAll, daily.benefitsAll', async (t) => {
  const { invokeRuntime } = await import('../src/world.js');
  const env = await setup(t, async () => jsonResponse({ code: 0, data: { active: false, claimed: false, today: { is_active: true, score: 1 } } }));
  env.runtime.desktopScanner = async () => [{ id: 'cand-1', label: 'Cand 1', kind: 'desktop-info', region: 'cn' }];
  env.runtime.desktopAllImporter = async (store, cands) => ({ imported: cands.length, updated: 0, skipped: 0, errors: [], accounts: [] });
  env.runtime.desktopSyncer = async () => ({ updated: 1, skipped: 0, checked: 1, errors: [] });

  const importAllRes = await invokeRuntime(env.runtime, 'import-desktop.all');
  assert.equal(importAllRes.ok, true);
  assert.equal(importAllRes.imported, 1);

  const syncRes = await invokeRuntime(env.runtime, 'desktop.sync');
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.updated, 1);

  const exported = await invokeRuntime(env.runtime, 'transfer.export');
  assert.equal(exported.ok, true);
  assert.equal(exported.accounts.length, 1);

  const payload = JSON.stringify(exported.accounts);
  const preview = await invokeRuntime(env.runtime, 'transfer.preview', [payload]);
  assert.equal(preview.ok, true);
  assert.equal(preview.validCount, 1);

  const imported = await invokeRuntime(env.runtime, 'transfer.import', [payload]);
  assert.equal(imported.ok, true);
  assert.equal(imported.updated, 1);

  const gAct = await invokeRuntime(env.runtime, 'daily.growthActivityAll');
  assert.equal(gAct.ok, true);

  const ben = await invokeRuntime(env.runtime, 'daily.benefitsAll');
  assert.equal(ben.ok, true);
});

test('free model daily quota cooldown isolates only account+model, keeping paid fallback models available', async (t) => {
  const { WorkBuddyError } = await import('../src/errors.js');
  const env = await setup(t);
  env.runtime.catalogs.set(env.account.id, {
    accountId: env.account.id,
    models: [
      { id: 'hy4flash-free', displayName: 'Hy4 flash（限时免费）', isTimedFree: true, isFree: true, effectiveMultiplier: 0, baseMultiplier: 0.03 },
      { id: 'deepseek-v4.1-flash', displayName: 'DeepSeek-V4.1-Flash', isTimedFree: false, isFree: false, effectiveMultiplier: 0.03, baseMultiplier: 0.03 },
    ],
  });
  env.runtime.credits.set(env.account.id, { state: 'known', total: 500, asOf: new Date().toISOString(), stale: false });
  env.setEntry({
    ...env.entry(),
    spec: { model: 'hy4flash-free', thinking: false },
    options: { ...env.entry().options, fallbackModels: ['deepseek-v4.1-flash'] },
  });

  env.runtime.noteCooldown(env.account.id, 'hy4flash-free', new WorkBuddyError('quota', { code: 14018 }));
  assert.equal(env.runtime.cooldowns.has(env.account.id + '\0*'), false);
  assert.ok(env.runtime.cooldowns.has(env.account.id + '\0hy4flash-free'));
  assert.throws(() => env.runtime.checkCooldown(env.account.id, 'hy4flash-free'), { kind: 'quota' });
  assert.doesNotThrow(() => env.runtime.checkCooldown(env.account.id, 'deepseek-v4.1-flash'));

  // reconcileCredits with paid balance must NOT erase the free-model daily cap cooldown
  env.runtime.reconcileCredits(env.account.id, { state: 'known', total: 500 });
  assert.ok(env.runtime.cooldowns.has(env.account.id + '\0hy4flash-free'));

  // Provider availability stays ready because fallback model deepseek-v4.1-flash is usable
  assert.equal(env.runtime.availability(env.entry()).ready, true);
});
