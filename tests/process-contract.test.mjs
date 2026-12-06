import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFacts } from '../src/native-host.js';
import { inspectDeployment } from '../scripts/acceptance.mjs';
import { setup } from './helpers.mjs';
import { panelFixture } from './webui-harness.mjs';

test('native facts report the actual process and selected encryption backend rather than the fixture declaration', async (t) => {
  const env = await setup(t), facts = nativeFacts();
  assert.equal(facts.main, process.type === 'browser');
  assert.equal(facts.process.type, process.type ?? 'node');
  assert.equal(facts.encryptionBackend, env.runtime.accounts.vault.backend.name);
  const doctor = env.runtime.doctor(env.entry());
  assert.equal(doctor.checks.find((row) => row.key === 'process-mode').status, 'ok');
  if (process.type !== 'browser') {
    assert.equal(doctor.checks.find((row) => row.key === 'main').status, 'warn');
    assert.equal(env.runtime.snapshot(env.entry()).native.originalMainTargetMet, false);
  }
});
test('deployment acceptance permits Core+DPAPI but rejects split World/Provider runtimes or PIDs', async () => {
  const data = panelFixture(); data.list.active = 'workbuddy-native'; data.list.providers[0].active = true;
  let provider = structuredClone(data.snapshot);
  const api = async (path) => path === '/api/providers' ? data.list : path.includes('/llm%3A') ? provider : path.includes('/snapshot?') ? data.snapshot : data.detail;
  assert.equal((await inspectDeployment(api, 'workbuddy-native')).accepted, true);
  provider.runtimeId = 'fixture-split-runtime';
  assert.equal((await inspectDeployment(api, 'workbuddy-native')).accepted, false);
  provider = structuredClone(data.snapshot); provider.process.pid++;
  assert.equal((await inspectDeployment(api, 'workbuddy-native')).accepted, false);
  provider = structuredClone(data.snapshot); data.snapshot.native.mode = 'configured-in-process';
  assert.equal((await inspectDeployment(api, 'workbuddy-native')).accepted, false, 'fake/custom encryption is not native deployment acceptance');
});
