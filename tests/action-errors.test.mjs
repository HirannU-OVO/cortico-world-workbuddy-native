import test from 'node:test';
import assert from 'node:assert/strict';
import { invokeRuntime } from '../src/world.js';
import { WorkBuddyError } from '../src/errors.js';
import { setup } from './helpers.mjs';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('models.refresh has an explicit sanitized failure contract and retains its cache', async (t) => {
  const env = await setup(t);
  const before = structuredClone([...env.runtime.catalogs]);
  env.runtime.refreshModels = async () => { throw new WorkBuddyError('auth-invalid', { refreshed: true, retried: true }); };
  const result = await invokeRuntime(env.runtime, 'models.refresh');
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'auth-invalid');
  assert.equal(result.error.refreshed, true);
  assert.equal(result.error.retried, true);
  assert.equal(result.cacheRetained, true);
  assert.deepEqual([...env.runtime.catalogs], before);
});
test('panel never turns an HTTP-200 action failure into an accepted/success message', async (t) => {
  const data = panelFixture();
  const panel = await mountPanel(t, async ({ path, method }) => {
    if (path.includes('/models.refresh') && method === 'POST') return { ok: false,
      error: { message: 'fixture-catalog-denied', refreshed: true, retried: true }, cacheRetained: true };
    return path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail;
  });
  await panel.button('刷新本账号目录').click();
  assert.doesNotMatch(panel.note.textContent, /fixture-catalog-denied/);
  assert.match(panel.note.textContent, /操作未完成/);
  const details = panel.nodes.find((node) => node.classes.has('wb-error-details'));
  assert.equal(details.hidden, false);
  assert.equal(details.open, undefined, 'raw error stays collapsed until explicitly opened');
  assert.match(details.children.find((node) => node.tagName === 'pre').textContent, /fixture-catalog-denied/);
  assert.match(panel.note.textContent, /保留上次目录缓存/);
  assert.ok(panel.note.classes.has('bad'));
  assert.doesNotMatch(panel.note.textContent, /操作已受理|操作成功|目录已刷新/);
});
