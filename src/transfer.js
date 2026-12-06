import { WorkBuddyError } from './errors.js';
import { knownRegionOf } from './urls.js';
import { cleanAlias } from './accounts.js';

export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;

function maskUid(uid) {
  if (typeof uid !== 'string') return '';
  const trimmed = uid.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '****';
  return trimmed.slice(0, 3) + '****' + trimmed.slice(-2);
}

function displayString(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function normalizeExpiryMs(value) {
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value > 0xe8d4a51000 ? value : value * 1000;
}

function stripRedundantRaw(record) {
  let changed = false;
  const kept = {};
  for (const [key, value] of Object.entries(record)) {
    if (key !== 'auth_raw' && key.endsWith('_raw')) {
      changed = true;
      continue;
    }
    kept[key] = value;
  }
  return changed ? kept : record;
}

function recordsOf(parsed, depth = 0) {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  for (const key of ['accounts', 'data', 'records']) {
    if (Array.isArray(parsed[key])) return parsed[key];
  }
  if (depth >= 1) return undefined;
  for (const key of ['data', 'result']) {
    const inner = parsed[key];
    if (typeof inner !== 'object' || inner === null) continue;
    const nested = recordsOf(inner, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function describeShape(parsed) {
  if (parsed === null) return 'null';
  if (Array.isArray(parsed)) return 'an array';
  if (typeof parsed !== 'object') return 'a ' + typeof parsed;
  const keys = Object.keys(parsed);
  return keys.length === 0 ? 'an empty object' : 'an object with keys: ' + keys.slice(0, 8).join(', ');
}

function parseTransferPayload(rawJson) {
  let text;
  if (Buffer.isBuffer(rawJson)) {
    if (rawJson.byteLength > MAX_TRANSFER_BYTES) throw new Error('transfer file exceeds 64 MiB limit');
    text = rawJson.toString('utf8');
  } else if (typeof rawJson === 'string') {
    if (Buffer.byteLength(rawJson, 'utf8') > MAX_TRANSFER_BYTES) throw new Error('transfer file exceeds 64 MiB limit');
    text = rawJson;
  } else {
    throw new Error('transfer payload must be a JSON string or Buffer');
  }
  if (text.trim() === '') throw new Error('transfer file is empty');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error('transfer file is not valid JSON: ' + (error instanceof Error ? error.message : String(error)));
  }
  const records = recordsOf(parsed);
  if (records === undefined) {
    throw new Error(
      'transfer file must be a JSON array of account records; this file is ' +
      describeShape(parsed) +
      '. Accepted wrappers: {"accounts": [...]}, {"data": [...]}, {"records": [...]}.',
    );
  }
  for (const [index, item] of records.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('transfer file item ' + (index + 1) + ' is not an account object');
    }
  }
  return records.map(stripRedundantRaw);
}

function rawContainers(record) {
  const raw = record.auth_raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { auth: {}, account: {} };
  const auth = raw.auth && typeof raw.auth === 'object' && !Array.isArray(raw.auth) ? raw.auth : raw;
  const account = raw.account && typeof raw.account === 'object' && !Array.isArray(raw.account) ? raw.account : raw;
  return { auth, account };
}

function extractTransferFields(record) {
  const { auth, account } = rawContainers(record);
  const accessToken = typeof record.access_token === 'string' && record.access_token.trim() !== ''
    ? record.access_token
    : typeof auth.accessToken === 'string' && auth.accessToken.trim() !== ''
      ? auth.accessToken
      : '';
  const refreshToken = typeof record.refresh_token === 'string'
    ? record.refresh_token
    : typeof auth.refreshToken === 'string'
      ? auth.refreshToken
      : '';
  const uid = displayString(record.uid) || displayString(account.uid);
  const uin = displayString(record.uin) || displayString(account.uin);
  const nickname = displayString(record.nickname) || displayString(account.nickname);
  const domain = displayString(record.domain) || displayString(auth.domain);
  const enterpriseId = displayString(record.enterpriseId) || displayString(account.enterpriseId);
  const expiresAtMs = normalizeExpiryMs(record.expiresAt) || normalizeExpiryMs(auth.expiresAt);
  const refreshExpiresAtMs = normalizeExpiryMs(record.refreshExpiresAt) || normalizeExpiryMs(auth.refreshExpiresAt);
  return {
    accessToken,
    refreshToken,
    uid,
    ...(uin ? { uin } : {}),
    ...(nickname ? { nickname } : {}),
    domain,
    ...(enterpriseId ? { enterpriseId } : {}),
    expiresAtMs,
    ...(refreshExpiresAtMs > 0 ? { refreshExpiresAtMs } : {}),
  };
}

/**
 * Export all ready accounts for `region` in DSH-compatible JSON array format.
 */
export function exportAccounts(accountStore, { region } = {}) {
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  const records = [];
  for (const row of accountStore.rows) {
    if (row.region !== region) continue;
    let credential;
    try {
      credential = accountStore.credential(row.id).credential;
    } catch {
      continue;
    }
    const nickname = credential.nickname ?? row.alias;
    records.push({
      uid: credential.uid,
      nickname,
      domain: credential.domain,
      access_token: credential.accessToken,
      refresh_token: credential.refreshToken,
      expiresAt: credential.expiresAtMs > 0 ? credential.expiresAtMs : 0,
      ...(credential.refreshExpiresAtMs !== undefined ? { refreshExpiresAt: credential.refreshExpiresAtMs } : {}),
      ...(credential.enterpriseId !== undefined ? { enterpriseId: credential.enterpriseId } : {}),
      auth_raw: {
        version: 1,
        accountId: row.id,
        auth: {
          accessToken: credential.accessToken,
          refreshToken: credential.refreshToken,
          expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1000) : 0,
          ...(credential.refreshExpiresAtMs !== undefined
            ? { refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1000) }
            : {}),
          domain: credential.domain,
        },
        account: {
          uid: credential.uid,
          ...(credential.uin !== undefined ? { uin: credential.uin } : {}),
          ...(credential.nickname !== undefined ? { nickname: credential.nickname } : {}),
          ...(credential.enterpriseId !== undefined ? { enterpriseId: credential.enterpriseId } : {}),
        },
      },
    });
  }
  return records;
}

