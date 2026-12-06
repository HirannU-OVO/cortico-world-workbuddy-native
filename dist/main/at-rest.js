import { createDecipheriv, createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

const AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
const SYMMETRIC_SCHEME = 'sym-v1';
const STANDARD_FORMAT_ID = Object.freeze({
  file: 'WBEF1',
  field: 'WBEV1',
  record: 'WBER1',
  stream: 'WBES1',
});
const FRAMING_CODE = Object.freeze({
  file: 1,
  field: 2,
  record: 3,
  stream: 4,
});

export const WORKBUDDY_APP_EXECUTABLE_ENV = 'WORKBUDDY_APP_EXECUTABLE';
export const AT_REST_KEY_FAILURE_TTL_MS = 60_000;
export const APP_EXECUTABLE_MISS_TTL_MS = 60_000;
const KEY_FETCH_TIMEOUT_MS = 15_000;
const REGISTRY_TIMEOUT_MS = 10_000;

export const APP_EXECUTABLE_NAMES = ['WorkBuddy.exe', 'WorkBuddyAI.exe'];
export const VERSIONED_EXECUTABLE_NAMES = ['WorkBuddy-app.exe', ...APP_EXECUTABLE_NAMES];
const WINDOWS_APP_SUBDIRECTORIES = [
  ['Programs', 'WorkBuddy'],
  ['WorkBuddy'],
  ['Programs', 'WorkBuddyAI'],
  ['WorkBuddyAI'],
];
const MACOS_APP_BUNDLE_NAMES = ['WorkBuddy.app', 'WorkBuddy AI.app'];
const APP_BUNDLE_IDENTIFIER_PREFIXES = ['com.tencent.workbuddy', 'com.workbuddy'];

const ENCRYPTED_DOCUMENT_FIELDS = [
  'accessToken',
  'refreshToken',
  'nickname',
  'uin',
  'uid',
  'enterpriseId',
  'domain',
];

function encodeUint32(value) {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value >>> 0);
  return bytes;
}

function encodeLengthPrefixed(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([encodeUint32(bytes.length), bytes]);
}

