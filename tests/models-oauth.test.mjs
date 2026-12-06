import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseModelDirectory } from '../src/models.js';
import { loginUrl } from '../src/urls.js';
import { WorkBuddyRuntime } from '../src/runtime.js';
import { fakeNative, tempDir, fixture, jsonResponse } from './helpers.mjs';

const tick = () => new Promise((done) => setTimeout(done, 1));
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await tick(); } assert.fail('Fixture did not settle'); }

test('recorded dynamic roster honours cli membership, rejects media/disabled/routers, keeps only a present selection', async () => {
  const raw = JSON.parse(await fixture('catalog.json'));
  assert.deepEqual(parseModelDirectory(raw).map((model) => model.id), ['fixture-a']);
  assert.deepEqual(parseModelDirectory(raw, 'fixture-b').map((model) => model.id), ['fixture-a', 'fixture-b']);
  assert.deepEqual(parseModelDirectory(raw, 'missing-model').map((model) => model.id), ['fixture-a']);
  assert.throws(() => parseModelDirectory({ models: [] }));
  assert.throws(() => parseModelDirectory({}));
  assert.equal(loginUrl('https://www.codebuddy.cn/login?state=fixture-state', 'cn'),
    'https://www.codebuddy.cn/login?state=fixture-state');
  assert.throws(() => loginUrl('https://codebuddy.cn.evil.test/login?state=fixture-state', 'cn'));
});

test('startLogin returns waiting verificationUri without openExternal in Node Core child, keeps credentials out of DTOs, and writes only ciphertext', async (t) => {
  const requests = [], opened = [];
  const host = fakeNative(async (url, init) => {
    requests.push({ url, init });
    assert.equal(init.redirect, 'error');
    if (url.includes('/auth/state?')) return jsonResponse({ code: 0, data: { state: 'fixture-login-state',
      authUrl: 'https://www.codebuddy.cn/login?state=fixture-login-state' } });
    if (url.includes('/auth/token?')) return jsonResponse({ code: 0, data: { accessToken: 'fixture-oauth-access',
      refreshToken: 'fixture-oauth-refresh', domain: 'codebuddy.cn', expiresIn: 3600 } });
    if (url.endsWith('/plugin/account')) return jsonResponse({ code: 0, data: { uid: 'fixture-oauth-uid' } });
    if (url.endsWith('/get-user-resource')) return jsonResponse({ code: 0, data: { Response: { Data: { Accounts: [], TotalCount: 0 } } } });
    if (url.endsWith('/v3/config')) return jsonResponse({ code: 0, data: { models: [{ id: 'fixture-model', maxInputTokens: 8192, maxOutputTokens: 1024 }] } });
    throw new Error('Unrecorded request: ' + url);
  });
  const previousOpen = host.openExternal;
  host.openExternal = async (url) => { opened.push(url); };
  const dir = await tempDir(), runtime = new WorkBuddyRuntime(dir);
  runtime.bindEntry(() => ({ kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' }, spec: { model: 'fixture-model', thinking: false } }));
  t.after(async () => { host.openExternal = previousOpen; await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();
  const reply = await runtime.startLogin('Fixture alias');
  assert.equal(reply.phase, 'waiting');
  assert.equal(reply.verificationUri, 'https://www.codebuddy.cn/login?state=fixture-login-state');
  assert.ok(typeof reply.loginId === 'string' && reply.loginId.length > 0);
  assert.ok(Number.isFinite(reply.expiresAtMs) && reply.expiresAtMs > Date.now());
  assert.equal(opened.length, 0, 'Node Core child must not invoke openExternal directly');

  await until(() => runtime.loginState.phase === 'done');
  const snapshot = JSON.stringify({ reply, snapshot: runtime.snapshot() });
  for (const secret of ['fixture-oauth-access', 'fixture-oauth-refresh', 'fixture-oauth-uid']) assert.ok(!snapshot.includes(secret));
  assert.equal(runtime.snapshot().login.verificationUri, undefined);
  assert.ok(requests.length >= 3);
  const id = runtime.accounts.rows[0].id;
  assert.ok(!(await readFile(join(dir, 'credentials', id + '.bin'))).includes(Buffer.from('fixture-oauth-access')));
  assert.equal(runtime.loginState.joinedPool, false);
});

test('OAuth cancel/stop rejects late tokens without reviving account files or timers', async (t) => {
  let finish, waiting = false;
  fakeNative(async (url) => {
    if (url.includes('/auth/state?')) return jsonResponse({ code: 0, data: { state: 'fixture-pending' } });
    waiting = true;
    return new Promise((done) => { finish = done; });
  });
  const dir = await tempDir(), runtime = new WorkBuddyRuntime(dir);
  runtime.bindEntry(() => ({ kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' } }));
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  await runtime.start();
  await runtime.startLogin('Fixture');
  await until(() => waiting);
  runtime.cancelLogin();
  await runtime.stop();
  finish(jsonResponse({ code: 0, data: { accessToken: 'fixture-late-access', refreshToken: 'fixture-late-refresh', domain: 'codebuddy.cn' } }));
  await tick();
  assert.equal(runtime.accounts.rows.length, 0);
  assert.equal(runtime.tasks.size, 0);
  assert.deepEqual(await readdir(dir), []);
});