/**
 * Desensitized preview of a DSH-compatible transfer payload (never leaks tokens).
 */
export function previewImport(rawJson, { region } = {}) {
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  const records = parseTransferPayload(rawJson);
  const accounts = records.map((record, index) => {
    const fields = extractTransferFields(record);
    const hasToken = fields.accessToken !== '';
    const regionMatch = knownRegionOf(fields.domain) === region && fields.uid !== '';
    return {
      index,
      uidMasked: maskUid(fields.uid),
      nickname: fields.nickname ?? '',
      domain: fields.domain,
      ...(fields.enterpriseId ? { enterpriseId: fields.enterpriseId } : {}),
      expiresAtMs: fields.expiresAtMs,
      hasToken,
      regionMatch,
    };
  });
  const validCount = accounts.filter((item) => item.hasToken && item.regionMatch).length;
  return {
    total: accounts.length,
    validCount,
    skippedCount: accounts.length - validCount,
    accounts,
  };
}

/**
 * Import a DSH-compatible JSON payload into `accountStore`, strictly enforcing `knownRegionOf(domain) === region`.
 */
export async function applyImport(accountStore, rawJson, { region, valid = () => true } = {}) {
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  if (!valid()) throw new WorkBuddyError('cancelled');
  const records = parseTransferPayload(rawJson);
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const errors = [];

  for (const [index, record] of records.entries()) {
    if (!valid()) throw new WorkBuddyError('cancelled');
    const fields = extractTransferFields(record);
    if (!fields.accessToken) {
      skipped++;
      errors.push({ index: index + 1, reason: 'missing-access-token' });
      continue;
    }
    if (!fields.uid) {
      skipped++;
      errors.push({ index: index + 1, reason: 'missing-uid' });
      continue;
    }
    if (knownRegionOf(fields.domain) !== region) {
      skipped++;
      errors.push({ index: index + 1, reason: 'region-mismatch' });
      continue;
    }
    const existing = accountStore.findByIdentity?.(fields);
    const alias = existing
      ? existing.row.alias
      : cleanAlias(fields.nickname, { fallback: 'WorkBuddy 导入账号' });
    try {
      await accountStore.save({ ...fields, source: 'transfer' }, alias, valid);
      if (existing) updated++;
      else imported++;
    } catch (error) {
      if (error instanceof WorkBuddyError && error.kind === 'cancelled') throw error;
      skipped++;
      errors.push({ index: index + 1, reason: error instanceof WorkBuddyError ? error.kind : 'save-failed' });
    }
  }

  return { imported, updated, skipped, errors };
}
