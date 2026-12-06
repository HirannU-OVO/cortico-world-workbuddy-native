import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { isProviderModule, isWorldDefinition } from 'cortico/extensions.ts';
import { providerDir } from 'cortico/paths.ts';

const root = resolve(process.argv[2]);
const mainDir = resolve(root, 'node_modules/cortico-world-workbuddy-native');
const world = await import(pathToFileURL(resolve(mainDir, 'dist/main/index.js')));
const provider = await import(pathToFileURL(resolve(root, 'node_modules/cortico-provider-workbuddy-native/index.js')));
assert.equal(provider.default, world.WORKBUDDY_PROVIDER);
assert.ok(isProviderModule(provider.default));
assert.ok(isWorldDefinition(world.default));
const endpoint = 'fixture-package';
const instance = provider.default.create(endpoint, { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2',
  spec: { model: 'fixture-model', thinking: false } }, { stateDir: providerDir(endpoint) });
const mounted = world.default.create({ cfg: { endpoint }, botDir: resolve(root, 'home/fixture') });
assert.equal(instance.control, mounted.runtime);
assert.equal(instance.control.running, false);
createRequire(resolve(mainDir, 'package.json')).resolve('koffi');
console.log('PASS isolated archives: host validators, public dependency import, koffi resolution and single shared stopped runtime; no credentials or network used.');
