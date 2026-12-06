import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BaseProvider } from 'cortico/providers/base.ts';
import { GenerationError } from 'cortico/core/generation.ts';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';
import { runtimeFor } from '../src/runtime.js';
import { WorkBuddyError } from '../src/errors.js';
import { buildBody } from '../src/body.js';
import { setup, fakeNative, fixture, sse, request, credential, schema, jsonResponse, tempDir } from './helpers.mjs';

const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise((done) => setTimeout(done, 1));
async function until(check) { for (let i = 0; i < 300; i++) { if (check()) return; await turn(); } assert.fail('Fixture did not reach expected state'); }

test('actual BaseProvider seam sends full text/history/tools, correct endpoint and pinned identity headers', async (t) => {
  const sent = [];
  const env = await setup(t, async (url, init) => {
    sent.push({ url, init });
    return sse(await fixture('native-tools.sse'), 2);
  });
  assert.ok(env.client instanceof BaseProvider);
  const full = { ...request, instructions: 'Fixture system instruction', input: [
    { type: 'message', role: 'developer', content: 'Fixture developer instruction' },
    { type: 'message', role: 'user', content: 'Earlier question' },
    { type: 'function_call', name: 'mock', call_id: 'earlier-call', arguments: '{"args":{"emotion":"calm"}}', status: 'completed' },
    { type: 'function_call_output', call_id: 'earlier-call', output: 'Earlier result' },
    { type: 'message', role: 'user', content: 'Latest question' },
  ] };
  const result = await env.client.respond(full, { sessionId: 'fixture-session' });
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0].outcome, 'completed');
  assert.equal(sent[0].url, 'https://copilot.tencent.com/v2/chat/completions');
  assert.equal(sent[0].init.redirect, 'error');
  const headers = sent[0].init.headers;
  assert.equal(headers.Authorization, 'Bearer fixture-access-a');
  assert.equal(headers['X-Refresh-Token'], undefined);
  for (const field of ['X-User-Id', 'X-Domain', 'X-IDE-Name', 'X-Product', 'X-Conversation-ID',
    'X-Conversation-Request-ID', 'X-Conversation-Message-ID', 'X-Machine-ID', 'X-Session-ID']) assert.ok(headers[field], field);
  assert.equal(headers['X-Root-Request-ID'], headers['X-Conversation-Request-ID']);
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'fixture-model');
  assert.ok(body.messages.some((message) => message.content === 'Earlier question'));
  assert.ok(body.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'earlier-call'));
  assert.ok(body.messages.some((message) => message.role === 'system' && message.content === 'Fixture developer instruction'));
  assert.equal(body.tools[0].function.name, 'mock');
  assert.equal(typeof body.messages.find((message) => message.tool_calls)?.tool_calls[0].function.arguments, 'string');
});

test('existing client/fork uses next saved model while in-flight generation retains its snapshot', async (t) => {
  const gate = deferred(), started = deferred(), sent = [];
  const env = await setup(t, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) { started.resolve(); await gate.promise; }
    return sse(await fixture('text.sse'));
  });
  const before = env.runtime.selectionRevision(env.entry());
  const first = env.client.respond({ ...request, model: 'stale-fork' });
  await started.promise;
  env.setEntry({ ...env.entry(), spec: { model: 'fixture-model-b', thinking: false } });
  assert.equal([...env.runtime.inFlight.values()][0].selectionRevision, before);
  gate.resolve();
  assert.equal((await first).origin.model, 'fixture-model');
  const second = await env.client.respond({ ...request, model: 'stale-fork' });
  assert.equal(second.origin.model, 'fixture-model-b');
  assert.deepEqual(sent.map((body) => body.model), ['fixture-model', 'fixture-model-b']);
  const preview = await env.client.respond({ ...request, model: 'fixture-model' }, { diagnostic: true });
  assert.equal(preview.origin.model, 'fixture-model');
});

