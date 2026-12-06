import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveAcpEndpoint,
  rpcResultFromSse,
  pickGrowthAcpModel,
  triggerGrowthActivityAcp,
} from '../src/growth-acp.js';
import { WireApi } from '../src/wire.js';
import { credential, fakeNative, jsonResponse } from './helpers.mjs';

test('resolveAcpEndpoint normalizes scheme and suffix without duplication', () => {
  assert.equal(resolveAcpEndpoint('http://acp.codebuddy.cn/s1/'), 'https://acp.codebuddy.cn/s1/api/v1/acp');
  assert.equal(resolveAcpEndpoint('https://acp.codebuddy.cn/s1/api/v1/acp/'), 'https://acp.codebuddy.cn/s1/api/v1/acp');
  assert.equal(resolveAcpEndpoint('https://acp.codebuddy.cn/s1/acp'), 'https://acp.codebuddy.cn/s1/acp');
  assert.equal(resolveAcpEndpoint(''), '');
});

test('rpcResultFromSse extracts matching JSON-RPC result and rejects RPC error', () => {
  const body = [
    'event: message',
    'data: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}',
    'data: {"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}',
    '',
  ].join('\n');
  assert.deepEqual(rpcResultFromSse(body, 2), { stopReason: 'end_turn' });
  assert.throws(() => rpcResultFromSse('data: {"jsonrpc":"2.0","id":1,"error":{"code":-32000}}', 1), { kind: 'protocol' });
});

test('pickGrowthAcpModel skips router ids and falls back by region', () => {
  assert.equal(pickGrowthAcpModel({
    models: [{ id: 'auto' }, { id: 'default-model' }, { id: 'glm-5.3-flash' }],
    region: 'cn',
  }), 'glm-5.3-flash');
  assert.equal(pickGrowthAcpModel({ models: [{ id: 'auto' }], region: 'cn' }), 'hy3');
  assert.equal(pickGrowthAcpModel({ models: [], region: 'global' }), 'deepseek-v4.1-flash');
});

