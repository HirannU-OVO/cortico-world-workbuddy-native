import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatStream } from '../src/sse.js';
import { buildBody } from '../src/body.js';
import { parseToolArgs } from '../src/tool-args.js';
import { fixture, sse, request, schema } from './helpers.mjs';

const body = buildBody(request, { model: 'fixture-model', thinking: false });
test('UTF-8 one-byte chunks, split usage, credit=0, CRLF and a terminal event', async () => {
  const events = [];
  const stream = new ChatStream(request, body, { onEvent: (event) => events.push(event) });
  const response = await stream.consume(sse((await fixture('text.sse')).replaceAll('\n', '\r\n'), 1));
  assert.equal(response.status, 'completed');
  assert.equal(response.output[0].content[0].text, '你好，world');
  assert.equal(stream.meters().input, 10);
  assert.equal(stream.meters().output, 3);
  assert.equal(stream.meters().cachedInput, 0);
  assert.equal(stream.meters().details.workbuddyCredit.quantity, 0);
  assert.equal(events.filter((event) => event.type === 'response.completed').length, 1);
});
test('flush a missing final newline, retain unknown usage and accept tool-only output', async () => {
  const text = (await fixture('native-tools.sse')).replace(/\n+data: \[DONE\]\s*$/, '').trimEnd();
  const stream = new ChatStream(request, body);
  const response = await stream.consume(sse(text, 1));
  assert.equal(response.output.length, 1);
  const call = response.output[0];
  assert.equal(call.type, 'function_call');
  assert.equal(typeof call.arguments, 'string');
  assert.equal(call.status, 'completed');
  const parsed = parseToolArgs(call.arguments, schema);
  assert.deepEqual(parsed.args, { emotion: 'happy' });
  assert.equal(parsed.text, '{"keep":true}');
  assert.equal(stream.meters().input, null);
  assert.equal(stream.credit, null);
});
test('DSML recovery is schema gated and produces the same Core argument contract', async () => {
  const stream = new ChatStream(request, body);
  const response = await stream.consume(sse(await fixture('dsml.sse'), 3));
  assert.equal(response.output.filter((item) => item.type === 'function_call').length, 1);
  const call = response.output.find((item) => item.type === 'function_call');
  assert.equal(call.name, 'mock');
  assert.deepEqual(parseToolArgs(call.arguments, schema).args, { emotion: 'happy' });
});
test('native call wins over earlier recovered DSML, with no duplicate tool execution', async () => {
  const mixed = (await fixture('dsml.sse')).replace(/\ndata: \{"choices":\[\{"index":0,"delta":\{\},"finish_reason":"stop"\}\]\}\s*\ndata: \[DONE\]\s*$/, '\n') +
    await fixture('native-tools.sse');
  const response = await new ChatStream(request, body).consume(sse(mixed, 5));
  assert.equal(response.output.filter((item) => item.type === 'function_call').length, 1);
});
test('missing finish_reason, malformed frame, non-SSE, empty answer and business error fail honestly', async () => {
  for (const text of [
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: [DONE]\n\n',
    'data: {bad}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
  ]) await assert.rejects(() => new ChatStream(request, body).consume(sse(text)), { kind: 'protocol' });
  await assert.rejects(() => new ChatStream(request, body).consume(new Response('{}')), { kind: 'protocol' });
  await assert.rejects(() => new ChatStream(request, body).consume(sse('data: {"code":14018}\n\n')), { kind: 'quota' });
});
test('cancel, size limit and cut stream preserve a partial without a completion event', async () => {
  const events = [], controller = new AbortController();
  const stream = new ChatStream(request, body, { signal: controller.signal, onEvent(event) {
    events.push(event);
    if (event.type === 'response.output_text.delta') controller.abort();
  } });
  const text = await fixture('text.sse');
  await assert.rejects(() => stream.consume(sse(text, 4)), { kind: 'cancelled' });
  assert.ok(stream.snapshot());
  assert.equal(events.filter((event) => event.type === 'response.completed').length, 0);
  await assert.rejects(() => new ChatStream(request, body, { maxBytes: 2 }).consume(sse('data: {}')), { kind: 'protocol' });
});
test('truncated/undeclared DSML cannot execute; malformed native arguments are not silently coerced', async () => {
  for (const text of [
    '<｜DSML｜invoke name="mock"><｜DSML｜parameter name="args">unfinished',
    '<｜DSML｜invoke name="undeclared"><｜DSML｜parameter name="args">{}</｜DSML｜parameter></｜DSML｜invoke>',
  ]) {
    const wire = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }) + '\n\n';
    const stream = new ChatStream(request, body);
    let response;
    try { response = await stream.consume(sse(wire, 2)); } catch (error) { assert.equal(error.kind, 'protocol'); }
    assert.equal((response ?? stream.snapshot())?.output?.filter((item) => item.type === 'function_call').length ?? 0, 0);
  }
  const bad = 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'fixture-bad', function: { name: 'mock', arguments: { args: {} } } },
  ] }, finish_reason: 'tool_calls' }] }) + '\n\n';
  await assert.rejects(() => new ChatStream(request, body).consume(sse(bad)), { kind: 'protocol' });
});
test('a terminal stream cancels its reader and keeps incomplete tool status when length-limited', async () => {
  let cancelled = 0;
  const text = await fixture('native-tools.sse');
  const bytes = new TextEncoder().encode(text.replace('"finish_reason":"tool_calls"', '"finish_reason":"length"'));
  const stream = new ChatStream(request, body);
  const response = await stream.consume(new Response(new ReadableStream({
    start(controller) { controller.enqueue(bytes); },
    cancel() { cancelled++; },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  assert.equal(cancelled, 1);
  assert.equal(response.status, 'incomplete');
  assert.equal(response.output.find((item) => item.type === 'function_call').status, 'incomplete');
});