test('HTTP-200 session failure refreshes exactly once, persists ciphertext, and resends within one budget', async (t) => {
  let refreshes = 0, chats = 0;
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/plugin/auth/token/refresh')) {
      refreshes++;
      assert.equal(init.headers['X-Refresh-Token'], 'fixture-refresh-a');
      assert.equal(init.headers.Authorization, undefined);
      return jsonResponse({ code: 0, data: { accessToken: 'fixture-access-new', refreshToken: 'fixture-refresh-new', expiresIn: 3600 } });
    }
    chats++;
    assert.equal(init.headers['X-Refresh-Token'], undefined);
    return chats === 1 ? sse('data: {"code":12153}\n\n') : sse(await fixture('text.sse'));
  });
  const result = await env.client.respond(request);
  assert.equal(refreshes, 1);
  assert.equal(chats, 2);
  assert.equal(result.attempts.length, 2);
  assert.equal(env.runtime.accounts.credential(env.account.id).credential.accessToken, 'fixture-access-new');
  const bytes = await readFile(join(env.dir, 'credentials', env.account.id + '.bin'));
  assert.ok(!bytes.includes(Buffer.from('fixture-access-new')));
  assert.ok(!(await readFile(join(env.dir, 'accounts.json'), 'utf8')).includes('fixture-user-a'));
});

test('concurrent callers share refresh; cancelling one does not abort the other lease', async (t) => {
  const refresh = deferred();
  let refreshes = 0, chats = 0;
  const env = await setup(t, async (url, init) => {
    if (url.endsWith('/refresh')) { refreshes++; return refresh.promise; }
    chats++;
    if (init.headers.Authorization === 'Bearer fixture-access-a') return jsonResponse({ code: 12153 }, 200);
    return sse(await fixture('text.sse'));
  });
  const controller = new AbortController();
  const first = env.client.respond(request, { signal: controller.signal });
  const firstRejected = assert.rejects(first, { kind: 'cancelled' });
  const second = env.client.respond(request);
  await until(() => chats === 2 && refreshes === 1);
  controller.abort();
  await firstRejected;
  refresh.resolve(jsonResponse({ code: 0, data: { accessToken: 'fixture-access-new', refreshToken: 'fixture-refresh-new' } }));
  const answer = await second;
  assert.equal(answer.attempts.length, 2);
  assert.equal(refreshes, 1);
  assert.equal(env.runtime.accounts.credential(env.account.id).version, 2);
});

for (const sample of [
  { status: 401, body: '<html>openresty</html>', kind: 'gateway-auth' },
  { status: 429, body: '{"code":14003}', kind: 'model-busy' },
  { status: 429, body: '{"code":6020}', kind: 'model-queue' },
  { status: 429, body: '{}', kind: 'soft-rate' },
  { status: 402, body: '{}', kind: 'quota' },
]) test('M1 stops without rotation or token deletion for ' + sample.kind, async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; return new Response(sample.body, { status: sample.status }); });
  await assert.rejects(() => env.client.respond(request), (error) => {
    assert.ok(error instanceof GenerationError);
    assert.equal(error.kind, sample.kind);
    assert.equal(error.attempts.length, 1);
    assert.ok(!error.body.includes('fixture-access'));
    return true;
  });
  assert.equal(sends, 1);
  assert.equal(env.runtime.accounts.snapshot()[0].state, 'ready');
});

