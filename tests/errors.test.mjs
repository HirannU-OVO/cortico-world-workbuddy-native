import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { classifyFailure, businessCode, isErrorEnvelope, upstreamResetAt, WorkBuddyError } from '../src/errors.js';
import { chatBase, billingBase, endpoints } from '../src/urls.js';

const fixture = JSON.parse(await readFile(new URL('./fixtures/errors.json', import.meta.url), 'utf8'));
for (const item of fixture.cases) {
  test('classify recorded HTTP ' + item.status + ': ' + item.kind + ' / ' + businessCode(item.body), () => {
    assert.equal(classifyFailure(item).kind, item.kind);
  });
}
test('Retry-After wins over the body and keeps its scope/source; soft-rate/model-busy/server/network cooldowns match upstream', () => {
  const now = Date.UTC(2026, 11, 5);
  const result = classifyFailure({ status: 429, body: '{"code":6004,"msg":"将在 2026-12-06 02:30:30 UTC+8 重置"}',
    headers: new Headers({ 'retry-after': '3600' }), now });
  assert.equal(result.retryAt, now + 3600_000);
  assert.equal(result.retrySource, 'retry-after');
  assert.equal(result.scope, 'account-model');
  const softRate = classifyFailure({ status: 429, now });
  assert.equal(softRate.kind, 'soft-rate');
  assert.equal(softRate.scope, 'account-model');
  assert.equal(softRate.retrySource, 'local-backoff');
  assert.equal(softRate.retryAt, now + 1_800_000);
  const busy = classifyFailure({ status: 429, body: '{"code":14003}', now });
  assert.equal(busy.kind, 'model-busy');
  assert.equal(busy.scope, 'model');
  assert.equal(busy.retryAt, now + 120_000);
  const server = classifyFailure({ status: 503, now });
  assert.equal(server.kind, 'server');
  assert.equal(server.scope, 'account');
  assert.equal(server.retryAt, now + 1_800_000);
  const network = classifyFailure({ status: 0, now });
  assert.equal(network.kind, 'network');
  assert.equal(network.scope, 'account');
  assert.equal(network.retryAt, now + 60_000);
  assert.equal(upstreamResetAt('2026-12-06 02:30:30 UTC+8'), Date.UTC(2026, 11, 5, 18, 30, 30));
  assert.equal(upstreamResetAt('2026-13-50 02:30:30 UTC+8'), null);
});
test('HTTP 200 business errors are failures and request-id digits are not business codes', () => {
  assert.ok(isErrorEnvelope({ code: 14018 }));
  assert.equal(isErrorEnvelope({ code: 0, data: {} }), false);
  assert.equal(businessCode('{"request_id":"fixture_14018"}'), undefined);
  assert.equal(classifyFailure({ status: 403, phase: 'refresh' }).kind, 'auth-invalid');
  assert.ok(!new WorkBuddyError('gateway-auth').message.includes('fixture-access'));
});
test('separate HTTPS origins, one /v2, strict brand/region and lookalike rejection', () => {
  assert.equal(chatBase('https://copilot.tencent.com/'), 'https://copilot.tencent.com/v2');
  assert.equal(billingBase(), 'https://www.codebuddy.cn');
  for (const bad of ['http://copilot.tencent.com/v2', 'https://copilot.tencent.com.evil.test/v2',
    'https://user:password@copilot.tencent.com/v2', 'https://copilot.tencent.com/v2/v2',
    'https://copilot.tencent.com/v1', 'https://copilot.tencent.com/v2?token=x', 'https://copilot.tencent.com:8443/v2']) {
    assert.throws(() => chatBase(bad));
  }
  assert.throws(() => endpoints({ baseUrl: 'https://www.workbuddy.ai/v2', options: { region: 'global' } },
    { domain: 'codebuddy.ai' }));
});
