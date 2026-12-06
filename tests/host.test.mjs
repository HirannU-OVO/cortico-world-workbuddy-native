import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { tempDir, logger } from './helpers.mjs';
import { WorkBuddyWorld } from '../src/world.js';
import { WebUiPageRegistry } from 'cortico/web/webui-pages.ts';
import WORLD, { WORKBUDDY_PROVIDER } from '../src/index.js';
import { registerProviderModules, providerModules } from 'cortico/providers/registry.ts';

test('unmodified host GET gate rejects desktop import before scanning or writing; POST invokes it once', async (t) => {
  const dir = await tempDir('get-import-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  let scans = 0;
  const world = Object.assign(Object.create(WorkBuddyWorld.prototype), {
    endpoint: 'fixture', runtime: {
      running: true, entryReader: () => ({}),
      importDesktop: async () => { scans++; await writeFile(resolve(dir, 'fixture.bin'), 'fixture-ciphertext'); return { imported: true }; },
    },
  });
  const registry = new WebUiPageRegistry({ log: logger, sources: () => [{ id: 'world:fixture',
    contribute: () => ({ id: 'world:fixture', ...world.webUi() }) }], capabilities: () => ({}), assets: {} });
  const denied = await registry.invoke('world:fixture', 'status', 'import-desktop', [], 'get');
  assert.equal(denied.ok, false);
  assert.equal(denied.failure.kind, 'method-not-allowed');
  assert.equal(scans, 0);
  assert.deepEqual(await readdir(dir), []);
  for (const method of ['import-desktop.scan', 'credits.refresh', 'activities.refresh', 'daily.checkinAll', 'daily.claimAll', 'benefits.claim', 'prices.refresh', 'queue.refresh', 'account.delete', 'account.rename', 'jobs.configure']) {
    const blocked = await registry.invoke('world:fixture', 'status', method, [], 'get');
    assert.equal(blocked.ok, false, method + ' must stay POST-only');
    assert.equal(blocked.failure.kind, 'method-not-allowed');
  }
  const accepted = await registry.invoke('world:fixture', 'status', 'import-desktop', [], 'post');
  assert.equal(accepted.ok, true);
  assert.equal(scans, 1);
  assert.deepEqual(await readdir(dir), ['fixture.bin']);
});

test('API 6 World/Provider contracts, generated describe and one explicit registration', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const describe = JSON.parse(await readFile(new URL('../describe.json', import.meta.url), 'utf8'));
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(WORLD.id, 'workbuddy-native');
  assert.equal(WORLD.defaults().enabled, false);
  assert.deepEqual(describe, WORLD.describe);
  assert.deepEqual(describe.events, []);
  assert.deepEqual(describe.tools.map((tool) => tool.name), ['workbuddy_status', 'workbuddy_doctor']);
  registerProviderModules([WORKBUDDY_PROVIDER]);
  assert.equal(providerModules.filter((module) => module.id === 'workbuddy-native').length, 1);
  assert.throws(() => registerProviderModules([WORKBUDDY_PROVIDER]));
});
