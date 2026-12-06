import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setup } from './helpers.mjs';
import { cleanAlias } from '../src/accounts.js';
import { mountPanel, panelFixture } from './webui-harness.mjs';

test('local rename changes only alias metadata and preserves ciphertext/version', async (t) => {
  const env = await setup(t), file = join(env.dir, 'credentials', env.account.id + '.bin');
  const before = await readFile(file), version = env.runtime.accounts.credential(env.account.id).version;
  const result = await env.runtime.renameAccount({ accountId: env.account.id, alias: '  新别名  ' });
  assert.equal(result.alias, '新别名'); assert.equal(env.runtime.snapshot().accounts[0].alias, '新别名');
  assert.deepEqual(await readFile(file), before); assert.equal(env.runtime.accounts.credential(env.account.id).version, version);
});
test('aliases reject overlength, control characters and invalid types before OAuth/import/credential writes', async (t) => {
  const env = await setup(t);
  for (const alias of ['x'.repeat(81), 'line\nbreak', []]) {
    assert.throws(() => cleanAlias(alias), { kind: 'invalid-alias' });
    await assert.rejects(() => env.runtime.startLogin(alias), { kind: 'invalid-alias' });
    await assert.rejects(() => env.runtime.importDesktop({ candidateId: 'not-selected', alias }), { kind: 'invalid-alias' });
  }
  assert.throws(() => cleanAlias('', { required: true }), { kind: 'invalid-alias' });
  assert.equal(env.runtime.accounts.credential(env.account.id).version, 1);
});
test('actual import button sends the trimmed local alias with the explicitly chosen candidate', async (t) => {
  const data = panelFixture(); let received;
  const panel = await mountPanel(t, async ({ path, method, body }) => {
    if (path.endsWith('/import-desktop.scan')) return { ok: true, candidates: [{ id: 'fixture-candidate', label: 'Fixture source', region: 'cn' }] };
    if (path.endsWith('/import-desktop') && method === 'POST') { received = body.args[0]; return { imported: true, alias: received.alias }; }
    return path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail;
  });
  panel.field('本地账号别名').value = '  我的别名  ';
  await panel.button('查找本机可导入账号').click();
  panel.field('导入来源候选').value = 'fixture-candidate'; await panel.field('导入来源候选').emit('change');
  await panel.button('导入本机 CodeBuddy 登录态').click();
  assert.deepEqual(received, { candidateId: 'fixture-candidate', alias: '我的别名' });
});
