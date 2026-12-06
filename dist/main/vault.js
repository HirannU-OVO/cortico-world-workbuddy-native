import { randomUUID } from 'node:crypto';
import { readFile, open, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { nativeHost, requireNativeHost } from './native-host.js';
import { dpapiAvailable, dpapiProtect, dpapiUnprotect } from './dpapi.js';
import { WorkBuddyError } from './errors.js';

export const isAccountId = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
export async function readSmall(file, maximum = 1_048_576) {
  if ((await stat(file)).size > maximum) throw new WorkBuddyError('storage');
  return readFile(file);
}
export async function writeAtomic(file, bytes, valid = () => true) {
  // PLAN-v3 §5.1: same-directory private temporary file; no plaintext credential ever enters it.
  if (!valid()) throw new WorkBuddyError('cancelled');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    if (!valid()) throw new WorkBuddyError('cancelled');
    await rename(temporary, file);
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
  }
}
/**
 * 选定加密后端。
 *
 * 优先 DPAPI：它在普通 node 里就能用，所以 provider 以扩展形式跑在 Core 子进程时
 * 也能安全存凭据，不需要宿主把 Core 塞进 Electron 主进程（那要改宿主源码）。
 * 退回 safeStorage：只有在 Electron 主进程里（host patch 形态）才拿得到。
 * 两者都不可用时报错，绝不退化成明文落盘。
 */
export function encryptionBackend() {
  if (dpapiAvailable()) {
    return { name: 'dpapi-currentuser', encrypt: (text) => dpapiProtect(text), decrypt: (bytes) => dpapiUnprotect(bytes) };
  }
  const host = nativeHost();
  const facts = host?.identity?.();
  if (host && facts?.pid === process.pid && host.isEncryptionAvailable?.()) {
    return { name: process.type === 'browser' ? 'electron-safestorage' : host.encryptionBackend?.() ?? 'configured-in-process',
      encrypt: (text) => host.encryptString(text), decrypt: (bytes) => host.decryptString(bytes) };
  }
  return null;
}

export class Vault {
  constructor(stateDir) { this.dir = resolve(stateDir); this.backend = encryptionBackend(); }
  /** 没有可用加密后端时拒绝任何读写；调用方据此把功能标成不可用而不是崩掉。 */
  require() {
    if (!this.backend) throw new WorkBuddyError('storage');
    return this.backend;
  }
  file(id) {
    if (!isAccountId(id)) throw new WorkBuddyError('configuration');
    return join(this.dir, 'credentials', id + '.bin');
  }
  async read(id) {
    const backend = this.require();
    try {
      const encrypted = await readSmall(this.file(id), 262_144);
      const doc = JSON.parse(backend.decrypt(encrypted));
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schemaVersion !== 1 || !doc.credential ||
          typeof doc.credential !== 'object' || Array.isArray(doc.credential) || !Number.isSafeInteger(doc.version) || doc.version < 1) {
        throw new Error('invalid version');
      }
      return doc;
    } catch { throw new WorkBuddyError('storage'); }
  }
  async write(id, credential, version, valid) {
    const backend = this.require();
    const encrypted = backend.encrypt(JSON.stringify({ schemaVersion: 1, version, credential }));
    if (!(encrypted instanceof Uint8Array) || encrypted.byteLength === 0) throw new WorkBuddyError('storage');
    try { await writeAtomic(this.file(id), encrypted, valid); }
    catch (error) {
      if (error instanceof WorkBuddyError && error.kind === 'cancelled') throw error;
      throw new WorkBuddyError('storage');
    }
  }
}