test('diagnostic is one Chat attempt and never refreshes or nests retries', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; return jsonResponse({ code: 12153 }, 200); });
  await assert.rejects(() => env.client.respond(request, { diagnostic: true }), (error) => {
    assert.equal(error.attempts.length, 1); return true;
  });
  assert.equal(sends, 1);
});
test('a transient server failure retries once before output; committed text never repeats', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => ++sends === 1
    ? new Response('temporary', { status: 503 }) : sse(await fixture('text.sse')));
  const result = await env.client.respond(request);
  assert.equal(result.attempts.length, 2);
  assert.equal(sends, 2);
});
test('SSE failure after a visible delta returns attempts and partial, with no second Chat', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => {
    sends++;
    return sse('data: {"choices":[{"index":0,"delta":{"content":"visible"}}]}\n\ndata: {"code":14018}\n\n', 1);
  });
  const events = [];
  await assert.rejects(() => env.client.respond(request, { onEvent: (event) => events.push(event) }), (error) => {
    assert.equal(error.kind, 'quota');
    assert.ok(error.partial);
    assert.equal(error.attempts.length, 1);
    assert.ok(events.some((event) => event.type === 'response.output_text.delta'));
    return true;
  });
  assert.equal(sends, 1);
});
test('failed refresh persistence disables the credential instead of replaying an old refresh token', async (t) => {
  let refreshes = 0;
  const env = await setup(t, async (url) => {
    if (url.endsWith('/refresh')) { refreshes++; return jsonResponse({ code: 0, data: { accessToken: 'fixture-new' } }); }
    return jsonResponse({ code: 12153 }, 200);
  });
  env.runtime.accounts.vault.write = async () => { throw new WorkBuddyError('storage'); };
  await assert.rejects(() => env.client.respond(request), { kind: 'storage' });
  assert.equal(env.runtime.accounts.snapshot()[0].state, 'storage-error');
  await assert.rejects(() => env.client.respond(request));
  assert.equal(refreshes, 1);
});
test('tool_choice suppression and upstream schema repair keep ordinary text fields literal', () => {
  const body = JSON.parse(buildBody({ ...request, tool_choice: 'none' }, { model: 'fixture-model', thinking: false }));
  assert.equal(body.tools, undefined);
  const withChoice = JSON.parse(buildBody({ ...request, tool_choice: { type: 'function', name: 'mock' } },
    { model: 'fixture-model', thinking: false }));
  assert.equal(withChoice.tool_choice, 'mock');
});
test('normalization rejects real-device workers and duplicate pool members, without reading a host secret', async (t) => {
  const env = await setup(t);
  assert.equal(WORKBUDDY_PROVIDER.normalize({ ...env.entry(), secret: 'OLD_SECRET' }).secret, undefined);
  assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({ ...env.entry(), options: { ...env.entry().options, wire: { deviceTier: 'real' } } }));
  const another = '00000000-0000-4000-8000-000000000001';
  assert.doesNotThrow(() => WORKBUDDY_PROVIDER.validateEntry({ ...env.entry(), options: { ...env.entry().options,
    pool: { mode: 'auto', memberAccountIds: [env.account.id, another] } } }));
  assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({ ...env.entry(), options: { ...env.entry().options,
    pool: { mode: 'auto', memberAccountIds: [env.account.id, env.account.id] } } }));
});

test('provider allows multimodal, supports image describe/accepts, and accepts all 5 job booleans + autoDailyClaims alias', async (t) => {
  const env = await setup(t);
  assert.deepEqual(WORKBUDDY_PROVIDER.describe.input, ['text', 'image']);
  const mmEntry = WORKBUDDY_PROVIDER.normalize({ ...env.entry(), multimodal: true });
  assert.equal(mmEntry.multimodal, true);

  // Set catalog with one vision model and one text-only model.
  env.runtime.catalogs.set(env.account.id, {
    accountId: env.account.id,
    models: [
      { id: 'vision-model', displayName: 'Vision', contextWindow: 8192, maxOutputTokens: 1024, inputImages: true },
      { id: 'text-model', displayName: 'Text', contextWindow: 8192, maxOutputTokens: 1024, inputImages: false },
    ],
  });
  assert.equal(WORKBUDDY_PROVIDER.accepts(mmEntry, { model: 'vision-model' }, 'image/png'), true);
  assert.equal(WORKBUDDY_PROVIDER.accepts(mmEntry, { model: 'text-model' }, 'image/png'), false);
  assert.equal(WORKBUDDY_PROVIDER.accepts(mmEntry, { model: 'unlisted-model' }, 'image/jpeg'), true);
  assert.equal(WORKBUDDY_PROVIDER.accepts(mmEntry, { model: 'vision-model' }, 'audio/mp3'), false);
  assert.equal(WORKBUDDY_PROVIDER.accepts({ ...mmEntry, multimodal: false }, { model: 'vision-model' }, 'image/png'), false);

  const schemaProps = WORKBUDDY_PROVIDER.config('workbuddy-native')[0].schema.properties;
  for (const key of ['readOnly', 'autoCheckin', 'growthActivity', 'growthRedeem', 'autoBenefits', 'autoDailyClaims']) {
    assert.ok(schemaProps['providers.workbuddy-native.options.jobs.' + key], key);
  }
  assert.doesNotThrow(() => WORKBUDDY_PROVIDER.validateEntry({
    ...mmEntry,
    options: {
      ...mmEntry.options,
      jobs: { readOnly: true, autoCheckin: true, growthActivity: false, growthRedeem: true, autoBenefits: true, autoDailyClaims: false },
    },
  }));
});

