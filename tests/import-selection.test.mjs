import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { discoverDesktopCandidates, importDesktopSession } from '../src/desktop-import.js';
import { AccountStore } from '../src/accounts.js';
import { fakeNative, tempDir } from './helpers.mjs';

test('both regions present: discovery filters the endpoint region; selected import validates brand and leaks no credentials', async (t) => {
  fakeNative(); const root = await tempDir('import-selection-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = join(root, 'source');
  for (const region of ['cn', 'global']) {
    await mkdir(join(vault, region), { recursive: true });
    await writeFile(join(vault, region, 'a.json'), JSON.stringify({ auth: { accessToken: 'fixture-' + region,
      refreshToken: 'fixture-refresh-' + region, domain: region === 'cn' ? 'www.workbuddy.cn' : 'www.workbuddy.ai' },
      account: { uid: 'fixture-' + region } }));
  }
  const candidates = await discoverDesktopCandidates({ region: 'global', dsh: { roots: [vault] }, desktop: { roots: [] } });
  assert.equal(candidates.length, 1); assert.equal(candidates[0].region, 'global');
  const store = new AccountStore(join(root, 'state')); await store.open();
  await assert.rejects(() => importDesktopSession(store, 'Fixture', { region: 'global' }), { kind: 'configuration' });
  await assert.rejects(() => importDesktopSession(store, 'Fixture', { candidate: candidates[0], region: 'cn' }), { kind: 'configuration' });
  const result = await importDesktopSession(store, 'Chosen global', { candidate: candidates[0], region: 'global',
    entry: { baseUrl: 'https://www.workbuddy.ai/v2', options: { region: 'global' } } });
  assert.equal(result.account.alias, 'Chosen global'); assert.equal(result.account.region, 'global');
  assert.equal((await readdir(join(vault, 'cn'))).length, 1);
  assert.equal((await readdir(join(vault, 'global'))).length, 1);
});
test('selected candidate modified after discovery must be rescanned before any credential save', async (t) => {
  fakeNative(); const root = await tempDir('import-stale-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'source/cn'), { recursive: true });
  const file = join(root, 'source/cn/a.json'); await writeFile(file, '{}');
  const [candidate] = await discoverDesktopCandidates({ region: 'cn', dsh: { roots: [join(root, 'source')] }, desktop: { roots: [] } });
  await writeFile(file, '{"changed":true}');
  const store = new AccountStore(join(root, 'state')); await store.open();
  await assert.rejects(() => importDesktopSession(store, '', { candidate, region: 'cn' }), { kind: 'configuration' });
  assert.equal(store.rows.length, 0);
});
