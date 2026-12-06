import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstat, rename, unlink, readdir } from 'node:fs/promises';
import { Vault, isAccountId, readSmall, writeAtomic } from './vault.js';
import { globalBase, knownRegionOf } from './urls.js';
import { WorkBuddyError } from './errors.js';
import { unknownCredits } from './credits.js';

export const PRE_REFRESH_WINDOW_MS = 300_000;
export const MIN_FALLBACK_VALIDITY_MS = 30_000;
const CREDENTIAL_SOURCES = new Set(['oauth', 'dsh-vault', 'desktop-info', 'transfer']);

export function needsPreRefresh(credential, now = Date.now()) {
  return Number.isFinite(credential?.expiresAtMs) && credential.expiresAtMs > 0 && credential.expiresAtMs <= now + PRE_REFRESH_WINDOW_MS;
}

export function canFallbackOnRefreshError(credential, error, now = Date.now()) {
  const transient = !(error instanceof WorkBuddyError) ||
    ['network', 'server', 'timeout', 'soft-rate', 'account-rate', 'model-busy'].includes(error.kind);
  return transient && Number.isFinite(credential?.expiresAtMs) && credential.expiresAtMs > now + MIN_FALLBACK_VALIDITY_MS;
}

export function cleanAlias(value, { fallback = 'WorkBuddy 账号', required = false } = {}) {
  if (value == null) value = '';
  if (typeof value !== 'string' || /[\x00-\x1f]/.test(value) || value.trim().length > 80 || (required && !value.trim()))
    throw new WorkBuddyError('invalid-alias');
  return value.trim() || fallback;
}

function cleanCredential(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WorkBuddyError('configuration');
  const region = knownRegionOf(value.domain);
  const string = (key, required = false) => {
    const val = value[key];
    if ((required && (typeof val !== 'string' || val.trim() === '')) ||
        (val !== undefined && (typeof val !== 'string' || /[\r\n\0]/u.test(val) || val.length > 131_072))) {
      throw new WorkBuddyError('configuration');
    }
    return val;
  };
  if (!region) throw new WorkBuddyError('configuration');
  const credential = {
    accessToken: string('accessToken', true),
    refreshToken: value.refreshToken === undefined ? '' : string('refreshToken'),
    uid: string('uid', true),
    domain: value.domain.trim().toLowerCase(),
    expiresAtMs: Number.isFinite(value.expiresAtMs) && value.expiresAtMs >= 0 ? value.expiresAtMs : 0,
    deviceSalt: typeof value.deviceSalt === 'string' && /^[0-9a-f]{64}$/.test(value.deviceSalt)
      ? value.deviceSalt : randomBytes(32).toString('hex'),
  };
  if (typeof value.enterpriseId === 'string' && value.enterpriseId.trim()) credential.enterpriseId = string('enterpriseId').trim();
  if (typeof value.nickname === 'string' && value.nickname.trim()) credential.nickname = string('nickname').trim();
  if (typeof value.displayName === 'string' && value.displayName.trim()) credential.displayName = string('displayName').trim();
  if (typeof value.uin === 'string' && value.uin.trim()) credential.uin = string('uin').trim();
  if (typeof value.source === 'string' && CREDENTIAL_SOURCES.has(value.source)) credential.source = value.source;
  if (Number.isFinite(value.refreshExpiresAtMs) && value.refreshExpiresAtMs >= 0) credential.refreshExpiresAtMs = value.refreshExpiresAtMs;
  if (Number.isFinite(value.lastRefreshAtMs) && value.lastRefreshAtMs >= 0) credential.lastRefreshAtMs = value.lastRefreshAtMs;
  return credential;
}

function sameAccountIdentity(a, aRegion, b, bRegion) {
  if (!a || !b || aRegion !== bRegion) return false;
  if (aRegion === 'global' && globalBase(a.domain) !== globalBase(b.domain)) return false;
  if ((a.enterpriseId ?? '') !== (b.enterpriseId ?? '')) return false;
  if (a.uid && b.uid && a.uid === b.uid) return true;
  if (a.uin && b.uin && a.uin === b.uin) return true;
  return false;
}

