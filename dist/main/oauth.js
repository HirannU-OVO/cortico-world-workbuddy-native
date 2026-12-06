import { WorkBuddyError } from './errors.js';
import { delay } from './async.js';
import { knownRegionOf, loginUrl } from './urls.js';

function first(object, keys) {
  if (!object || typeof object !== 'object') return '';
  for (const key of keys) {
    const value = object[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function optional(object, keys) {
  const value = first(object, keys);
  return value === '' ? undefined : value;
}

function expiryMs(source, absoluteKeys, ttlKeys, now = Date.now()) {
  if (!source || typeof source !== 'object') return undefined;
  for (const key of absoluteKeys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 0xe8d4a51000 ? value : value * 1000;
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      const parsed = Number(value);
      if (parsed > 0) return parsed > 0xe8d4a51000 ? parsed : parsed * 1000;
    }
  }
  for (const key of ttlKeys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return now + value * 1000;
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      const parsed = Number(value);
      if (parsed > 0) return now + parsed * 1000;
    }
  }
  return undefined;
}

export function jwtIdentityOf(token) {
  const empty = { sub: '', nickname: '', displayName: '', uin: '', preferredUsername: '', enterpriseId: '' };
  if (typeof token !== 'string') return empty;
  const parts = token.split('.');
  if (parts.length < 2) return empty;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
  } catch {
    return empty;
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return empty;
  return {
    sub: first(claims, ['sub', 'Sub']),
    nickname: first(claims, ['nickname', 'NickName']),
    displayName: first(claims, ['displayName', 'DisplayName', 'name', 'Name']),
    uin: first(claims, ['uin', 'Uin']),
    preferredUsername: first(claims, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
    enterpriseId: first(claims, ['enterpriseId', 'EnterpriseID', 'EnterpriseId']),
  };
}

export async function beginOAuth(wire, target, signal) {
  // R/src/oauth.ts:117-153; PLAN-v3 §5.1: remote polling, no local callback listener.
  const data = await wire.json(target.billing + '/v2/plugin/auth/state?platform=workbuddy',
    { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}' }, signal, 'oauth');
  const state = first(data, ['state', 'State']);
  if (!state || state.length > 4096) throw new WorkBuddyError('protocol');
  const verificationUri = loginUrl(first(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
    target.billing + '/login?state=' + encodeURIComponent(state), target.region);
  return { state, verificationUri, expiresAt: Date.now() + 600_000, target };
}

export async function pollOAuth(wire, session, signal) {
  // R/src/oauth.ts:164-211: non-success token envelopes normally mean authorization is pending.
  while (Date.now() < session.expiresAt) {
    let data;
    try {
      data = await wire.json(session.target.billing + '/v2/plugin/auth/token?state=' + encodeURIComponent(session.state),
        { method: 'GET', headers: { Accept: 'application/json' } }, signal, 'oauth');
    } catch (error) {
      if (signal.aborted || ['gateway-auth', 'channel-reject', 'soft-rate', 'account-rate'].includes(error.kind)) throw error;
      await delay(2000, signal);
      continue;
    }
    const accessToken = first(data, ['accessToken', 'access_token', 'AccessToken']);
    if (accessToken) return collectAccount(wire, session, accessToken, data, signal);
    await delay(2000, signal);
  }
  throw new WorkBuddyError('timeout');
}

export async function collectAccount(wire, session, accessToken, tokenData, signal) {
  // R/src/oauth.ts:279: current profile first, legacy profile second, JWT identity last.
  const tokenDomain = first(tokenData, ['domain', 'Domain']);
  if (tokenDomain && knownRegionOf(tokenDomain) !== session.target.region) throw new WorkBuddyError('auth-invalid');
  const headers = { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' };
  if (tokenDomain) headers['X-Domain'] = tokenDomain;
  let profile = {};
  for (const path of ['/v2/plugin/account', '/v2/plugin/login/account']) {
    try {
      const candidate = await wire.json(session.target.billing + path, { method: 'GET', headers }, signal, 'oauth');
      if (first(candidate, ['uid', 'Uid', 'userId', 'UserID'])) {
        profile = candidate;
        break;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const domain = tokenDomain || first(profile, ['domain', 'Domain']) || new URL(session.target.billing).hostname;
  if (knownRegionOf(domain) !== session.target.region) throw new WorkBuddyError('auth-invalid');
  const jwt = jwtIdentityOf(accessToken);
  const uid = first(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub;
  const refreshToken = first(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']);
  if (!uid || !refreshToken) throw new WorkBuddyError('auth-invalid');

  const nickname = optional(profile, ['nickname', 'NickName', 'ScreenName']) ??
    (jwt.nickname || jwt.preferredUsername || undefined);
  const displayName = optional(profile, ['displayName', 'DisplayName', 'name', 'Name']) ??
    (jwt.displayName || nickname);
  const uin = optional(profile, ['uin', 'Uin']) ?? (jwt.uin || undefined);
  const enterpriseId = optional(profile, ['enterpriseId', 'EnterpriseID', 'EnterpriseId']) ??
    optional(tokenData, ['enterpriseId', 'EnterpriseID', 'EnterpriseId']) ??
    (jwt.enterpriseId || undefined);
  const now = Date.now();
  const expiresAtMs = expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'], now) ?? 0;
  const refreshExpiresAtMs = expiryMs(tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in'], now);

  return {
    accessToken,
    refreshToken,
    uid,
    domain,
    expiresAtMs,
    source: 'oauth',
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    ...(nickname === undefined ? {} : { nickname }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
  };
}
