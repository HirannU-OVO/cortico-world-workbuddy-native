import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectDeployment, verifyGenerationEvidence } from '../scripts/acceptance.mjs';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('panel labels current deployment and configured/inactive endpoint; activation requires a deliberate confirmed click', async (t) => {
  const data = panelFixture();
  const panel = await mountPanel(t, async ({ path, method }) => {
    if (path === '/api/providers') return data.list;
    if (path.endsWith('/snapshot?args=%5B%5D')) return data.snapshot;
    if (path.endsWith('/activate') && method === 'POST') {
      data.list.active = 'workbuddy-native'; data.list.providers[0].active = true; return { ok: true };
    }
    if (path === '/api/providers/workbuddy-native') return data.detail;
    assert.fail('Unexpected fixture route: ' + path);
  });
  const state = panel.nodes.find((node) => node.classes.has('wb-native-endpoint'));
  assert.match(state.textContent, /当前主供应商：fixture-other/);
  assert.match(state.textContent, /已配置但未激活/);
  assert.equal(panel.requests.filter((row) => row.method === 'POST').length, 0);
  const activate = panel.button('设为当前主供应商（显式激活）');
  panel.ctx.ui.confirm = async () => false;
  await activate.click();
  assert.equal(panel.requests.filter((row) => row.path.endsWith('/activate')).length, 0);
  panel.ctx.ui.confirm = async () => true;
  await activate.click();
  assert.equal(panel.requests.filter((row) => row.path.endsWith('/activate')).length, 1);
  assert.match(state.textContent, /此端点：当前主供应商/);
});

test('acceptance checks deployment adoption before any diagnostic and never activates', async () => {
  const data = panelFixture(), paths = [];
  const api = async (path) => { paths.push(path); return path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail; };
  const result = await inspectDeployment(api, 'workbuddy-native');
  assert.equal(result.adopted, false);
  assert.equal(result.ready, true);
  assert.equal(result.accepted, false);
  assert.equal(paths.length, 4);
  assert.ok(paths.every((path) => !/activate|test/.test(path)));
  data.list.active = 'workbuddy-native'; data.list.providers[0].active = true;
  assert.equal((await inspectDeployment(api, 'workbuddy-native')).accepted, true);
});

test('generation acceptance rejects diagnostics, old-model/fork origin and mismatched native success', () => {
  const data = panelFixture();
  const evidence = { origin: { module: 'workbuddy-native', instance: 'workbuddy-native', model: 'fixture-model' },
    attempts: [{ generationId: 'fixture-generation', purpose: 'generation', outcome: 'completed' }] };
  evidence.attempts[0].origin = evidence.origin;
  evidence.response = { status: 'completed', model: 'fixture-model' };
  data.snapshot.generation.lastSuccess = { generationId: 'fixture-generation', purpose: 'generation', model: 'fixture-model', responseModel: 'fixture-model',
    sessionId: 'fixture-main', origin: evidence.origin };
  assert.equal(verifyGenerationEvidence(evidence, data.snapshot, 'workbuddy-native', 'fixture-model', 'fixture-main'), true);
  assert.equal(verifyGenerationEvidence({ ...evidence, origin: { ...evidence.origin, instance: 'fixture-fork-old' } }, data.snapshot, 'workbuddy-native', 'fixture-model', 'fixture-main'), false);
  assert.equal(verifyGenerationEvidence({ ...evidence, attempts: [{ ...evidence.attempts[0], purpose: 'diagnostic' }] }, data.snapshot, 'workbuddy-native', 'fixture-model', 'fixture-main'), false);
  assert.equal(verifyGenerationEvidence(evidence, data.snapshot, 'workbuddy-native', 'old-model', 'fixture-main'), false);
});
