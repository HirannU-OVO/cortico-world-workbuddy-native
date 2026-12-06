import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, rm } from 'node:fs/promises';
import { WorkBuddyRuntime } from '../src/runtime.js';
import { fakeNative, tempDir, credential } from './helpers.mjs';

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
test('stop owns and waits an accepted import scan; late results cannot save or publish done after restart', async (t) => {
  fakeNative();
  const dir = await tempDir('import-epoch-'), begun = deferred(), gate = deferred();
  const runtime = new WorkBuddyRuntime(dir, { desktopImporter: async (store, alias, { valid, signal }) => {
    begun.resolve(); await gate.promise;
    assert.equal(signal.aborted, true);
    return { account: await store.save(credential(), alias, valid) };
  } });
  t.after(async () => { gate.resolve(); await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();
  runtime.importCandidates.set('fixture-candidate', { region: 'cn' });
  const importing = runtime.importDesktop({ candidateId: 'fixture-candidate' }, { kind: 'workbuddy-native' });
  const rejected = assert.rejects(importing, { kind: 'cancelled' });
  await begun.promise;
  let stopped = false;
  const stopping = runtime.stop().then(() => { stopped = true; });
  await new Promise((done) => setTimeout(done, 2));
  assert.equal(stopped, false, 'stop must await the accepted importer and its writes');
  gate.resolve(); await stopping; await rejected;
  assert.equal(runtime.accounts.rows.length, 0);
  assert.equal(runtime.loginState.phase, 'cancelled');
  assert.equal(runtime.tasks.size, 0);
  assert.deepEqual(await readdir(dir), []);
  await runtime.start();
  assert.notEqual(runtime.loginState.phase, 'done');
});
test('cancel-login cancels an import before its credential commit', async (t) => {
  fakeNative();
  const dir = await tempDir('import-cancel-'), begun = deferred(), gate = deferred();
  const runtime = new WorkBuddyRuntime(dir, { desktopImporter: async (store, alias, { valid }) => {
    begun.resolve(); await gate.promise; return { account: await store.save(credential(), alias, valid) };
  } });
  t.after(async () => { gate.resolve(); await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start(); runtime.importCandidates.set('fixture-candidate', { region: 'cn' });
  const importing = runtime.importDesktop({ candidateId: 'fixture-candidate' }, { kind: 'workbuddy-native' });
  const rejected = assert.rejects(importing, { kind: 'cancelled' });
  await begun.promise; runtime.cancelLogin(); gate.resolve(); await rejected;
  assert.equal(runtime.accounts.rows.length, 0);
  assert.equal(runtime.loginState.phase, 'cancelled');
});