/** Build the authenticated additional data (AAD) for one sym-v1 field envelope. */
export function fieldAad(keyId, suite, scheme = SYMMETRIC_SCHEME) {
  if (typeof keyId !== 'string' || !/^[0-9a-f]{16}$/u.test(keyId)) {
    throw new Error('workbuddy: envelope keyId is malformed');
  }
  if (!Number.isInteger(suite) || suite < 0) {
    throw new Error('workbuddy: envelope suite is malformed');
  }
  return Buffer.concat([
    AAD_DOMAIN,
    Buffer.from([1]),
    encodeLengthPrefixed(STANDARD_FORMAT_ID.field),
    encodeLengthPrefixed(scheme),
    encodeUint32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([FRAMING_CODE.field]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}

/** Check whether a value matches WorkBuddy's `$wbEncrypted === 1` field envelope wrapper. */
export function isEncryptedFieldWrapper(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === 2 &&
    keys[0] === '$wbEncrypted' &&
    keys[1] === 'envelope' &&
    value.$wbEncrypted === 1 &&
    typeof value.envelope === 'string'
  );
}

/** Check whether a desktop auth document (or parsed object) contains any encrypted credential fields. */
export function hasEncryptedCredentialFields(documentOrText) {
  let doc = documentOrText;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return false;
    }
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return false;
  const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth
    : doc.session && typeof doc.session === 'object' ? doc.session : doc;
  const identity = doc.identity && typeof doc.identity === 'object' ? doc.identity
    : doc.account && typeof doc.account === 'object' ? doc.account : doc;
  return (
    isEncryptedFieldWrapper(auth.accessToken) ||
    isEncryptedFieldWrapper(auth.refreshToken) ||
    isEncryptedFieldWrapper(auth.domain) ||
    isEncryptedFieldWrapper(identity.nickname) ||
    isEncryptedFieldWrapper(identity.uin) ||
    isEncryptedFieldWrapper(identity.uid) ||
    isEncryptedFieldWrapper(identity.enterpriseId)
  );
}

/** Derive the 16-hex-character keyId for a 32-byte at-rest key. */
export function deriveAtRestKeyId(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * Derive the 32-byte AES-256-GCM key from the desktop app's loggerGet() JSON payload.
 * Hashes the `atRestSecretKey` base64 string's UTF-8 bytes directly (NOT decoded bytes).
 */
export function deriveAtRestKey(payloadJson) {
  let payload;
  try {
    payload = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;
  } catch {
    throw new Error('workbuddy: at-rest key payload is not valid JSON');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('workbuddy: at-rest key payload is not an object');
  }
  const secret = payload.atRestSecretKey;
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('workbuddy: at-rest key payload carries no atRestSecretKey');
  }
  return createHash('sha256').update(secret, 'utf8').digest();
}

/** Decrypt one `$wbEncrypted === 1` field envelope using AES-256-GCM and exact AAD verification. */
export function openEncryptedField(field, key) {
  if (!isEncryptedFieldWrapper(field)) {
    throw new Error('workbuddy: value is not an encrypted field wrapper');
  }
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error('workbuddy: invalid at-rest key');
  }
  let envelope;
  try {
    envelope = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8'));
  } catch {
    throw new Error('workbuddy: encrypted field envelope is not valid JSON');
  }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    throw new Error('workbuddy: encrypted field envelope is not an object');
  }
  const { suite, keyId, nonce, authTag, ciphertext } = envelope;
  if (typeof suite !== 'number' || typeof keyId !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing suite or keyId');
  }
  if (typeof nonce !== 'string' || typeof authTag !== 'string' || typeof ciphertext !== 'string') {
    throw new Error('workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext');
  }
  const expectedKeyId = deriveAtRestKeyId(key);
  if (keyId !== expectedKeyId) {
    throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not ${expectedKeyId}`);
  }
  const nonceBytes = Buffer.from(nonce, 'base64');
  const tagBytes = Buffer.from(authTag, 'base64');
  if (nonceBytes.length !== 12 || tagBytes.length !== 16) {
    throw new Error('workbuddy: encrypted field envelope has invalid nonce or authTag length');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, nonceBytes, { authTagLength: 16 });
  decipher.setAAD(fieldAad(keyId, suite));
  decipher.setAuthTag(tagBytes);
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

/** Resolve WorkBuddy 5.12.x versioned stub layout on Windows to the real Electron executable. */
export function resolveVersionedWindowsExecutable(executable, probe) {
  if (typeof executable !== 'string' || executable === '') return undefined;
  const install = win32.dirname(executable);
  if (probe.exists(win32.join(install, 'resources', 'app.asar'))) return executable;
  const versionsDir = win32.join(install, 'versions');
  const record = probe.readFile?.(win32.join(install, 'activation.record'));
  if (record !== undefined) {
    const version = record.split(/\r?\n/u)[3]?.trim();
    if (version !== undefined && /^\d[\w.\-+]*$/u.test(version)) {
      for (const name of VERSIONED_EXECUTABLE_NAMES) {
        const candidate = win32.join(versionsDir, version, name);
        if (probe.exists(candidate)) return candidate;
      }
    }
  }
  for (const entry of probe.readDir?.(versionsDir) ?? []) {
    const layout = probe.readFile?.(win32.join(versionsDir, entry, '.versioned-layout-complete.json'));
    if (layout === undefined) continue;
    try {
      const parsed = JSON.parse(layout);
      if (typeof parsed.version !== 'string' || typeof parsed.executable !== 'string') continue;
      const name = win32.basename(parsed.executable);
      if (!VERSIONED_EXECUTABLE_NAMES.some((allowed) => allowed.toLowerCase() === name.toLowerCase())) continue;
      const candidate = win32.join(versionsDir, parsed.version, name);
      if (probe.exists(candidate)) return candidate;
    } catch {
      // Ignore malformed layout marker and continue scanning.
    }
  }
  return undefined;
}

function correctVersionedExecutable(platform, executable, probe) {
  if (platform !== 'win32') return executable;
  return resolveVersionedWindowsExecutable(executable, probe) ?? executable;
}

function stripRegistryQuotes(value) {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (!trimmed.startsWith('"')) return trimmed;
  const closing = trimmed.indexOf('"', 1);
  if (closing === -1) return undefined;
  return trimmed.slice(1, closing).trim();
}

function normalizeRegistryExecutable(value) {
  const unquoted = stripRegistryQuotes(value);
  if (unquoted === undefined || unquoted === '') return undefined;
  const withoutIndex = unquoted.replace(/,\s*-?\d+\s*$/u, '');
  if (withoutIndex === '') return undefined;
  const base = win32.basename(withoutIndex).toLowerCase();
  if (!VERSIONED_EXECUTABLE_NAMES.some((name) => name.toLowerCase() === base)) return undefined;
  return withoutIndex;
}

function registryExecutableFromQuery(output) {
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /^\s*DisplayIcon\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
    if (match === null) continue;
    const executable = normalizeRegistryExecutable(match[1]);
    if (executable !== undefined) return executable;
  }
  return undefined;
}

function registryInstallLocationFromQuery(output) {
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /^\s*InstallLocation\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
    if (match === null) continue;
    const directory = stripRegistryQuotes(match[1]);
    if (directory === undefined || directory === '') continue;
    return win32.join(directory, APP_EXECUTABLE_NAMES[0]);
  }
  return undefined;
}

function queryRegistry(args) {
  try {
    return execFileSync('reg', [...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: REGISTRY_TIMEOUT_MS,
    });
  } catch {
    return undefined;
  }
}

/** Query Windows Uninstall registry views (HKCU, HKLM, WOW6432Node) for WorkBuddy Desktop. */
export function windowsRegistryAppExecutable(query = queryRegistry) {
  const roots = [
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  for (const root of roots) {
    const listing = query(['query', root, '/s', '/f', 'WorkBuddy', '/t', 'REG_SZ']);
    if (listing === undefined) continue;
    const fromIcon = registryExecutableFromQuery(listing);
    if (fromIcon !== undefined) return fromIcon;
    const fromLocation = registryInstallLocationFromQuery(listing);
    if (fromLocation !== undefined) return fromLocation;
  }
  return undefined;
}

function macosBundleExecutable(bundle) {
  let plist;
  try {
    plist = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8');
  } catch {
    return undefined;
  }
  const name = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim();
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return undefined;
  return join(bundle, 'Contents', 'MacOS', name);
}

function isWorkbuddyBundle(bundle) {
  let plist;
  try {
    plist = readFileSync(join(bundle, 'Contents', 'Info.plist'), 'utf8');
  } catch {
    return false;
  }
  const identifier = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim().toLowerCase();
  if (!identifier) return false;
  return APP_BUNDLE_IDENTIFIER_PREFIXES.some((prefix) => identifier === prefix || identifier.startsWith(`${prefix}.`));
}

function macosNestedAppBundles(parent) {
  let entries;
  try {
    entries = readdirSync(parent);
  } catch {
    return [];
  }
  const bundles = [];
  for (const entry of entries) {
    const nested = join(parent, entry);
    for (const name of MACOS_APP_BUNDLE_NAMES) {
      const bundle = join(nested, name);
      try {
        if (!statSync(bundle).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isWorkbuddyBundle(bundle)) bundles.push(bundle);
    }
  }
  return bundles;
}

/** Ordered candidate paths for the WorkBuddy Desktop executable. */
export function workbuddyAppExecutableCandidates(
  platform = process.platform,
  home = homedir(),
  env = process.env,
  readBundleExecutable = macosBundleExecutable,
) {
  const candidates = [env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim()];
  if (platform === 'win32') {
    const bases = [env.LOCALAPPDATA?.trim(), env.ProgramFiles?.trim(), env['ProgramFiles(x86)']?.trim()];
    for (const base of bases) {
      if (!base) continue;
      for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES) {
        for (const name of APP_EXECUTABLE_NAMES) {
          candidates.push(win32.join(base, ...subdirectory, name));
        }
      }
    }
  } else if (platform === 'darwin') {
    for (const name of MACOS_APP_BUNDLE_NAMES) {
      candidates.push(readBundleExecutable(posix.join('/Applications', name)));
      candidates.push(readBundleExecutable(posix.join(home, 'Applications', name)));
    }
  }
  return candidates.filter((candidate) => typeof candidate === 'string' && candidate !== '');
}

const defaultFsProbe = {
  exists(path) {
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  },
  readFile(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  readDir(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

/** Locate the WorkBuddy Desktop executable across env, default paths, and Windows registry. */
export function findWorkbuddyAppExecutable({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  readRegistryAppPath = windowsRegistryAppExecutable,
  readBundleExecutable = macosBundleExecutable,
  probe = defaultFsProbe,
} = {}) {
  const fromEnv = env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim();
  for (const candidate of workbuddyAppExecutableCandidates(platform, home, env, readBundleExecutable)) {
    if (!probe.exists(candidate)) continue;
    if (fromEnv && candidate === fromEnv) return correctVersionedExecutable(platform, candidate, probe);
    return correctVersionedExecutable(platform, candidate, probe);
  }
  if (platform === 'win32') {
    const fromRegistry = readRegistryAppPath();
    if (fromRegistry !== undefined && probe.exists(fromRegistry)) {
      return correctVersionedExecutable(platform, fromRegistry, probe);
    }
  }
  if (platform === 'darwin') {
    for (const parent of ['/Applications', posix.join(home, 'Applications')]) {
      for (const bundle of macosNestedAppBundles(parent)) {
        const executable = readBundleExecutable(bundle);
        if (executable !== undefined && probe.exists(executable)) return executable;
      }
    }
  }
  return undefined;
}

const LOGGER_GET_SCRIPT =
  "const b=process._linkedBinding('electron_browser_workbuddy_storage');process.stdout.write(String(b.loggerGet()));";

/** Spawn WorkBuddy Desktop as Node (`ELECTRON_RUN_AS_NODE=1`) to read `atRestSecretKey`. */
export function fetchAtRestKeyPayload(executable, { execFileImpl = execFile, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      executable,
      ['-e', LOGGER_GET_SCRIPT],
      {
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: KEY_FETCH_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1_048_576,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = (stderr ?? '').trim() || error.message;
          reject(new Error(`workbuddy: the desktop app did not provide its at-rest key (${detail})`));
          return;
        }
        const payload = String(stdout ?? '').trim();
        if (payload === '') {
          reject(new Error('workbuddy: the desktop app returned an empty at-rest key payload'));
          return;
        }
        resolve(payload);
      },
    );
  });
}

let cachedKey;
let inflightKey;
let failedKeyAtMs = 0;
let cachedAppExecutable;

function discoverAppExecutable(options) {
  if (options?.findExecutable) return options.findExecutable();
  const now = options?.now?.() ?? Date.now();
  if (cachedAppExecutable !== undefined) {
    if (cachedAppExecutable.executable !== '' && defaultFsProbe.exists(cachedAppExecutable.executable)) {
      return cachedAppExecutable.executable;
    }
    if (cachedAppExecutable.executable === '' && now - cachedAppExecutable.foundAtMs < APP_EXECUTABLE_MISS_TTL_MS) {
      return undefined;
    }
    cachedAppExecutable = undefined;
  }
  const executable = findWorkbuddyAppExecutable(options);
  if (executable === undefined) {
    cachedAppExecutable = { executable: '', foundAtMs: now };
    return undefined;
  }
  cachedAppExecutable = { executable, foundAtMs: Number.POSITIVE_INFINITY };
  return executable;
}

/**
 * Resolve the 32-byte at-rest key, caching successes for process lifetime and failures for 60s.
 * Supports injectable `keyFetcher` (returning 32-byte Buffer, JSON payload string, or undefined) for tests.
 */
export function readAtRestKey(options = {}) {
  const nowFn = options.now ?? Date.now;
  if (typeof options.keyFetcher === 'function') {
    return Promise.resolve(options.keyFetcher()).then((result) => {
      if (result === undefined || result === null) return undefined;
      if (Buffer.isBuffer(result) && result.length === 32) return result;
      return deriveAtRestKey(result);
    });
  }
  if (cachedKey !== undefined) return Promise.resolve(cachedKey);
  if (inflightKey !== undefined) return inflightKey;
  if (failedKeyAtMs !== 0 && nowFn() - failedKeyAtMs < AT_REST_KEY_FAILURE_TTL_MS) {
    return Promise.resolve(undefined);
  }
  inflightKey = (async () => {
    const executable = discoverAppExecutable(options);
    if (executable === undefined) return undefined;
    const payload = await fetchAtRestKeyPayload(executable, options);
    return deriveAtRestKey(payload);
  })()
    .then(
      (key) => {
        cachedKey = key;
        failedKeyAtMs = key === undefined ? nowFn() : 0;
        return key;
      },
      (error) => {
        failedKeyAtMs = nowFn();
        throw error;
      },
    )
    .finally(() => {
      inflightKey = undefined;
    });
  return inflightKey;
}

/** Clear cached at-rest key and discovery state (for tests and diagnostics). */
export function clearAtRestKeyCache() {
  cachedKey = undefined;
  inflightKey = undefined;
  failedKeyAtMs = 0;
  cachedAppExecutable = undefined;
}

function makeEncryptedError(message = '找到的桌面登录文件使用应用专属加密；当前无法安全导入。') {
  const error = new Error(message);
  error.code = 'WORKBUDDY_DESKTOP_ENCRYPTED';
  return error;
}

/**
 * Decrypt all `$wbEncrypted === 1` credential and identity fields in a WorkBuddy Desktop auth document.
 * Throws an error with `code = 'WORKBUDDY_DESKTOP_ENCRYPTED'` (without leaking ciphertext/secrets) if
 * decryption fails or the at-rest key is unavailable.
 */
export async function decryptDesktopDocument(value, options = {}) {
  let doc = value;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return null;
    }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  if (!hasEncryptedCredentialFields(doc)) return structuredClone(doc);

  let key = options.key;
  if (!key) {
    try {
      key = await readAtRestKey(options);
    } catch {
      throw makeEncryptedError();
    }
  }
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw makeEncryptedError();
  }

  const clone = structuredClone(doc);
  const authContainers = [clone.auth, clone.session, clone].filter(
    (item, idx, arr) => item && typeof item === 'object' && !Array.isArray(item) && arr.indexOf(item) === idx,
  );
  const identityContainers = [clone.identity, clone.account, clone].filter(
    (item, idx, arr) => item && typeof item === 'object' && !Array.isArray(item) && arr.indexOf(item) === idx,
  );

  for (const field of ['accessToken', 'refreshToken', 'domain']) {
    for (const container of authContainers) {
      if (isEncryptedFieldWrapper(container[field])) {
        try {
          container[field] = openEncryptedField(container[field], key);
        } catch {
          throw makeEncryptedError();
        }
      }
    }
  }
  for (const field of ENCRYPTED_DOCUMENT_FIELDS.filter((f) => !['accessToken', 'refreshToken', 'domain'].includes(f))) {
    for (const container of identityContainers) {
      if (isEncryptedFieldWrapper(container[field])) {
        try {
          container[field] = openEncryptedField(container[field], key);
        } catch {
          throw makeEncryptedError();
        }
      }
    }
  }
  return clone;
}
