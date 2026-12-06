import test from 'node:test';
import assert from 'node:assert/strict';
import { beginOAuth, collectAccount, jwtIdentityOf, pollOAuth } from '../src/oauth.js';

function fakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

test('beginOAuth returns state, verificationUri, expiresAt, target', async () => {
  const wire = {
    async json(url) {
      assert.ok(url.endsWith('/v2/plugin/auth/state?platform=workbuddy'));
      return { state: 'fixture-state-1', authUrl: 'https://www.codebuddy.cn/login?state=fixture-state-1' };
    },
  };
  const target = { region: 'cn', billing: 'https://www.codebuddy.cn', chat: 'https://copilot.tencent.com/v2' };
  const session = await beginOAuth(wire, target, new AbortController().signal);
  assert.equal(session.state, 'fixture-state-1');
  assert.equal(session.verificationUri, 'https://www.codebuddy.cn/login?state=fixture-state-1');
  assert.equal(session.target, target);
  assert.ok(session.expiresAt > Date.now());
});

test('collectAccount extracts nickname, displayName, uin, uid, enterpriseId, domain, expiresAtMs, refreshExpiresAtMs', async () => {
  const calls = [];
  const wire = {
    async json(url) {
      calls.push(url);
      if (url.endsWith('/v2/plugin/account')) {
        return {
          uid: 'fixture-uid-1',
          uin: 123456,
          nickname: '主站昵称',
          displayName: '显示名称',
          enterpriseId: 'ent-1',
        };
      }
      throw new Error('Unexpected call: ' + url);
    },
  };
  const session = { target: { region: 'cn', billing: 'https://www.codebuddy.cn' }, expiresAt: Date.now() + 60_000, state: 's' };
  const account = await collectAccount(
    wire,
    session,
    'fixture-access-token',
    {
      refreshToken: 'fixture-refresh-token',
      domain: 'codebuddy.cn',
      expiresIn: 3600,
      refreshExpiresIn: 86400,
    },
    new AbortController().signal,
  );
  assert.deepEqual(calls, ['https://www.codebuddy.cn/v2/plugin/account']);
  assert.equal(account.uid, 'fixture-uid-1');
  assert.equal(account.uin, '123456');
  assert.equal(account.nickname, '主站昵称');
  assert.equal(account.displayName, '显示名称');
  assert.equal(account.enterpriseId, 'ent-1');
  assert.equal(account.domain, 'codebuddy.cn');
  assert.equal(account.source, 'oauth');
  assert.ok(account.expiresAtMs > Date.now() + 3_500_000);
  assert.ok(account.refreshExpiresAtMs > Date.now() + 86_000_000);
});

test('collectAccount falls back from /account to /login/account and then unsigned JWT claims', async () => {
  const token = fakeJwt({
    sub: 'fixture-jwt-sub',
    nickname: 'JWT昵称',
    displayName: 'JWT显示名',
    uin: '98765',
    enterpriseId: 'ent-jwt',
  });
  assert.equal(jwtIdentityOf(token).sub, 'fixture-jwt-sub');

  const visited = [];
  const wire = {
    async json(url) {
      visited.push(url);
      if (url.includes('/auth/token?')) {
        return {
          access_token: token,
          refresh_token: 'fixture-refresh-jwt',
          expires_at: 1_900_000_000,
          refresh_expires_at: 1_910_000_000_000,
        };
      }
      // Both profile endpoints return empty (e.g. 12151)
      return {};
    },
  };
  const session = {
    state: 'fixture-s',
    expiresAt: Date.now() + 60_000,
    target: { region: 'global', billing: 'https://www.workbuddy.ai' },
  };
  const account = await pollOAuth(wire, session, new AbortController().signal);
  assert.ok(visited.includes('https://www.workbuddy.ai/v2/plugin/account'));
  assert.ok(visited.includes('https://www.workbuddy.ai/v2/plugin/login/account'));
  assert.equal(account.uid, 'fixture-jwt-sub');
  assert.equal(account.nickname, 'JWT昵称');
  assert.equal(account.displayName, 'JWT显示名');
  assert.equal(account.uin, '98765');
  assert.equal(account.enterpriseId, 'ent-jwt');
  assert.equal(account.domain, 'www.workbuddy.ai');
  assert.equal(account.expiresAtMs, 1_900_000_000_000);
  assert.equal(account.refreshExpiresAtMs, 1_910_000_000_000);
});
