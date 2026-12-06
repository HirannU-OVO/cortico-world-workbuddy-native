import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, request, sse, fixture } from './helpers.mjs';

function brokenStream(committed) {
  let sent = false;
  return new Response(new ReadableStream({ pull(controller) {
    if (committed && !sent) {
      sent = true; controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"visible"}}]}\n\n'));
    } else controller.error(new Error('fixture socket reset'));
  } }), { headers: { 'content-type': 'text/event-stream' } });
}
test('transport reset after HTTP headers but before first output retries once within the Chat budget', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => ++sends === 1 ? brokenStream(false) : sse(await fixture('text.sse')));
  const waits = []; env.runtime.pause = async (ms) => { waits.push(ms); };
  const result = await env.client.respond(request);
  assert.equal(sends, 2); assert.equal(result.attempts.length, 2); assert.ok(waits[0] >= 1000);
  assert.equal(env.runtime.attemptAudit[0].error, 'network');
});
test('transport reset after output preserves partial and never resends or rotates', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; return brokenStream(true); });
  await assert.rejects(() => env.client.respond(request), (error) => {
    assert.equal(error.kind, 'network'); assert.ok(error.partial); assert.equal(error.attempts.length, 1); return true;
  });
  assert.equal(sends, 1);
});
test('malformed UTF-8 remains a protocol failure and cannot enter transport retry', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; return new Response(new Uint8Array([255]), { headers: { 'content-type': 'text/event-stream' } }); });
  await assert.rejects(() => env.client.respond(request), { kind: 'protocol' }); assert.equal(sends, 1);
});
test('observer callback exception has its own safe failure kind and cannot trigger network retry', async (t) => {
  let sends = 0;
  const env = await setup(t, async () => { sends++; return sse(await fixture('text.sse')); });
  await assert.rejects(() => env.client.respond(request, { onEvent() { throw new Error('fixture private observer detail'); } }), (error) => {
    assert.equal(error.kind, 'callback'); assert.ok(!error.message.includes('private observer')); return true;
  });
  assert.equal(sends, 1);
});
