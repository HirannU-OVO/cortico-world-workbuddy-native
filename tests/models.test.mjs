import test from 'node:test';
import assert from 'node:assert/strict';
import { parseModelDirectory } from '../src/models.js';

test('parseModelDirectory parses multipliers, inputImages, reasoning and timed-free promotions', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const data = {
    models: [
      {
        id: 'glm-4.7',
        name: 'GLM-4.7',
        maxInputTokens: 128000,
        maxOutputTokens: 8192,
        credits: 'x0.5',
        supportsImages: true,
        supportsToolCall: true,
        reasoning: { supportedEfforts: ['low', 'high'] },
      },
      {
        id: 'disabled-mm',
        name: 'NoImage',
        maxInputTokens: 32000,
        maxOutputTokens: 4096,
        creditMultiplier: 0,
        supportsImages: true,
        disabledMultimodal: true,
      },
      {
        id: 'nightly-promo',
        name: 'Nightly',
        maxInputTokens: 64000,
        maxOutputTokens: 4096,
        credits: 'x1.5',
      },
    ],
    modelPromotions: [
      {
        id: 'promo-free',
        modelIds: ['glm-4.7'],
        badge: { label: '限时免费', display: 'activeOnly' },
        priority: 10,
        discount: { discountedCredits: '0x', displayMode: 'replace' },
        schedule: { timezone: 'UTC', validFrom: '2026-12-01', validUntil: '2026-12-10', daily: [{ start: '00:00', end: '23:59' }] },
      },
      {
        id: 'promo-discount',
        modelIds: ['nightly-promo'],
        badge: { label: '夜间折扣', display: 'activeOnly' },
        priority: 5,
        discount: { discountedCredits: 'x0.75', displayMode: 'replace' },
        schedule: { timezone: 'UTC', validFrom: '2026-12-01', validUntil: '2026-12-10' },
      },
    ],
    agents: [{ name: 'cli', models: ['glm-4.7', 'disabled-mm', 'nightly-promo'] }],
  };

  const models = parseModelDirectory(data, undefined, { now });
  const glm = models.find((m) => m.id === 'glm-4.7');
  assert.equal(glm.baseName, 'GLM-4.7');
  assert.equal(glm.baseMultiplier, 0.5);
  assert.equal(glm.effectiveMultiplier, 0);
  assert.equal(glm.creditMultiplier, 0);
  assert.equal(glm.isFree, false);
  assert.equal(glm.isTimedFree, true);
  assert.equal(glm.promoLabel, '限时免费');
  assert.equal(glm.promoValidUntil, '2026-12-10');
  assert.deepEqual(glm.promoDaily, [{ start: '00:00', end: '23:59' }]);
  assert.equal(glm.inputImages, true);
  assert.equal(glm.supportsToolCall, true);
  assert.equal(glm.reasoning, true);
  assert.equal(glm.displayName, 'GLM-4.7（限时免费）');

  const noImg = models.find((m) => m.id === 'disabled-mm');
  assert.equal(noImg.inputImages, false);
  assert.equal(noImg.isFree, true);
  assert.equal(noImg.isTimedFree, false);
  assert.equal(noImg.reasoning, false);
  assert.equal(noImg.displayName, 'NoImage');

  const nightly = models.find((m) => m.id === 'nightly-promo');
  assert.equal(nightly.baseMultiplier, 1.5);
  assert.equal(nightly.effectiveMultiplier, 0.75);
  assert.equal(nightly.isTimedFree, false);
  assert.equal(nightly.promoLabel, '夜间折扣');
});

test('parseModelDirectory disambiguates duplicate baseName by price/free/timed-free and falls back to id on tie', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const data = {
    models: [
      { id: 'kimi-paid', name: 'Kimi K2.5', maxInputTokens: 64000, maxOutputTokens: 4096, credits: 'x1' },
      { id: 'kimi-free', name: 'Kimi K2.5', maxInputTokens: 64000, maxOutputTokens: 4096, credits: 'x0' },
      { id: 'kimi-promo', name: 'Kimi K2.5', maxInputTokens: 64000, maxOutputTokens: 4096, credits: 'x2' },
      { id: 'dup-a', name: 'Same', maxInputTokens: 64000, maxOutputTokens: 4096, credits: 'x1' },
      { id: 'dup-b', name: 'Same', maxInputTokens: 64000, maxOutputTokens: 4096, credits: 'x1' },
      { id: 'nodup-a', name: 'UnknownDup', maxInputTokens: 64000, maxOutputTokens: 4096 },
      { id: 'nodup-b', name: 'UnknownDup', maxInputTokens: 64000, maxOutputTokens: 4096 },
    ],
    modelPromotions: [
      {
        id: 'p1',
        modelIds: ['kimi-promo'],
        badge: { label: '独家限免' },
        discount: { discountedCredits: '0x', displayMode: 'replace' },
      },
    ],
  };

  const models = parseModelDirectory(data, undefined, { now });
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.equal(byId.get('kimi-paid').displayName, 'Kimi K2.5（x1）');
  assert.equal(byId.get('kimi-free').displayName, 'Kimi K2.5（免费）');
  assert.equal(byId.get('kimi-promo').displayName, 'Kimi K2.5（独家限免）');
  assert.equal(byId.get('dup-a').displayName, 'Same（x1） · dup-a');
  assert.equal(byId.get('dup-b').displayName, 'Same（x1） · dup-b');
  assert.equal(byId.get('nodup-a').displayName, 'UnknownDup · nodup-a');
  assert.equal(byId.get('nodup-b').displayName, 'UnknownDup · nodup-b');
});
