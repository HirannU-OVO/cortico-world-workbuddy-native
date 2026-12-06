import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkBuddyRuntime } from '../src/runtime.js';
import { fakeNative, tempDir, setup } from './helpers.mjs';

const duplicate = { id: '00000000-0000-4000-8000-000000000001', alias: 'Fixture', region: 'cn' };
for (const [label, doc] of [['null', null], ['array', []], ['null account', { schemaVersion: 1, accounts: [null] }],
  ['primitive account', { schemaVersion: 1, accounts: [1] }], ['duplicate identity', { schemaVersion: 1, accounts: [duplicate, duplicate] }]]) {
  test('legal JSON with bad account schema (' + label + ') degrades visibly without throwing or rewriting', async (t) => {
    fakeNative(); const dir = await tempDir('bad-state-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const bytes = JSON.stringify(doc); await writeFile(join(dir, 'accounts.json'), bytes);
    const runtime = new WorkBuddyRuntime(dir); await runtime.start();
    assert.equal(runtime.snapshot().accountStoreError, 'account-metadata-invalid');
    assert.equal(runtime.doctor().checks.find((row) => row.key === 'accounts').status, 'error');
    assert.equal(await readFile(join(dir, 'accounts.json'), 'utf8'), bytes);
    await runtime.stop();
  });
}
test('null/malformed encrypted credential documents mark only their account unreadable and retain recovery', async (t) => {
  const env = await setup(t);
  for (const doc of [null, [], { schemaVersion: 1, version: 1, credential: [] }, { schemaVersion: 1, version: 0, credential: {} }]) {
    await writeFile(join(env.dir, 'credentials', env.account.id + '.bin'), env.runtime.accounts.vault.backend.encrypt(JSON.stringify(doc)));
    const reopened = new WorkBuddyRuntime(env.dir); await reopened.start();
    assert.equal(reopened.snapshot().accounts[0].state, 'unreadable');
    assert.equal(reopened.doctor().checks.find((row) => row.key === 'accounts').status, 'error');
    await reopened.stop();
  }
});
test('catalog, health, price and progress null documents are isolated errors and leave chat credentials intact', async (t) => {
  const env = await setup(t);
  for (const file of ['catalog.json', 'health.json', 'catalog-prices.json', 'daily-tasks.json']) await writeFile(join(env.dir, file), 'null');
  const reopened = new WorkBuddyRuntime(env.dir); await reopened.start();
  const status = reopened.snapshot();
  assert.equal(status.accounts[0].state, 'ready');
  assert.equal(status.catalogError, 'catalog-unreadable'); assert.equal(status.healthError, 'health-unreadable');
  assert.equal(status.priceError, 'prices-unreadable'); assert.equal(status.activities.error, 'daily-progress-unreadable');
  for (const file of ['catalog.json', 'health.json', 'catalog-prices.json', 'daily-tasks.json']) assert.equal(await readFile(join(env.dir, file), 'utf8'), 'null');
  await reopened.stop();
});
test('cache/progress readers whitelist DTO fields instead of reflecting injected credential-shaped properties', async (t) => {
  const env = await setup(t), accountId = env.account.id, now = new Date().toISOString();
  // activities.js 按本地日历（localDayKey）判断跨日，测试数据也必须用本地日，否则本地一过 00:00 就被判成 stale（2026-12-06 修）
  const clock = new Date();
  const day = [clock.getFullYear(), String(clock.getMonth() + 1).padStart(2, '0'), String(clock.getDate()).padStart(2, '0')].join('-');
  await writeFile(join(env.dir, 'catalog.json'), JSON.stringify({ schemaVersion: 1, accounts: [{ accountId, models: [
    { id: 'fixture-model', accessToken: 'fixture-cache-leak' }], accessToken: 'fixture-cache-leak' }] }));
  await writeFile(join(env.dir, 'health.json'), JSON.stringify({ schemaVersion: 1, credits: [{ accountId, state: 'known', total: 8,
    knownSubtotal: 8, packages: [], asOf: now, accessToken: 'fixture-cache-leak' }] }));
  await writeFile(join(env.dir, 'daily-tasks.json'), JSON.stringify({ schemaVersion: 1, items: [{ key: [accountId, 'checkin', '', day].join(':'),
    accountId, region: 'cn', day, cycle: day, kind: 'checkin', tier: null, status: 'pending', lastAttemptAt: now,
    lastSuccessAt: null, nextAt: 0, creditGranted: null, energyGranted: null, accessToken: 'fixture-cache-leak' }] }));
  const reopened = new WorkBuddyRuntime(env.dir); await reopened.start();
  assert.ok(!JSON.stringify(reopened.snapshot()).includes('fixture-cache-leak'));
  assert.equal(reopened.snapshot().accounts[0].credits.total, 8);
  assert.equal(reopened.snapshot().accounts[0].credits.stale, true);
  assert.equal(reopened.snapshot().activities.progress[0].status, 'pending');
  await reopened.stop();
});
