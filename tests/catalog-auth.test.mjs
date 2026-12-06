import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setup, credential, jsonResponse } from './helpers.mjs';

const directory = () => jsonResponse({ code: 0, data: { models: [
  { id: 'fixture-model', maxInputTokens: 8192, maxOutputTokens: 1024 },
] } });
for (const expired of [true, false]) test('catalog initialization renews ' + (expired ? 'before expired-token send' : 'once after auth-invalid') + ' without Chat', async (t) => {
  let refreshes = 0, models = 0, chats = 0;
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/refresh')) {
      refreshes++;
      return jsonResponse({ code: 0, data: { accessToken: 'fixture-catalog-new', refreshToken: 'fixture-catalog-rotated', expiresIn: 3600 } });
    }
    if (url.includes('/chat/completions')) { chats++; assert.fail('Catalog must never submit Chat'); }
    models++;
    return init.headers.Authorization === 'Bearer fixture-catalog-new' ? directory() : jsonResponse({ code: 12153 });
  });
  env.runtime.catalogs.clear();
  if (expired) await env.runtime.accounts.save({ ...credential(), expiresAtMs: Date.now() - 1000 }, 'Fixture');
  const result = await env.runtime.refreshModels(env.entry());
  assert.equal(result.models[0].id, 'fixture-model');
  assert.equal(result.authentication.refreshed, true);
  assert.equal(result.authentication.retried, !expired);
  assert.equal(refreshes, 1); assert.equal(models, expired ? 1 : 2); assert.equal(chats, 0);
  assert.equal(env.runtime.accounts.credential(env.account.id).credential.refreshToken, 'fixture-catalog-rotated');
  assert.ok(!(await readFile(join(env.dir, 'credentials', env.account.id + '.bin'))).includes(Buffer.from('fixture-catalog-rotated')));
});
test('catalog auth retry is bounded and preserves the last usable cache on failure', async (t) => {
  let refreshes = 0, models = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/refresh')) { refreshes++; return jsonResponse({ code: 0, data: { accessToken: 'fixture-invalid-again' } }); }
    models++; return jsonResponse({ code: 12153 });
  });
  const before = structuredClone(env.runtime.catalogs.get(env.account.id));
  await assert.rejects(() => env.runtime.refreshModels(env.entry()), { kind: 'auth-invalid' });
  assert.equal(refreshes, 1); assert.equal(models, 2);
  assert.deepEqual(env.runtime.catalogs.get(env.account.id), before);
});
