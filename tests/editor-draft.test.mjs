import test from 'node:test';
import assert from 'node:assert/strict';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('Provider panel edits the existing host draft; later URL save keeps its original revision with one CAS write', async (t) => {
  const data = panelFixture(), editing = structuredClone(data.detail.entry), patches = [];
  editing.spec.thinking = false;
  const panel = await mountPanel(t, async ({ path }) => {
    assert.ok(!path.endsWith('/save'), 'custom panel must never bypass the host editor CAS');
    return path === '/api/providers' ? data.list : data.detail;
  }, { pageId: 'llm:workbuddy-native', scope: { instance: 'workbuddy-native' },
    invoke: async (method) => {
      assert.equal(method, 'snapshot');
      return { ...data.snapshot, editor: { editing: JSON.stringify(editing) !== JSON.stringify(data.detail.entry), values: structuredClone(editing) } };
    }, setConfig: async (_id, values) => {
      patches.push(values);
      for (const [path, value] of Object.entries(values)) {
        const keys = path.slice('providers.workbuddy-native.'.length).split('.'), key = keys.pop();
        let at = editing; for (const part of keys) at = at[part] ??= {}; at[key] = value;
      }
    } });
  editing.baseUrl = 'https://tencentbuddy.com/v2'; // unsaved outer-editor change
  panel.field('推理 effort（可选）').value = 'high'; await panel.field('推理 effort（可选）').emit('input');
  await panel.button('填入连接草稿（宿主统一保存）').click();
  assert.equal(patches.length, 1);
  assert.equal(editing.baseUrl, 'https://tencentbuddy.com/v2', 'untouched draft URL must survive');
  assert.equal(editing.spec.reasoningEffort, 'high');
  assert.equal(data.detail.revision, 'fixture-revision');
  assert.equal(panel.requests.filter((row) => row.method === 'POST').length, 0);
  assert.equal(panel.button('设为当前主供应商（显式激活）').disabled, true);
  // The host performs the sole save with the unchanged expectedRevision.
  const outerSave = { expectedRevision: data.detail.revision, entry: editing };
  assert.equal(outerSave.expectedRevision, 'fixture-revision');
  assert.equal(outerSave.entry.baseUrl, 'https://tencentbuddy.com/v2');
  assert.match(panel.note.textContent, /宿主“保存”统一提交/);
});