test('triggerGrowthActivityAcp is idempotent when already active today', async () => {
  let calls = 0;
  fakeNative(async (url) => {
    calls++;
    assert.ok(url.endsWith('/activity/growth/heatmap'));
    return jsonResponse({ code: 0, data: { today: { is_active: true, score: 10, date: '2026-12-06' } } });
  });
  const entry = { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' } };
  const result = await triggerGrowthActivityAcp({
    wire: new WireApi(entry),
    entry,
    credential: credential(),
    model: 'glm-5.3-flash',
    pause: async () => {},
  });
  assert.equal(result.status, 'already-active');
  assert.equal(result.score, 10);
  assert.equal(calls, 1);
});

test('triggerGrowthActivityAcp drives full Console ACP flow, cleans up with DELETE, and polls heatmap', async () => {
  const seen = [];
  let heatmapReads = 0;
  let deleted = false;
  fakeNative(async (url, init) => {
    seen.push({ method: init.method ?? 'GET', url, headers: init.headers, body: init.body });
    if (url.endsWith('/v2/activity/growth/heatmap') || url.endsWith('/activity/growth/heatmap')) {
      heatmapReads++;
      return jsonResponse({
        code: 0,
        data: { today: { is_active: heatmapReads >= 3, score: heatmapReads >= 3 ? 5 : 0, date: '2026-12-06' } },
      });
    }
    if (url.endsWith('/console/as/conversations/') && init.method === 'POST') {
      const payload = JSON.parse(init.body);
      assert.equal(init.headers['x-codebuddy-request'], '1');
      assert.equal(init.headers['x-client-platform'], 'web');
      assert.equal(init.headers['user-agent'], 'WorkBuddy/5.8.3');
      if (Object.hasOwn(payload, 'plugins')) return new Response('{}', { status: 400 });
      return jsonResponse({ code: 0, data: { id: 'conv-123' } });
    }
    if (url.endsWith('/console/as/conversations/conv-123/session') && init.method === 'GET') {
      return jsonResponse({
        code: 0,
        data: { link: 'https://acp.codebuddy.cn/room/conv-123', token: 'fixture-acp-session-token', sessionId: 'sess-123' },
      });
    }
    if (url === 'https://acp.codebuddy.cn/room/conv-123/api/v1/acp' && init.method === 'GET') {
      assert.equal(init.headers.accept, 'text/event-stream');
      assert.equal(init.headers.authorization, 'Bearer fixture-acp-session-token');
      return new Response('', { status: 200, headers: { 'acp-connection-id': 'conn-99' } });
    }
    if (url === 'https://acp.codebuddy.cn/room/conv-123/api/v1/acp' && init.method === 'POST') {
      assert.equal(init.headers['acp-connection-id'], 'conn-99');
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'session/prompt') {
        assert.equal(rpc.params.sessionId, 'sess-123');
        assert.equal(rpc.params.prompt[0].text, '你好');
      }
      return new Response(`data: {"jsonrpc":"2.0","id":${rpc.id},"result":{"ok":true}}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url === 'https://acp.codebuddy.cn/room/conv-123/api/v1/acp' && init.method === 'DELETE') {
      assert.equal(init.headers['acp-connection-id'], 'conn-99');
      deleted = true;
      return new Response('', { status: 204 });
    }
    assert.fail('Unexpected ACP call: ' + init.method + ' ' + url);
  });

  const waits = [];
  const entry = { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' } };
  const result = await triggerGrowthActivityAcp({
    wire: new WireApi(entry),
    entry,
    credential: credential(),
    model: 'glm-5.3-flash',
    pause: async (ms) => { waits.push(ms); },
  });
  assert.equal(result.status, 'activated');
  assert.equal(result.conversationId, 'conv-123');
  assert.equal(result.score, 5);
  assert.equal(deleted, true);
  assert.deepEqual(waits, [1500]);
  assert.ok(seen.some((call) => call.method === 'POST' && call.url.endsWith('/api/v1/acp') && call.body.includes('"initialize"')));
  assert.ok(seen.some((call) => call.method === 'POST' && call.url.endsWith('/api/v1/acp') && call.body.includes('"session/prompt"')));
});

test('triggerGrowthActivityAcp still sends DELETE in finally when session/prompt fails', async () => {
  let deleted = false;
  fakeNative(async (url, init) => {
    if (url.endsWith('/heatmap')) return jsonResponse({ code: 0, data: { today: { is_active: false, score: 0 } } });
    if (url.endsWith('/console/as/conversations/')) return jsonResponse({ code: 0, data: { id: 'conv-err' } });
    if (url.endsWith('/session')) return jsonResponse({ code: 0, data: { link: 'https://acp.codebuddy.cn/room/conv-err/acp', token: 'fixture-acp-token', sessionId: 'sess-err' } });
    if (url.endsWith('/acp') && init.method === 'GET') return new Response('', { status: 200, headers: { 'acp-connection-id': 'conn-err' } });
    if (url.endsWith('/acp') && init.method === 'POST') {
      const rpc = JSON.parse(init.body);
      if (rpc.method === 'session/prompt') return new Response('{}', { status: 500 });
      return new Response(`data: {"jsonrpc":"2.0","id":${rpc.id},"result":{}}\n\n`, { status: 200 });
    }
    if (url.endsWith('/acp') && init.method === 'DELETE') { deleted = true; return new Response('', { status: 204 }); }
    assert.fail('Unexpected route ' + url);
  });
  const entry = { kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', options: { region: 'cn' } };
  await assert.rejects(() => triggerGrowthActivityAcp({
    wire: new WireApi(entry),
    entry,
    credential: credential(),
    model: 'glm-5.3-flash',
    pause: async () => {},
  }), { kind: 'server' });
  assert.equal(deleted, true);
});
