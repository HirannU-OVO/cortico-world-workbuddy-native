import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { packageContract } from '../scripts/package-contract.mjs';
import { scanDeliverable } from '../scripts/scan-deliverables.mjs';

test('build/release contracts reject divergent Provider metadata and UI assets', async () => {
  const main = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const provider = JSON.parse(await readFile(new URL('../provider-package/package.json', import.meta.url), 'utf8'));
  assert.equal(packageContract(main, provider), true);
  assert.throws(() => packageContract(main, { ...provider, version: '0.1.0-dev999' }));
  assert.throws(() => packageContract(main, { ...provider, dependencies: {} }));
  assert.throws(() => packageContract(main, { ...provider, cortico: { ...provider.cortico, webUiClient: '../outside.js' } }));
  assert.throws(() => packageContract(main, provider, { 'source.js': 'new', 'world.js': 'new', 'provider.js': 'old' }));
});

test('same credential/process/PII scanner covers provider assets and archived dist, allowing execFile only in at-rest.js', () => {
  const key = 'access' + 'Token';
  const unsafe = JSON.stringify({ [key]: 'artificial-negative-vector' });
  assert.equal(scanDeliverable('provider-package/dist/webui.js', unsafe).length, 1);
  assert.equal(scanDeliverable('dist/main/runtime.js', 'sp' + 'awn("example")').length, 1);
  assert.equal(scanDeliverable('dist/main/runtime.js', 'exec' + 'File("cmd")').length, 1);
  assert.deepEqual(scanDeliverable('src/at-rest.js', 'execFile("w", [], cb); execFileSync("reg", []);'), []);
  assert.deepEqual(scanDeliverable('dist/main/at-rest.js', 'execFile("w", [], cb); execFileSync("reg", []);'), []);
  assert.equal(scanDeliverable('src/at-rest.js', 'exec' + 'Sync("cmd")').length, 1);
  assert.equal(scanDeliverable('dist/webui.js', 'ev' + 'al("1")').length, 1);
  assert.equal(scanDeliverable('README.md', 'C:\\Users\\' + 'Alice\\repo').length, 1);
  assert.equal(scanDeliverable('README.md', ['138', '1234', '5678'].join('')).length, 1);
  assert.equal(scanDeliverable('README.md', ['138', '****', '5678'].join('')).length, 1);
  assert.equal(scanDeliverable('README.md', ['person', '@', 'private.test'].join('')).length, 1);
  assert.equal(scanDeliverable('README.md', '\u9c7c' + '\u9c7c').length, 1);
  assert.deepEqual(scanDeliverable('README.md', 'someone@example.com 13800000000'), []);
  assert.deepEqual(scanDeliverable('dist/main/runtime.js', JSON.stringify({ [key]: 'fixture-only' })), []);
});
