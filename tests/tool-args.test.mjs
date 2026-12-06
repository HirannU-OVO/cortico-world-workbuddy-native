import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseToolArgs } from '../src/tool-args.js';

const vector = JSON.parse(await readFile(new URL('./fixtures/nested-args.json', import.meta.url), 'utf8'));
test('recorded nested args decode only schema-declared immediate containers', () => {
  const got = parseToolArgs(vector.raw, vector.schema);
  assert.equal(got.args.emotion, 'happy');
  assert.deepEqual(got.items, [1, 2]);
  assert.equal(got.text, '{"keep":"as text"}');
  assert.equal(got.args.deeper, '{"keep":true}');
  assert.ok(!Object.hasOwn({ ...got.args }, '0'));
  assert.deepEqual(parseToolArgs(JSON.stringify(got), vector.schema), got);
});
test('old single parse reproduces numeric keys; normalized mock receives one named mapping', () => {
  const old = JSON.parse(vector.raw);
  assert.equal(typeof old.args, 'string');
  assert.ok(Object.hasOwn({ ...old.args }, '0'));
  let calls = 0;
  const handler = (args) => { calls++; assert.equal(args.emotion, 'happy'); assert.ok(!Object.hasOwn(args, '0')); };
  const parsed = parseToolArgs(vector.raw, vector.schema);
  handler({ ...parsed.args });
  assert.equal(calls, 1);
});
test('reject invalid roots, invalid inner JSON and wrong declared containers', () => {
  for (const raw of ['null', '[]', '"text"', '1', 'true', '{', '{"args":"{"}', '{"args":[]}', '{"items":{}}']) {
    assert.equal(parseToolArgs(raw, vector.schema), null, raw);
  }
  assert.deepEqual(parseToolArgs('', vector.schema), {});
  assert.deepEqual(parseToolArgs('{"args":{"emotion":"happy"}}', vector.schema), { args: { emotion: 'happy' } });
});
test('no implicit schema inference, primitive coercion, prototype walk or recursive decoding', () => {
  const schema = { properties: { args: { anyOf: [{ type: 'object' }] }, count: { type: 'number' }, on: { type: 'boolean' } } };
  assert.deepEqual(parseToolArgs('{"args":"{}","count":"2","on":"true","toString":"{}"}', schema),
    { args: '{}', count: '2', on: 'true', toString: '{}' });
});
