import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { readHubSnapshot } from '../src/endpoint-lock.js';
import { setup, credential, request } from './helpers.mjs';
import { mountPanel, panelFixture } from './webui-harness.mjs';

async function detach(env) {
  const entry = { ...env.entry(), options: { ...env.entry().options, pool: { mode: 'manual', memberAccountIds: [] } } };
  env.setEntry(entry); await writeFile(join(env.dir, 'config.json'), JSON.stringify(entry));
  return (await readHubSnapshot(env.dir)).revision;
}
test('unreadable account can be detached by revision, locally deleted and imported again without source or remote revoke', async (t) => {
  const env = await setup(t);
  env.runtime.accounts.secrets.set(env.account.id, { state: 'unreadable', version: 0 });
  const revision = await detach(env);
  await assert.rejects(() => env.runtime.removeAccount({ accountId: env.account.id, expectedRevision: '0'.repeat(64) }), { kind: 'configuration' });
  assert.equal(env.runtime.accounts.rows.length, 1);
  const result = await env.runtime.removeAccount({ accountId: env.account.id, expectedRevision: revision });
  assert.equal(result.removed, true); assert.equal(result.remoteRevoked, false);
  assert.equal(env.runtime.accounts.rows.length, 0);
  await assert.rejects(() => access(join(env.dir, 'credentials', env.account.id + '.bin')), { code: 'ENOENT' });
  const replacement = await env.runtime.accounts.save(credential('b'), 'Replacement');
  assert.notEqual(replacement.id, env.account.id);
  assert.equal(JSON.parse(await readFile(join(env.dir, 'accounts.json'), 'utf8')).accounts[0].id, replacement.id);
});
test('delete blocks new leases, cancels in-flight transport and waits before removing local files', async (t) => {
  let started; const begun = new Promise((done) => { started = done; });
  const env = await setup(t, async () => { started(); return new Promise(() => {}); });
  const response = env.client.respond(request), rejected = assert.rejects(response, { kind: 'cancelled' });
  await begun;
  const revision = await detach(env);
  await env.runtime.removeAccount({ accountId: env.account.id, expectedRevision: revision });
  await rejected;
  assert.equal(env.runtime.accounts.rows.length, 0);
  assert.equal(env.runtime.inFlight.size, 0);
});
test('account deletion refuses still-referenced pool members and corrupt-store reset is explicit', async (t) => {
  const env = await setup(t);
  await writeFile(join(env.dir, 'config.json'), JSON.stringify(env.entry()));
  const before = await readHubSnapshot(env.dir);
  await assert.rejects(() => env.runtime.removeAccount({ accountId: env.account.id,
    expectedRevision: before.revision }), { kind: 'configuration' });
  const revision = await detach(env);
  env.runtime.accounts.error = 'account-metadata-invalid';
  const result = await env.runtime.removeAccount({ reset: true, expectedRevision: revision });
  assert.equal(result.reset, true); assert.equal(env.runtime.accounts.error, null);
  assert.deepEqual(env.runtime.accounts.rows, []);
});
test('panel deletes only after a successful Hub CAS unlink and forwards the returned revision', async (t) => {
  const data = panelFixture(), order = [];
  data.detail.entry.options = { pool: { mode: 'manual', memberAccountIds: [data.snapshot.accounts[0].id], manualAccountId: data.snapshot.accounts[0].id } };
  const panel = await mountPanel(t, async ({ path, method, body }) => {
    if (path.endsWith('/save') && method === 'POST') {
      order.push('unlink'); assert.equal(body.expectedRevision, 'fixture-revision');
      assert.deepEqual(body.entry.options.pool.memberAccountIds, []);
      data.detail.entry = body.entry; data.detail.revision = 'fixture-detached'; return data.detail;
    }
    if (path.endsWith('/account.delete')) {
      order.push('delete'); assert.equal(body.args[0].expectedRevision, 'fixture-detached');
      data.snapshot.accounts = []; return { removed: true };
    }
    return path === '/api/providers' ? data.list : path.includes('/snapshot?') ? data.snapshot : data.detail;
  });
  await panel.button('退出并删除本地账号').click();
  assert.deepEqual(order, ['unlink', 'delete']);
  assert.match(panel.note.textContent, /本地账号已删除/);
});
