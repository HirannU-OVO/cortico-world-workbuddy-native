import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { configureNativeHost } from '../src/native-host.js';
import { WorkBuddyRuntime, runtimeFor } from '../src/runtime.js';
import { WORKBUDDY_PROVIDER } from '../src/provider.js';

export const schema = { type: 'object', properties: { args: { type: 'object' }, text: { type: 'string' } }, required: ['args'] };
export const request = { model: 'fixture-model', input: [{ type: 'message', role: 'user', content: 'Fixture question' }],
  tools: [{ type: 'function', name: 'mock', description: 'Offline harmless tool', parameters: schema }] };
export const logger = { info() {}, warn() {}, error() {}, debug() {} };
let fake = null;
export function fakeNative(fetchImpl) {
  if (!fake) {
    const key = randomBytes(32);
    fake = {
      identity: () => ({ pid: process.pid, type: 'browser' }),
        encryptionBackend: () => 'fixture-aes-256-gcm',
      isEncryptionAvailable: () => true,
      openExternal: async () => {},
      encryptString(text) {
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
        const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
      },
      decryptString(bytes) {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
      },
    };
    configureNativeHost(fake);
  }
  fake.fetchImpl = fetchImpl ?? (async () => { throw new Error('Offline test: unexpected fetch'); });
  return fake;
}
export async function fixture(name) { return readFile(new URL('./fixtures/' + name, import.meta.url), 'utf8'); }
export function sse(text, step = 512) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.slice(offset, offset += step));
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}
export function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });
}
export const credential = (suffix = 'a') => ({ accessToken: 'fixture-access-' + suffix, refreshToken: 'fixture-refresh-' + suffix,
  uid: 'fixture-user-' + suffix, domain: 'codebuddy.cn', expiresAtMs: 0 });
export async function tempDir(prefix = 'case-') {
  await mkdir(resolve('.work/tests'), { recursive: true });
  return mkdtemp(join(resolve('.work/tests'), prefix));
}
export async function setup(t, fetchImpl, overrides = {}) {
  fakeNative(fetchImpl);
  const dir = await tempDir();
  const runtime = runtimeFor(dir);
  await runtime.start();
  const account = await runtime.accounts.save(credential(), 'Fixture account');
  let entry = {
    kind: 'workbuddy-native', baseUrl: 'https://copilot.tencent.com/v2', multimodal: false,
    spec: { model: 'fixture-model', thinking: false },
    options: { region: 'cn', pool: { mode: 'manual', memberAccountIds: [account.id], manualAccountId: account.id } },
    ...overrides,
  };
  runtime.catalogs.set(account.id, { accountId: account.id, models: [{ id: 'fixture-model' }, { id: 'fixture-model-b' }],
    asOf: new Date().toISOString(), partial: false });
  const host = { stateDir: dir, currentEntry: () => entry, keepThinking: () => true,
    secret: () => { throw new Error('Native code must not read .env secrets'); }, readBlob: () => null, log: logger };
  // Use the actual module.create seam: runtimeFor must return the already-open endpoint instance.
  const instance = WORKBUDDY_PROVIDER.create('workbuddy-native', entry, host);
  if (instance.control !== runtime) throw new Error('World/Provider runtime split');
  runtime.bindEntry(host.currentEntry);
  t.after(async () => { await runtime.stop(); await rm(dir, { recursive: true, force: true }); });
  return { runtime, client: instance.client, dir, account, host, entry: () => entry, setEntry: (value) => { entry = value; } };
}
