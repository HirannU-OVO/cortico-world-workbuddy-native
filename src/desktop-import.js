import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireNativeHost } from './native-host.js';
import { WorkBuddyError } from './errors.js';
import { abortable } from './async.js';
import { knownRegionOf, endpoints } from './urls.js';
import { cleanAlias } from './accounts.js';
import { decryptDesktopDocument, hasEncryptedCredentialFields } from './at-rest.js';

function checkImport({ signal, valid = () => true } = {}) {
  if (signal?.aborted || !valid()) throw new WorkBuddyError('cancelled');
}

function maskUid(uid) {
  if (typeof uid !== 'string') return null;
  const trimmed = uid.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 6) return '****';
  return trimmed.slice(0, 3) + '****' + trimmed.slice(-2);
}

function normalizeExpiryMs(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 10_000_000_000 ? value * 1000 : value;
}

// Explicit import only: inspect CodeBuddy's documented live auth directory, never backups or browser stores.
export function desktopAuthRoots(env = process.env, home = homedir()) {
  const roots = [env.LOCALAPPDATA, env.APPDATA].filter((value) => typeof value === 'string' && isAbsolute(value))
    .map((base) => resolve(base, 'CodeBuddyExtension', 'Data', 'Public', 'auth'));
  if (roots.length) return [...new Set(roots)];
  return [resolve(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')];
}

function decodeDocument(value, depth = 0) {
  if (depth > 5) return null;
  if (typeof value === 'string') {
    try { return decodeDocument(JSON.parse(value), depth + 1); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (hasEncryptedCredentialFields(value)) {
    const error = new Error('找到的桌面登录文件使用应用专属加密；当前无法安全导入。');
    error.code = 'WORKBUDDY_DESKTOP_ENCRYPTED';
    throw error;
  }
  const auth = value.auth && typeof value.auth === 'object' ? value.auth
    : value.session && typeof value.session === 'object' ? value.session : value;
  const identity = value.identity && typeof value.identity === 'object' ? value.identity
    : value.account && typeof value.account === 'object' ? value.account : value;
  const accessToken = auth.accessToken;
  const refreshToken = auth.refreshToken;
  if (typeof accessToken !== 'string' || !accessToken.trim() ||
      typeof refreshToken !== 'string' || !refreshToken.trim()) return null;
  const uid = identity.uid ?? value.uid ?? auth.uid;
  const domain = auth.domain ?? value.domain;
  if (typeof uid !== 'string' || !uid.trim() || typeof domain !== 'string' || !domain.trim()) return null;
  const expiry = Number.isFinite(auth.expiresAt) ? auth.expiresAt
    : Number.isFinite(auth.expiresAtMs) ? auth.expiresAtMs : 0;
  const refreshExpiry = Number.isFinite(auth.refreshExpiresAt) ? auth.refreshExpiresAt
    : Number.isFinite(auth.refreshExpiresAtMs) ? auth.refreshExpiresAtMs : 0;
  const lastRefresh = Number.isFinite(auth.lastRefreshTime) ? auth.lastRefreshTime
    : Number.isFinite(auth.lastRefreshAtMs) ? auth.lastRefreshAtMs : 0;
  return {
    accessToken,
    refreshToken,
    uid,
    domain,
    expiresAtMs: normalizeExpiryMs(expiry),
    ...(refreshExpiry > 0 ? { refreshExpiresAtMs: normalizeExpiryMs(refreshExpiry) } : {}),
    ...(lastRefresh > 0 ? { lastRefreshAtMs: normalizeExpiryMs(lastRefresh) } : {}),
    ...(typeof identity.enterpriseId === 'string' && identity.enterpriseId.trim() ? { enterpriseId: identity.enterpriseId.trim() } : {}),
    ...(typeof identity.nickname === 'string' && identity.nickname.trim() ? { nickname: identity.nickname.trim() } : {}),
    ...(typeof identity.displayName === 'string' && identity.displayName.trim() ? { displayName: identity.displayName.trim() } : {}),
    ...(typeof identity.uin === 'string' && identity.uin.trim() ? { uin: identity.uin.trim() } : {}),
  };
}

async function decodeDesktopDocumentWithAtRest(value, decryptOptions) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (hasEncryptedCredentialFields(value)) {
    const decrypted = await decryptDesktopDocument(value, decryptOptions);
    return decodeDocument(decrypted);
  }
  return decodeDocument(value);
}

/**
 * DSH 的 WorkBuddy vault：`<DSH home>/workbuddy-vault/<region>/<accountId>.json`。
 */
export function dshVaultRoots(env = process.env, home = homedir()) {
  const home_ = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim() : resolve(home, '.dsh');
  return [resolve(home_, 'workbuddy-vault')];
}

const REGION_DOMAINS = { cn: 'www.workbuddy.cn', global: 'www.workbuddy.ai' };

function decodeVaultEntry(document, region) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  const auth = document.auth && typeof document.auth === 'object' ? document.auth : null;
  const account = document.account && typeof document.account === 'object' ? document.account : null;
  if (!auth || !account) return null;
  const accessToken = auth.accessToken;
  const refreshToken = auth.refreshToken;
  if (typeof accessToken !== 'string' || !accessToken.trim()) return null;
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) return null;
  const uid = account.uid;
  if (typeof uid !== 'string' || !uid.trim()) return null;
  const domain = typeof auth.domain === 'string' && auth.domain.trim() !== ''
    ? auth.domain.trim() : REGION_DOMAINS[region];
  if (typeof domain !== 'string' || !domain.trim()) return null;
  const expiry = Number.isFinite(auth.expiresAt) ? auth.expiresAt
    : Number.isFinite(auth.expiresAtMs) ? auth.expiresAtMs : 0;
  const refreshExpiry = Number.isFinite(auth.refreshExpiresAt) ? auth.refreshExpiresAt
    : Number.isFinite(auth.refreshExpiresAtMs) ? auth.refreshExpiresAtMs : 0;
  const lastRefresh = Number.isFinite(auth.lastRefreshTime) ? auth.lastRefreshTime
    : Number.isFinite(auth.lastRefreshAtMs) ? auth.lastRefreshAtMs
      : Number.isFinite(document.refreshedAtMs) ? document.refreshedAtMs : 0;
  return {
    accessToken,
    refreshToken,
    uid,
    domain,
    expiresAtMs: normalizeExpiryMs(expiry),
    ...(refreshExpiry > 0 ? { refreshExpiresAtMs: normalizeExpiryMs(refreshExpiry) } : {}),
    ...(lastRefresh > 0 ? { lastRefreshAtMs: normalizeExpiryMs(lastRefresh) } : {}),
    ...(typeof account.enterpriseId === 'string' && account.enterpriseId.trim() ? { enterpriseId: account.enterpriseId.trim() } : {}),
    ...(typeof account.nickname === 'string' && account.nickname.trim() ? { nickname: account.nickname.trim() } : {}),
    ...(typeof account.displayName === 'string' && account.displayName.trim() ? { displayName: account.displayName.trim() } : {}),
    ...(typeof account.uin === 'string' && account.uin.trim() ? { uin: account.uin.trim() } : {}),
  };
}

export async function readDshVaultSession({
  roots = dshVaultRoots(), regions = ['cn', 'global'], read = readFile, list = readdir,
  signal, valid = () => true,
} = {}) {
  requireNativeHost();
  const scope = { signal, valid };
  for (const region of regions) {
    for (const candidateRoot of roots) {
      checkImport(scope);
      let dir;
      let names;
      try {
        dir = await abortable(realpath(resolve(candidateRoot, region)), signal);
        names = await abortable(list(dir), signal);
      } catch (error) {
        if (error instanceof WorkBuddyError) throw error;
        if (error.code === 'ENOENT' || error.code === 'EACCES') continue;
        throw new WorkBuddyError('storage');
      }
      const entries = names.filter((name) => /^[0-9a-z]+\.json$/i.test(name)).sort();
      for (const name of entries) {
        checkImport(scope);
        const file = resolve(dir, name);
        if (!inside(dir, file)) continue;
        try {
          const [fileInfo, actual] = await Promise.all([lstat(file), realpath(file)]);
          if (fileInfo.isSymbolicLink() || !fileInfo.isFile() || fileInfo.size > 1_048_576) continue;
          if (!inside(dir, actual)) continue;
          checkImport(scope);
          const document = JSON.parse((await abortable(read(file, { signal }), signal)).toString('utf8'));
          checkImport(scope);
          const credential = decodeVaultEntry(document, region);
          if (credential) return { credential, source: file, kind: 'dsh-vault', region };
        } catch (error) {
          if (error instanceof WorkBuddyError) throw error;
          continue;
        }
      }
    }
  }
  return null;
}

function inside(root, file) {
  const normalize = process.platform === 'win32' ? (value) => value.toLowerCase() : (value) => value;
  const base = normalize(resolve(root));
  const target = normalize(resolve(file));
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function readDesktopSession({
  roots = desktopAuthRoots(), read = readFile, list = readdir, signal, valid = () => true, decryptOptions,
} = {}) {
  requireNativeHost();
  const scope = { signal, valid };
  let found = false;
  for (const candidateRoot of roots) {
    checkImport(scope);
    let root;
    let names;
    try {
      root = await abortable(realpath(resolve(candidateRoot)), signal);
      names = await abortable(list(root), signal);
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error;
      if (error.code === 'ENOENT' || error.code === 'EACCES') continue;
      throw new WorkBuddyError('storage');
    }
    const live = names.filter((name) => /^workbuddy-desktop(?:-ai)?\.info$/i.test(name));
    if (!live.length) continue;
    found = true;
    for (const name of live) {
      checkImport(scope);
      const file = resolve(root, name);
      if (!inside(root, file)) throw new WorkBuddyError('storage');
      try {
        const [rootInfo, fileInfo, actual] = await Promise.all([lstat(root), lstat(file), realpath(file)]);
        if (!rootInfo.isDirectory() || fileInfo.isSymbolicLink() || !fileInfo.isFile() || !inside(root, actual) || fileInfo.size > 1_048_576) continue;
        checkImport(scope);
        const document = JSON.parse((await abortable(read(file, { signal }), signal)).toString('utf8'));
        checkImport(scope);
        const credential = await decodeDesktopDocumentWithAtRest(document, decryptOptions);
        if (credential) return { credential, source: file };
      } catch (error) {
        if (error instanceof WorkBuddyError) throw error;
        if (error.code === 'WORKBUDDY_DESKTOP_ENCRYPTED') throw error;
        if (error.code === 'EACCES') continue;
      }
    }
  }
  throw new Error(found
    ? '找到了 CodeBuddy 桌面登录文件，但它不是可安全导入的会话格式。'
    : '未找到 CodeBuddy 桌面端的当前登录文件。');
}

async function inspectCandidateMetadata(actual, kind, region, { signal, accountStore, decryptOptions } = {}) {
  let doc;
  try {
    const raw = (await abortable(readFile(actual, { signal }), signal)).toString('utf8');
    doc = JSON.parse(raw);
  } catch (error) {
    if (error instanceof WorkBuddyError) throw error;
    return { encrypted: false, credential: null };
  }
  const encrypted = kind !== 'dsh-vault' && hasEncryptedCredentialFields(doc);
  let credential = null;
  try {
    credential = kind === 'dsh-vault'
      ? decodeVaultEntry(doc, region)
      : await decodeDesktopDocumentWithAtRest(doc, decryptOptions);
  } catch (error) {
    if (error instanceof WorkBuddyError) throw error;
    // Decryption unavailable during discovery: keep candidate listed with encrypted: true and null metadata.
  }
  const regionMismatch = Boolean(credential && knownRegionOf(credential.domain) && knownRegionOf(credential.domain) !== region);
  const alreadyImportedHint = Boolean(credential && accountStore?.findByIdentity?.(credential));
  return { encrypted, credential, regionMismatch, alreadyImportedHint };
}

/**
 * 扫描本机可导入的 WorkBuddy 账号候选（DSH vault 与桌面 `.info` / `WORKBUDDY_AUTH_FILE`）。
 * 仅返回脱敏预览元数据，绝不暴露 token 或明文 uid。
 */
export async function discoverDesktopCandidates({
  region, signal, valid = () => true,
  dsh, desktop, env = process.env, home = homedir(), accountStore, decryptOptions,
} = {}) {
  requireNativeHost();
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  const dshRoots = dsh?.roots ?? dshVaultRoots(env, home);
  const desktopRoots = desktop?.roots ?? desktopAuthRoots(env, home);
  const explicitAuthFile = desktop ? desktop.authFile : env.WORKBUDDY_AUTH_FILE;
  const candidates = [];
  const seenFiles = new Set();
  const scope = { signal, valid };

  const addCandidate = async (actual, root, info, kind) => {
    const key = process.platform === 'win32' ? actual.toLowerCase() : actual;
    if (seenFiles.has(key)) return;
    seenFiles.add(key);
    const meta = await inspectCandidateMetadata(actual, kind, region, { signal, accountStore, decryptOptions });
    if (meta.regionMismatch) return;
    const cred = meta.credential;
    const nickname = cred?.nickname ?? null;
    const uidMasked = maskUid(cred?.uid);
    const baseLabel = (kind === 'dsh-vault' ? 'DSH 登录副本' : 'CodeBuddy 当前登录文件') + ' · ' + region;
    const suffix = nickname ? nickname : uidMasked ? uidMasked : '候选 ' + (candidates.length + 1);
    candidates.push({
      id: randomUUID(),
      label: baseLabel + ' · ' + suffix,
      kind,
      region,
      nickname,
      uidMasked,
      expiresAtMs: cred?.expiresAtMs > 0 ? cred.expiresAtMs : null,
      encrypted: meta.encrypted,
      alreadyImportedHint: meta.alreadyImportedHint,
      file: actual,
      root,
      size: info.size,
      mtimeMs: info.mtimeMs,
    });
  };

  const sources = [
    ...(dshRoots ?? []).map((root) => ({ root: resolve(root, region), kind: 'dsh-vault' })),
    ...(desktopRoots ?? []).map((root) => ({ root, kind: 'desktop-info' })),
  ];
  for (const source of sources) {
    checkImport(scope);
    let root, names;
    try {
      root = await abortable(realpath(source.root), signal);
      names = await abortable(readdir(root), signal);
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error;
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue;
      throw new WorkBuddyError('storage');
    }
    for (const name of names.sort().slice(0, 200)) {
      checkImport(scope);
      const accepted = source.kind === 'dsh-vault'
        ? /^[0-9a-z]+\.json$/i.test(name)
        : /^workbuddy-desktop(?:-ai)?\.info$/i.test(name);
      if (!accepted) continue;
      const file = resolve(root, name);
      try {
        const [info, actual] = await Promise.all([lstat(file), realpath(file)]);
        if (!inside(root, actual) || info.isSymbolicLink() || !info.isFile() || info.size > 1_048_576) continue;
        await addCandidate(actual, root, info, source.kind);
      } catch (error) {
        if (error instanceof WorkBuddyError) throw error;
      }
    }
  }

  if (typeof explicitAuthFile === 'string' && explicitAuthFile.trim() !== '') {
    checkImport(scope);
    const resolved = resolve(explicitAuthFile.trim());
    try {
      const [info, actual] = await Promise.all([lstat(resolved), realpath(resolved)]);
      const root = dirname(actual);
      if (!info.isSymbolicLink() && info.isFile() && info.size <= 1_048_576 && inside(root, actual)) {
        await addCandidate(actual, root, info, 'desktop-info');
      }
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error;
    }
  }

  checkImport(scope);
  return candidates;
}

async function readCandidateCredential(candidate, region, { signal, valid = () => true, entry, decryptOptions } = {}) {
  const scope = { signal, valid };
  checkImport(scope);
  if (!candidate || candidate.region !== region || !inside(candidate.root, candidate.file)) {
    throw new WorkBuddyError('configuration');
  }
  const [info, actual] = await Promise.all([lstat(candidate.file), realpath(candidate.file)]);
  checkImport(scope);
  if (info.isSymbolicLink() || !info.isFile() || !inside(candidate.root, actual) || actual !== candidate.file ||
      info.size !== candidate.size || info.mtimeMs !== candidate.mtimeMs || info.size > 1_048_576) {
    throw new WorkBuddyError('configuration');
  }
  const bytes = await abortable(readFile(actual, { signal }), signal);
  checkImport(scope);
  if (bytes.byteLength > 1_048_576) throw new WorkBuddyError('storage');
  let credential;
  try {
    const doc = JSON.parse(bytes.toString('utf8'));
    credential = candidate.kind === 'dsh-vault'
      ? decodeVaultEntry(doc, region)
      : await decodeDesktopDocumentWithAtRest(doc, decryptOptions);
  } catch (error) {
    if (error.code === 'WORKBUDDY_DESKTOP_ENCRYPTED') throw error;
    if (error instanceof WorkBuddyError) throw error;
    throw new WorkBuddyError('configuration');
  }
  if (!credential || knownRegionOf(credential.domain) !== region) throw new WorkBuddyError('configuration');
  if (entry) {
    try { endpoints(entry, credential); } catch { throw new WorkBuddyError('configuration'); }
  }
  return credential;
}

/** The caller passes a private candidate obtained by the explicit scan, never a browser path. */
export async function importDesktopSession(accountStore, alias, options = {}) {
  alias = cleanAlias(alias, { fallback: '' });
  const { candidate, region, signal, valid = () => true, entry, decryptOptions } = options;
  requireNativeHost();
  const credential = await readCandidateCredential(candidate, region, { signal, valid, entry, decryptOptions });
  checkImport({ signal, valid });
  const account = await accountStore.save(
    { ...credential, source: candidate.kind },
    alias || credential.nickname || 'CodeBuddy 桌面账号',
    valid,
  );
  checkImport({ signal, valid });
  return { account, imported: true, source: candidate.kind, region };
}

function identityKeyOf(credential) {
  return credential.uid + '\0' + credential.domain.trim().toLowerCase() + '\0' + (credential.enterpriseId ?? '');
}

function isFresherCredential(candidate, incumbent) {
  const cRefresh = candidate.lastRefreshAtMs;
  const iRefresh = incumbent.lastRefreshAtMs;
  if (cRefresh !== undefined && iRefresh !== undefined) {
    if (cRefresh !== iRefresh) return cRefresh > iRefresh;
  } else if (cRefresh !== undefined && iRefresh === undefined) {
    return candidate.expiresAtMs >= incumbent.expiresAtMs;
  } else if (cRefresh === undefined && iRefresh !== undefined) {
    return false;
  }
  return (candidate.expiresAtMs ?? 0) > (incumbent.expiresAtMs ?? 0);
}

/**
 * 批量导入本机扫描到的同地域候选账号（按账号身份去重，保留已有别名或使用 nickname）。
 */
export async function importAllDesktopCandidates(accountStore, candidates, options = {}) {
  const { region, entry, signal, valid = () => true, decryptOptions } = options;
  requireNativeHost();
  checkImport({ signal, valid });
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  const list = Array.isArray(candidates)
    ? candidates
    : await discoverDesktopCandidates({ region, signal, valid, accountStore, decryptOptions });

  let skipped = 0;
  const errors = [];
  const byIdentity = new Map();
  for (const candidate of list) {
    checkImport({ signal, valid });
    if (!candidate || candidate.region !== region) {
      skipped++;
      continue;
    }
    let credential;
    try {
      credential = await readCandidateCredential(candidate, region, { signal, valid, entry, decryptOptions });
    } catch (error) {
      if (error instanceof WorkBuddyError && error.kind === 'cancelled') throw error;
      skipped++;
      errors.push({ id: candidate.id, kind: candidate.kind, code: error.code ?? error.kind ?? 'invalid' });
      continue;
    }
    const key = identityKeyOf(credential);
    const prev = byIdentity.get(key);
    if (!prev || isFresherCredential(credential, prev.credential)) {
      byIdentity.set(key, { candidate, credential });
    }
  }

  let imported = 0;
  let updated = 0;
  const accounts = [];
  for (const { candidate, credential } of byIdentity.values()) {
    checkImport({ signal, valid });
    const existing = accountStore.findByIdentity?.(credential);
    const alias = existing
      ? existing.row.alias
      : cleanAlias(credential.nickname || candidate.nickname, { fallback: 'CodeBuddy 桌面账号' });
    const account = await accountStore.save({ ...credential, source: candidate.kind }, alias, valid);
    accounts.push(account);
    if (existing) updated++;
    else imported++;
  }

  return { imported, updated, skipped, errors, accounts };
}

/**
 * 只读增量同步：仅当本机桌面 `.info` 或 DSH vault 里的实时凭证严格更新（`lastRefreshAtMs` / `expiresAtMs`）时
 * 才更新本地加密 vault；绝不回写任何桌面 `.info` 或 DSH vault 文件。
 */
export async function syncDesktopCredentials(accountStore, {
  region, entry, signal, valid = () => true, includeNew = false, dsh, desktop, decryptOptions,
} = {}) {
  requireNativeHost();
  checkImport({ signal, valid });
  if (!['cn', 'global'].includes(region)) throw new WorkBuddyError('configuration');
  const candidates = await discoverDesktopCandidates({
    region, signal, valid, dsh, desktop, accountStore, decryptOptions,
  });

  const byIdentity = new Map();
  const errors = [];
  let checked = 0;
  let skipped = 0;

  for (const candidate of candidates) {
    checkImport({ signal, valid });
    checked++;
    let credential;
    try {
      credential = await readCandidateCredential(candidate, region, { signal, valid, entry, decryptOptions });
    } catch (error) {
      if (error instanceof WorkBuddyError && error.kind === 'cancelled') throw error;
      skipped++;
      errors.push({ id: candidate.id, kind: candidate.kind, code: error.code ?? error.kind ?? 'invalid' });
      continue;
    }
    const key = identityKeyOf(credential);
    const prev = byIdentity.get(key);
    if (!prev || isFresherCredential(credential, prev.credential)) {
      byIdentity.set(key, { candidate, credential });
    }
  }

  let updated = 0;
  for (const { candidate, credential } of byIdentity.values()) {
    checkImport({ signal, valid });
    const existing = accountStore.findByIdentity?.(credential);
    if (!existing) {
      if (!includeNew) {
        skipped++;
        continue;
      }
      const alias = cleanAlias(credential.nickname || candidate.nickname, { fallback: 'CodeBuddy 桌面账号' });
      await accountStore.save({ ...credential, source: candidate.kind }, alias, valid);
      updated++;
      continue;
    }
    if (!existing.credential || isFresherCredential(credential, existing.credential)) {
      await accountStore.save({ ...credential, source: candidate.kind }, existing.row.alias, valid);
      updated++;
    } else {
      skipped++;
    }
  }

  return { updated, skipped, checked, errors };
}
