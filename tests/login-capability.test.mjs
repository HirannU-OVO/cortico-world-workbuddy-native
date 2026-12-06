import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeFacts } from '../src/native-host.js';
import { setup, fakeNative } from './helpers.mjs';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('unpatched Core+DPAPI enables panel-browser-qr login even when canOpenExternal is false', async (t) => {
  const env = await setup(t);
  const host = fakeNative(), previous = host.canOpenExternal;
  host.canOpenExternal = false;
  t.after(() => { host.canOpenExternal = previous; });
  assert.equal(nativeFacts().canLogin, true);
  assert.equal(nativeFacts().loginMode, process.type === 'browser' ? 'electron-main' : 'panel-browser-qr');
  assert.equal(env.runtime.snapshot(env.entry()).native.canLogin, true);
});
test('headless panel disables OAuth when canLogin is false and offers supported encrypted import', async (t) => {
  const data = panelFixture(); data.snapshot.native.canLogin = false;
  const panel = await mountPanel(t, async ({ path }) => path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail);
  assert.equal(panel.button('原生网页登录').disabled, true);
  assert.equal(panel.button('查找本机可导入账号').disabled, false);
  assert.equal(panel.button('导入本机 CodeBuddy 登录态').disabled, true, 'explicit candidate required');
  assert.match(panel.nodes.find((node) => node.classes.has('wb-native-capabilities')).textContent, /一次性本机账号导入/);
});
test('login configuration uses the same saved-file fallback without a Provider reader', async (t) => {
  const env = await setup(t);
  env.runtime.entryReader = null;
  await writeFile(join(env.dir, 'config.json'), JSON.stringify(env.entry()));
  fakeNative(async () => { throw new Error('fixture transport stopped at first request'); });
  await assert.rejects(() => env.runtime.startLogin('Fixture'), (error) => error.kind === 'network');
  assert.equal(env.runtime.loginState.phase, 'error');
});
