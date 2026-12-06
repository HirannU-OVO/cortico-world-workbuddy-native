import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkBuddyWorld, invokeRuntime } from '../src/world.js';
import { WorkBuddyRuntime } from '../src/runtime.js';
import { setup, fakeNative, tempDir } from './helpers.mjs';

test('World tools/status/doctor/panel share saved-file fallback before any Provider exists', async (t) => {
  const env = await setup(t);
  env.runtime.entryReader = null;
  const entryFile = join(env.dir, 'config.json'), deploymentFile = join(env.dir, 'deployment-config.json');
  await writeFile(entryFile, JSON.stringify(env.entry()));
  await writeFile(deploymentFile, JSON.stringify({ activeProvider: 'fixture-other' }));
  const before = await readFile(entryFile, 'utf8');
  const context = { endpoint: 'workbuddy-native', deploymentFile };
  const world = Object.assign(Object.create(WorkBuddyWorld.prototype), { runtime: env.runtime, endpoint: 'workbuddy-native', context });
  const status = world.status();
  assert.equal(status.ready, true);
  assert.equal(status.configuration.source, 'saved-file');
  assert.equal(status.configuration.state, 'configured');
  assert.equal(status.availability.state, 'available');
  assert.equal(status.deployment.state, 'inactive');
  assert.equal(status.generation.state, 'no-success-observed');
  assert.ok(status.selectionRevision);
  assert.deepEqual(await world.webUi().invoke('status', 'snapshot', []), status);
  const toolStatus = JSON.parse((await world.tools()[0].handler()).text);
  assert.deepEqual(toolStatus, status);
  for (const doctor of [await invokeRuntime(env.runtime, 'doctor', [], 'workbuddy-native', context),
    JSON.parse((await world.tools()[1].handler()).text)]) {
    assert.deepEqual(doctor.configuration, status.configuration);
    assert.deepEqual(doctor.availability, status.availability);
    assert.deepEqual(doctor.deployment, status.deployment);
  }
  await env.runtime.stop();
  assert.equal(world.status().configuration.state, 'configured');
  assert.equal(world.status().availability.state, 'unavailable');
  assert.equal(await readFile(entryFile, 'utf8'), before);
});

test('missing, malformed and unusable endpoint states remain distinct from generation history', async (t) => {
  fakeNative();
  const dir = await tempDir('endpoint-status-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = new WorkBuddyRuntime(dir);
  assert.equal(runtime.snapshot().configuration.state, 'unconfigured');
  await writeFile(join(dir, 'config.json'), 'null');
  assert.equal(runtime.snapshot().configuration.state, 'invalid');
  await writeFile(join(dir, 'config.json'), JSON.stringify({ kind: 'workbuddy-native' }));
  assert.equal(runtime.snapshot().configuration.state, 'configured');
  assert.equal(runtime.snapshot().availability.state, 'unavailable');
  assert.equal(runtime.snapshot().generation.scope, 'current-runtime');
  assert.equal(runtime.snapshot().deployment.state, 'unknown');
});
