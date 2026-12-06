import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ResponseAccumulator } from 'cortico/protocol/open-responses/stream.ts';
import { ChatStream } from '../src/sse.js';
import { buildBody } from '../src/body.js';
import { setup, fixture, sse, request, schema, logger } from './helpers.mjs';

const framework = resolve(process.env.CORTICO_COMPANION_ROOT);
const loopUrl = pathToFileURL(join(framework, 'src/core/loop.ts')).href;
const original = readFileSync(new URL(loopUrl), 'utf8');
// Expose private symbols for testing only. No helper, call site or host behavior is replaced.
registerHooks({ load(url, context, next) {
  if (url === loopUrl) return { format: 'module', shortCircuit: true,
    source: stripTypeScriptTypes(original + '\nexport { EagerDispatch, runToolHandler, parseToolArgs };\n', { mode: 'transform' }) };
  return next(url, context);
} });
const { EagerDispatch, runToolHandler, parseToolArgs } = await import(loopUrl);
const context = { role: 'fixture', log: logger, signal: new AbortController().signal };
function receiver() {
  let count = 0;
  return { def: { name: 'mock', description: 'Unmodified receiver', parameters: schema, tags: ['read'], handler(args) {
    count++;
    assert.equal({ ...args.args }.emotion, 'happy', 'schema-normalization-required');
    assert.ok(!Object.hasOwn({ ...args.args }, '0'), 'schema-normalization-required');
    return { text: 'fixture-ok' };
  } }, count: () => count };
}

test('Provider final response works with the installed single-parse ordinary Core dispatch and next-turn receipt', async (t) => {
  const sent = [];
  const env = await setup(t, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return sse(await fixture(sent.length === 1 ? 'native-tools.sse' : 'text.sse'), 1);
  });
  assert.equal(typeof parseToolArgs('{"args":"{}"}').args, 'string', 'host parser must remain unchanged');
  const generation = await env.client.respond(request);
  const call = generation.response.output.find((item) => item.type === 'function_call');
  assert.equal(typeof call.arguments, 'string');
  const target = receiver();
  const out = await runToolHandler(target.def, parseToolArgs(call.arguments), context, call.call_id, 'fixture', logger);
  assert.equal(out.failed, undefined, 'schema-normalization-required: ordinary Core dispatch');
  assert.equal(target.count(), 1);
  await env.client.respond({ ...request, input: [...request.input, call,
    { type: 'function_call_output', call_id: call.call_id, output: out.text }] });
  assert.ok(sent[1].messages.some((item) => item.role === 'tool' && item.tool_call_id === call.call_id && item.content === 'fixture-ok'));
});
for (const recording of ['native-tools.sse', 'dsml.sse']) {
  test('Provider stream/final agree for ' + recording + ' through unchanged eager Core dispatch', async (t) => {
    const target = receiver(), eager = new EagerDispatch(() => [target.def], context, logger, 'fixture');
    const accumulator = new ResponseAccumulator(), events = [];
    const env = await setup(t, async () => sse(await fixture(recording), 1));
    const { response } = await env.client.respond(request, { onEvent(event) {
      events.push(event); accumulator.accept(event); eager.onEvent(event);
    } });
    assert.deepEqual(accumulator.finish(), response);
    const call = response.output.find((item) => item.type === 'function_call');
    const done = events.find((event) => event.type === 'response.output_item.done' && event.item.type === 'function_call');
    assert.equal(done.item.arguments, call.arguments);
    assert.equal(typeof call.arguments, 'string');
    const out = await eager.take(call.call_id);
    assert.equal(out?.failed, undefined, 'schema-normalization-required: eager Core dispatch');
    assert.equal(out?.text, 'fixture-ok', 'schema-normalization-required: eager Core dispatch');
    assert.equal(eager.take(call.call_id), undefined);
    assert.equal(target.count(), 1);
  });
}

test('Provider rejects invalid root/container arguments before any completed tool event; incomplete calls do not execute', async () => {
  const target = receiver(), eager = new EagerDispatch(() => [target.def], context, logger, 'fixture');
  for (const raw of ['[]', 'null', '{"args":"{"}']) {
    const payload = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, id: 'fixture-bad', function: { name: 'mock', arguments: raw } },
    ] }, finish_reason: 'tool_calls' }] }) + '\n\n';
    await assert.rejects(() => new ChatStream(request, buildBody(request, { model: 'fixture-model', thinking: false }),
      { onEvent: (event) => eager.onEvent(event) }).consume(sse(payload)), { kind: 'protocol' });
  }
  const limited = (await fixture('native-tools.sse')).replace('"finish_reason":"tool_calls"', '"finish_reason":"length"');
  const response = await new ChatStream(request, buildBody(request, { model: 'fixture-model', thinking: false }),
    { onEvent: (event) => eager.onEvent(event) }).consume(sse(limited));
  assert.equal(response.output[0].status, 'incomplete');
  assert.equal(target.count(), 0);
  assert.equal(eager.take(response.output[0].call_id), undefined);
  assert.equal(readFileSync(new URL(loopUrl), 'utf8'), original, 'installed host file must be untouched');
});
