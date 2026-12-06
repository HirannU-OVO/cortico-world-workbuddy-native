import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('custom model/native settings expose actual supported fields and save them in one entry', async (t) => {
  const data = panelFixture(); data.detail.entry.spec.thinking = false;
  let saved;
  const panel = await mountPanel(t, async ({ path, method, body }) => {
    if (path.endsWith('/save') && method === 'POST') { saved = body.entry; data.detail.entry = saved; return data.detail; }
    return path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail;
  });
  for (const [label, value] of [['推理 effort（可选）', 'high'], ['Temperature（0–2，可选）', '0.5'],
    ['最大输出 tokens（可选）', '2048'], ['上下文窗口 tokens（可选）', '16384'], ['请求超时毫秒（1000–600000，可选）', '45000']]) {
    const field = panel.field(label); assert.ok(field); field.value = value; await field.emit('input');
  }
  panel.field('启用推理').checked = true; await panel.field('启用推理').emit('change');
  await panel.button('保存账号和模型').click();
  assert.equal(saved.spec.thinking, true); assert.equal(saved.spec.reasoningEffort, 'high');
  assert.equal(saved.spec.temperature, 0.5); assert.equal(saved.spec.maxTokens, 2048); assert.equal(saved.spec.contextWindow, 16384);
  assert.equal(saved.options.requestTimeoutMs, 45000);
  assert.doesNotThrow(() => WORKBUDDY_PROVIDER.validateEntry(saved));
});
test('native config groups and backend validators reject invalid region, billing URL, timeout and model dimensions', () => {
  const entry = { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', spec: { model: 'fixture', thinking: false } };
  const schema = WORKBUDDY_PROVIDER.config('fixture', entry, 'zh')[0].schema;
  for (const name of ['region', 'billingBaseUrl', 'requestTimeoutMs']) assert.ok(schema.properties['providers.fixture.options.' + name]);
  for (const options of [{ region: 'other' }, { billingBaseUrl: 'http://evil.test' }, { requestTimeoutMs: 0 }])
    assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({ ...entry, options }));
  for (const spec of [{ temperature: 3 }, { maxTokens: -1 }, { maxTokens: 4096, contextWindow: 2048 }])
    assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({ ...entry, spec: { ...entry.spec, ...spec } }));
});