test('provider validates and normalizes fallbackModels priority chain', async (t) => {
  const env = await setup(t);
  assert.doesNotThrow(() => WORKBUDDY_PROVIDER.validateEntry({
    ...env.entry(),
    options: { ...env.entry().options, fallbackModels: ['deepseek-v4.1-flash', 'glm-5.3-flash'] },
  }));
  const norm = WORKBUDDY_PROVIDER.normalize({
    ...env.entry(),
    options: { ...env.entry().options, fallbackModels: [' fixture-model ', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash', ''] },
  });
  assert.deepEqual(norm.options.fallbackModels, ['deepseek-v4.1-flash']);

  for (const bad of ['not-an-array', [''], ['a', 'a'], Array.from({ length: 17 }, (_, i) => 'm-' + i), ['x'.repeat(129)]]) {
    assert.throws(() => WORKBUDDY_PROVIDER.validateEntry({
      ...env.entry(),
      options: { ...env.entry().options, fallbackModels: bad },
    }), /Invalid fallbackModels list/);
  }
  assert.equal(WORKBUDDY_PROVIDER.config('workbuddy-native')[0].schema.properties['providers.workbuddy-native.options.fallbackModels'], undefined);
});

test('standalone Provider works via start() or webUi panel without instantiating World', async (t) => {
  fakeNative(async () => sse(await fixture('text.sse')));
  const dir = await tempDir('standalone-provider-');
  const runtime = runtimeFor(dir);
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });

  await runtime.start();
  const acc = await runtime.accounts.save(credential(), 'Standalone account');
  runtime.catalogs.set(acc.id, { accountId: acc.id, models: [{ id: 'hy4flash-free' }], asOf: new Date().toISOString(), partial: false });
  await runtime.stop();

  const entry = {
    kind: 'workbuddy-native',
    baseUrl: 'https://copilot.tencent.com/v2',
    spec: { model: 'hy4flash-free', thinking: false },
    options: { region: 'cn', pool: { mode: 'manual', memberAccountIds: [acc.id], manualAccountId: acc.id } },
  };
  await writeFile(join(dir, 'config.json'), JSON.stringify(entry));
  const fresh = new (runtime.constructor)(dir);
  const instance = {
    control: fresh,
  };
  // WebUI invoke auto-starts runtime when not explicitly stopped
  const ui = WORKBUDDY_PROVIDER.webUi({ entries: () => [{ name: 'workbuddy-native', entry }], instance: () => instance });
  const snap = await ui.invoke('status', 'snapshot', ['workbuddy-native']);
  assert.equal(snap.state, 'running');
  assert.equal(snap.availability.state, 'available');

  // Calling stop() explicitly marks stopped and keeps it stopped until explicit start()
  await fresh.stop();
  assert.equal(fresh.availability(entry).ready, false);
  await fresh.start();
  assert.equal(fresh.availability(entry).ready, true);
});
