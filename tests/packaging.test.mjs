import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';
import { runtimeFor } from '../src/runtime.js';
import { tempDir } from './helpers.mjs';

test('Provider thin entry uses a public export and exact main-package dependency', async () => {
  const main = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const provider = JSON.parse(await readFile(new URL('../provider-package/package.json', import.meta.url), 'utf8'));
  const source = await readFile(new URL('../provider-package/index.js', import.meta.url), 'utf8');
  assert.equal(provider.dependencies[main.name], main.version);
  assert.equal(provider.version, main.version);
  assert.equal(main.exports['./provider'].default, './dist/main/provider.js');
  assert.match(source, /from 'cortico-world-workbuddy-native\/provider'/);
  assert.doesNotMatch(source, /from ['"]\.\.\//);
  assert.ok(!provider.files.some((name) => /main|runtime/.test(name)));
});
test('Provider panel preserves a custom endpoint name and resolves the same runtime', async (t) => {
  const dir = await tempDir('provider-contract-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), JSON.stringify({ kind: 'workbuddy-native' }));
  const runtime = runtimeFor(dir), name = 'fixture-custom';
  const ui = WORKBUDDY_PROVIDER.webUi({ entries: () => [{ name }], instance: () => ({ control: runtime }) });
  const status = await ui.invoke('status', 'snapshot', [name]);
  assert.equal(status.endpoint, name);
  assert.equal(status.configuration.source, 'saved-file');
});
