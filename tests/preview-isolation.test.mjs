import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ProviderRegistry } from 'cortico/providers/registry.ts';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';
import { setup, jsonResponse, sse, fixture, request, logger } from './helpers.mjs';

test('real Registry previews/listModels/diagnostics never replace saved World selection or the next normal request', async (t) => {
  const sent = [];
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/config')) return jsonResponse({ code: 0, data: { models: [
      { id: 'fixture-preview-only', maxInputTokens: 8192, maxOutputTokens: 1024 },
    ] } });
    sent.push(JSON.parse(init.body).model); return sse(await fixture('text.sse'));
  });
  await writeFile(join(env.dir, 'config.json'), JSON.stringify(env.entry()));
  env.runtime.entryReader = null;
  const name = basename(env.dir), entries = { [name]: env.entry() };
  const registry = new ProviderRegistry(() => entries, { stateRoot: dirname(env.dir), log: logger, keepThinking: () => true,
    readBlob: () => null }, [WORKBUDDY_PROVIDER]);
  const live = registry.resolve(name), before = env.runtime.snapshot();
  const draft = { ...env.entry(), spec: { model: 'fixture-model-b', thinking: false } };
  const preview = registry.preview(name, draft);
  assert.equal(live.control, preview.control);
  assert.equal(env.runtime.entryReader, null);
  await preview.client.respond({ ...request, model: 'fixture-model-b' }, { diagnostic: true });
  const noSpec = { ...draft }; delete noSpec.spec;
  const models = await registry.preview(name, noSpec).listModels();
  assert.equal(models[0].id, 'fixture-preview-only');
  assert.equal(env.runtime.snapshot().selectionRevision, before.selectionRevision);
  assert.deepEqual(env.runtime.snapshot().catalogs, before.catalogs);
  assert.equal(env.runtime.lastSuccess, null);
  assert.equal(env.runtime.lastModelId, null);
  assert.equal(env.runtime.lastDiagnostic.model, 'fixture-model-b');
  assert.equal((await live.client.respond(request)).origin.model, 'fixture-model');
  assert.deepEqual(sent, ['fixture-model-b', 'fixture-model']);
});