export class AccountStore {
  constructor(stateDir) {
    this.dir = stateDir;
    this.vault = new Vault(stateDir);
    this.rows = [];
    this.secrets = new Map();
    this.refreshing = new Map();
    this.retiring = new Set();
    this.writing = Promise.resolve();
    this.opened = false;
    this.error = null;
  }
  async open() {
    if (this.opened) return;
    this.opened = true;
    let doc;
    try { doc = JSON.parse((await readSmall(join(this.dir, 'accounts.json'))).toString('utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') this.error = 'account-metadata-unreadable';
      return;
    }
    // Unknown/corrupt state is retained, never silently repaired.
    if (!doc || typeof doc !== 'object' || doc.schemaVersion !== 1 || !Array.isArray(doc.accounts) || doc.accounts.length > 64 ||
        doc.accounts.some((row) => !row || typeof row !== 'object' || !isAccountId(row.id) || typeof row.alias !== 'string' ||
          row.alias.length > 80 || /[\x00-\x1f]/.test(row.alias) || !['cn', 'global'].includes(row.region)) ||
        new Set(doc.accounts.map((row) => row.id)).size !== doc.accounts.length) {
      this.error = 'account-metadata-invalid';
      return;
    }
    this.rows = doc.accounts.map(({ id, alias, region }) => ({ id, alias, region }));
    for (const row of this.rows) {
      try {
        const doc = await this.vault.read(row.id);
        if (!/^[0-9a-f]{64}$/.test(doc.credential.deviceSalt ?? '')) throw new Error('device identity');
        const credential = cleanCredential(doc.credential);
        if (knownRegionOf(credential.domain) !== row.region) throw new Error('region');
        this.secrets.set(row.id, { credential, version: doc.version, state: 'ready' });
      } catch { this.secrets.set(row.id, { version: 0, state: 'unreadable' }); }
    }
  }
  snapshot() {
    return this.rows.map((row) => {
      const entry = this.secrets.get(row.id);
      const cred = entry?.credential;
      return {
        ...row,
        state: entry?.state ?? 'unreadable',
        expiresAtMs: cred?.expiresAtMs ?? null,
        refreshExpiresAtMs: cred?.refreshExpiresAtMs ?? null,
        source: cred?.source ?? null,
        nickname: cred?.nickname ?? null,
        enterpriseId: cred?.enterpriseId ?? null,
        freeQuotaRemaining: null,
        credits: this.creditReader?.(row.id) ?? unknownCredits(),
      };
    });
  }
  findByIdentity(identity) {
    if (!identity || typeof identity !== 'object') return undefined;
    const region = knownRegionOf(identity.domain);
    if (!region) return undefined;
    const candidate = {
      uid: typeof identity.uid === 'string' ? identity.uid.trim() : '',
      uin: typeof identity.uin === 'string' ? identity.uin.trim() : '',
      domain: identity.domain.trim().toLowerCase(),
      enterpriseId: typeof identity.enterpriseId === 'string' ? identity.enterpriseId.trim() : '',
    };
    const row = this.rows.find((item) =>
      sameAccountIdentity(this.secrets.get(item.id)?.credential, item.region, candidate, region),
    );
    if (!row) return undefined;
    const saved = this.secrets.get(row.id);
    return { row, credential: saved?.credential ? structuredClone(saved.credential) : null, version: saved?.version ?? 0 };
  }
  credential(id) {
    if (this.error) throw new WorkBuddyError('storage');
    if (this.retiring.has(id)) throw new WorkBuddyError('cancelled');
    const saved = this.secrets.get(id);
    if (!saved?.credential || saved.state !== 'ready') throw new WorkBuddyError('auth-invalid');
    return { credential: structuredClone(saved.credential), version: saved.version };
  }
  commit(operation) {
    const task = this.writing.catch(() => {}).then(operation);
    this.writing = task;
    return task;
  }
  persistMetadata(rows, valid) {
    return writeAtomic(join(this.dir, 'accounts.json'), JSON.stringify({ schemaVersion: 1, accounts: rows }, null, 2) + '\n', valid);
  }
  async save(value, alias, valid = () => true) {
    alias = cleanAlias(alias);
    return this.commit(async () => {
      if (!valid()) throw new WorkBuddyError('cancelled');
      if (this.error) throw new WorkBuddyError('storage');
      const credential = cleanCredential(value);
      const region = knownRegionOf(credential.domain);
      const same = this.rows.find((row) =>
        sameAccountIdentity(this.secrets.get(row.id)?.credential, row.region, credential, region),
      );
      if (same && this.retiring.has(same.id)) throw new WorkBuddyError('cancelled');
      if (!same && this.rows.length >= 64) throw new WorkBuddyError('configuration');
      if (same) {
        const prev = this.secrets.get(same.id).credential;
        // R/src/device-id.ts:10-18; PLAN-v3 §3.3: re-login must not silently change the device salt.
        if (value.deviceSalt === undefined) credential.deviceSalt = prev.deviceSalt;
        if (credential.nickname === undefined && prev.nickname !== undefined) credential.nickname = prev.nickname;
        if (credential.displayName === undefined && prev.displayName !== undefined) credential.displayName = prev.displayName;
        if (credential.uin === undefined && prev.uin !== undefined) credential.uin = prev.uin;
        if (credential.source === undefined && prev.source !== undefined) credential.source = prev.source;
      }
      const id = same?.id ?? randomUUID();
      const version = (this.secrets.get(id)?.version ?? 0) + 1;
      const row = { id, alias,
        region: knownRegionOf(credential.domain) };
      const rows = same ? this.rows.map((old) => old.id === id ? row : old) : [...this.rows, row];
      const metadata = join(this.dir, 'accounts.json'), file = this.vault.file(id);
      const previous = async (path) => { try { return await readSmall(path); } catch (error) { if (error.code === 'ENOENT') return null; throw new WorkBuddyError('storage'); } };
      const oldCipher = await previous(file), oldMetadata = await previous(metadata);
      const restore = async (path, bytes) => {
        const current = await previous(path);
        if (bytes === null) { if (current !== null) await unlink(path); }
        else if (current === null || !current.equals(bytes)) await writeAtomic(path, bytes);
      };
      try {
        await this.vault.write(id, credential, version, valid);
        if (!valid()) throw new WorkBuddyError('cancelled');
        await this.persistMetadata(rows, valid);
        if (!valid()) throw new WorkBuddyError('cancelled');
      } catch (error) {
        try { await restore(file, oldCipher); await restore(metadata, oldMetadata); }
        catch { this.error = 'account-save-incomplete'; if (this.secrets.has(id)) this.secrets.get(id).state = 'storage-error'; }
        if (error instanceof WorkBuddyError && error.kind === 'cancelled') throw error;
        throw new WorkBuddyError('storage');
      }
      this.rows = rows;
      this.secrets.set(id, { credential, version, state: 'ready' });
      return row;
    });
  }
  refresh(id, lease, fetchRefresh, valid, { now = Date.now, force = false } = {}) {
    // PLAN-v3 §5.1/5.4; R/src/shim.ts:1854: a single refresh for concurrent leases.
    const pending = this.refreshing.get(id);
    if (pending) {
      if (pending.version === lease.version) return pending.task;
      return pending.task.catch(() => {}).then(() => {
        const current = this.credential(id);
        return current.version === lease.version ? this.refresh(id, lease, fetchRefresh, valid, { now, force }) : current;
      });
    }
    const task = (async () => {
      const current = this.credential(id);
      if (current.version !== lease.version) return current;
      let next, failure;
      try { next = await fetchRefresh(current.credential); } catch (error) { failure = error; }
      // Network waits never hold the write queue. Every credential commit joins it and
      // rechecks the lease after the response, immediately before any vault write.
      return this.commit(async () => {
        if (!valid()) throw new WorkBuddyError('cancelled');
        const latest = this.secrets.get(id);
        if (latest?.version !== current.version) return this.credential(id);
        if (failure) {
          if (!force && canFallbackOnRefreshError(current.credential, failure, now())) {
            return this.credential(id);
          }
          if (failure.kind === 'auth-invalid') this.markInvalid(id, current.version);
          throw failure;
        }
        let credential;
        try {
          credential = cleanCredential({
            ...current.credential,
            ...next,
            lastRefreshAtMs: next?.lastRefreshAtMs ?? now(),
          });
          if (credential.uid !== current.credential.uid || credential.domain !== current.credential.domain ||
              (credential.enterpriseId ?? '') !== (current.credential.enterpriseId ?? '') ||
              credential.deviceSalt !== current.credential.deviceSalt) throw new Error('identity');
        } catch {
          this.markInvalid(id, current.version);
          throw new WorkBuddyError('auth-invalid');
        }
        const stillCurrent = () => valid() && !this.retiring.has(id) && this.secrets.get(id)?.version === current.version;
        try { await this.vault.write(id, credential, current.version + 1, stillCurrent); }
        catch (error) {
          if (stillCurrent()) this.secrets.get(id).state = 'storage-error';
          throw error;
        }
        if (!stillCurrent()) throw new WorkBuddyError('cancelled');
        this.secrets.set(id, { credential, version: current.version + 1, state: 'ready' });
        return this.credential(id);
      });
    })();
    this.refreshing.set(id, { version: lease.version, task });
    void task.finally(() => { if (this.refreshing.get(id)?.task === task) this.refreshing.delete(id); }).catch(() => {});
    return task;
  }
  markInvalid(id, version) {
    const row = this.secrets.get(id);
    if (!row || row.version !== version) return false;
    row.state = 'auth-invalid';
    return true;
  }
  rename(id, alias, valid = () => true) {
    alias = cleanAlias(alias, { required: true });
    return this.commit(async () => {
      if (!valid() || this.retiring.has(id)) throw new WorkBuddyError('cancelled');
      if (this.error || !this.rows.some((row) => row.id === id)) throw new WorkBuddyError('configuration');
      const rows = this.rows.map((row) => row.id === id ? { ...row, alias } : row);
      await writeAtomic(join(this.dir, 'accounts.json'), JSON.stringify({ schemaVersion: 1, accounts: rows }, null, 2) + '\n', valid);
      if (!valid()) throw new WorkBuddyError('cancelled');
      this.rows = rows;
      return { renamed: true, accountId: id, alias };
    });
  }
  async remove(id, valid = () => true) {
    return this.commit(async () => {
      if (!isAccountId(id) || !this.rows.some((row) => row.id === id)) throw new WorkBuddyError('configuration');
      if (!valid()) throw new WorkBuddyError('cancelled');
      const file = this.vault.file(id), tomb = file + '.deleting';
      let moved = false;
      try {
        let directory;
        try { directory = await lstat(join(this.dir, 'credentials')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new WorkBuddyError('storage');
        try {
          const previous = await lstat(tomb);
          if (!previous.isFile() || previous.isSymbolicLink()) throw new WorkBuddyError('storage');
          await unlink(tomb);
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        let info;
        try { info = await lstat(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (info) {
          if (!info.isFile() || info.isSymbolicLink()) throw new WorkBuddyError('storage');
          await rename(file, tomb); moved = true;
        }
        const rows = this.rows.filter((row) => row.id !== id);
        try {
          await writeAtomic(join(this.dir, 'accounts.json'), JSON.stringify({ schemaVersion: 1, accounts: rows }, null, 2) + '\n', valid);
        } catch (error) { if (moved) await rename(tomb, file); throw error; }
        this.rows = rows; this.secrets.delete(id);
        try { await unlink(tomb); } catch (error) { if (error.code !== 'ENOENT') { this.error = 'account-delete-incomplete'; throw error; } }
        return { removed: true, accountId: id, remoteRevoked: false };
      } catch (error) {
        if (error instanceof WorkBuddyError) throw error;
        throw new WorkBuddyError('storage');
      }
    });
  }
  async resetInvalid(valid = () => true) {
    return this.commit(async () => {
      if (!this.error) throw new WorkBuddyError('configuration');
      const directory = join(this.dir, 'credentials');
      try {
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new WorkBuddyError('storage');
        for (const name of await readdir(directory)) {
          const id = name.replace(/\.bin(?:\.deleting)?$/, '');
          if (!isAccountId(id) || name === id) continue;
          if (!valid()) throw new WorkBuddyError('cancelled');
          const file = join(directory, name), stat = await lstat(file);
          if (!stat.isFile() || stat.isSymbolicLink()) throw new WorkBuddyError('storage');
          await unlink(file);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw new WorkBuddyError('storage'); }
      await writeAtomic(join(this.dir, 'accounts.json'), JSON.stringify({ schemaVersion: 1, accounts: [] }) + '\n', valid);
      this.rows = []; this.secrets.clear(); this.error = null;
      return { reset: true, remoteRevoked: false };
    });
  }
}
