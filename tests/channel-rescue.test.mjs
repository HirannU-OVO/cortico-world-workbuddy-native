import test from 'node:test';
import assert from 'node:assert/strict';
import { rescueRungs } from '../src/channel-rescue.js';
import { WORKBUDDY_FALLBACK_SYSTEM_PROMPT } from '../src/vendor/body.js';

test('rescueRungs produces the 4-rung upstream channel-gate rescue ladder', () => {
  const raw = JSON.stringify({
    model: 'fixture-model',
    messages: [
      { role: 'system', content: 'Custom system prompt. AnotherSentence' },
      { role: 'assistant', content: 'Assistant opening.' },
      { role: 'user', content: 'hello' },
    ],
  });
  const rungs = rescueRungs(raw);
  assert.deepEqual(rungs.map((r) => r.name), [
    'forceSystemHead',
    'sparsePerturb',
    'densePerturb',
    'forceNeutralHead',
  ]);

  const sysHead = JSON.parse(rungs[0].body);
  assert.ok(sysHead.messages[0].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));
  assert.equal(sysHead.messages[1].content, 'Assistant opening.');

  const sparse = JSON.parse(rungs[1].body);
  assert.ok(sparse.messages[0].content.includes('\u200b'));
  assert.ok(sparse.messages[0].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));

  const dense = JSON.parse(rungs[2].body);
  assert.ok(dense.messages[0].content.includes('s\u200by\u200bs\u200bt\u200be\u200bm'));

  const neutral = JSON.parse(rungs[3].body);
  assert.ok(neutral.messages[0].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));
  assert.ok(neutral.messages[1].content.startsWith(WORKBUDDY_FALLBACK_SYSTEM_PROMPT));
});

test('rescueRungs skips no-op rungs when system and assistant openings are already neutral', () => {
  const raw = JSON.stringify({
    model: 'fixture-model',
    messages: [
      { role: 'system', content: `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}` },
      { role: 'user', content: 'hi' },
    ],
  });
  const rungs = rescueRungs(raw);
  assert.ok(!rungs.some((r) => r.name === 'forceSystemHead'));
  assert.ok(!rungs.some((r) => r.name === 'forceNeutralHead'));
});
