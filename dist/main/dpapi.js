/**
 * Windows DPAPI CurrentUser 后端（普通 node 可用，不依赖 Electron）。
 *
 * 为什么需要它：原方案要靠宿主补丁把 Core 塞进 Electron 主进程才能拿到
 * `safeStorage`。实测普通 node 进程直接调 crypt32 就能做 DPAPI 加解密，
 * 所以 provider 扩展可以在 Core 子进程里自己完成凭据加密，不必改宿主源码。
 *
 * 边界：DPAPI CurrentUser 绑定当前 Windows 用户与 profile。换用户、重置 profile、
 * 把 vault 拷到另一台机器，都解不开——这是 DPAPI 的设计，不是缺陷。
 * 因此它在「本机本人」场景可用，跨机搬迁必须重新导入登录态。
 *
 * 载入策略：koffi 是可选依赖。宿主没装 koffi 时本后端报告不可用，
 * 由调用方决定是拒绝存凭据还是退回其它后端——绝不静默降级成明文。
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** 与既有实现一致的附加熵，避免同一用户下其它程序的密文被误当成本 vault 的。 */
const ENTROPY_BYTES = Buffer.from('Coopanion WorkBuddy native vault v1', 'utf8');

let bound = null;
let boundError = null;

/** 惰性绑定 crypt32/kernel32；只在第一次用到时才 load，避免拖慢启动。 */
function bindings() {
  if (bound || boundError) return bound;
  try {
    const koffi = require('koffi');
    const crypt = koffi.load('crypt32.dll');
    const kernel = koffi.load('kernel32.dll');
    const DATA_BLOB = koffi.struct('WorkBuddyNativeDataBlob', { cbData: 'uint32_t', pbData: 'void *' });
    const PROTECT = crypt.func(
      'int __stdcall CryptProtectData(const WorkBuddyNativeDataBlob *input, const wchar_t *description, '
      + 'const WorkBuddyNativeDataBlob *entropy, void *reserved, void *prompt, uint32_t flags, '
      + 'WorkBuddyNativeDataBlob *output)');
    const UNPROTECT = crypt.func(
      'int __stdcall CryptUnprotectData(const WorkBuddyNativeDataBlob *input, void **description, '
      + 'const WorkBuddyNativeDataBlob *entropy, void *reserved, void *prompt, uint32_t flags, '
      + 'WorkBuddyNativeDataBlob *output)');
    const LOCAL_FREE = kernel.func('void * __stdcall LocalFree(void *memory)');
    bound = { koffi, DATA_BLOB, PROTECT, UNPROTECT, LOCAL_FREE };
  } catch (error) {
    boundError = error;
    bound = null;
  }
  return bound;
}

function dataBlob(koffi, DATA_BLOB, bytes) {
  const memory = koffi.alloc(DATA_BLOB, 1);
  koffi.encode(memory, DATA_BLOB, {
    cbData: bytes.byteLength,
    pbData: koffi.as(bytes, koffi.pointer('uint8_t')),
  });
  return memory;
}

function transform(fn, input) {
  const api = bindings();
  if (!api) throw new Error('Windows DPAPI is unavailable (koffi not loaded)');
  const { koffi, DATA_BLOB, LOCAL_FREE } = api;
  const source = dataBlob(koffi, DATA_BLOB, Buffer.from(input));
  const entropy = dataBlob(koffi, DATA_BLOB, ENTROPY_BYTES);
  const output = koffi.alloc(DATA_BLOB, 1);
  try {
    // flags = 1 是 CRYPTPROTECT_UI_FORBIDDEN：不弹任何系统对话框
    if (!fn(source, null, entropy, null, null, 1, output)) {
      throw new Error('Windows DPAPI CurrentUser operation failed');
    }
    const result = koffi.decode(output, DATA_BLOB);
    try { return Buffer.from(koffi.decode(result.pbData, 'uint8_t', result.cbData)); }
    finally { if (result.pbData) LOCAL_FREE(result.pbData); }
  } finally {
    koffi.free(source); koffi.free(entropy); koffi.free(output);
  }
}

export function dpapiProtect(value) { return transform(bindings()?.PROTECT, Buffer.from(value, 'utf8')); }
export function dpapiUnprotect(value) { return transform(bindings()?.UNPROTECT, Buffer.from(value)); }

let cached = null;
/** 探测可用性：做一次假值往返，只有真的能加密且密文不含明文才算可用。 */
export function dpapiAvailable() {
  if (cached !== null) return cached;
  try {
    if (process.platform !== 'win32') { cached = false; return cached; }
    if (!bindings()) { cached = false; return cached; }
    const probe = Buffer.from('workbuddy-native dpapi availability probe', 'utf8');
    const cipher = dpapiProtect(probe);
    cached = dpapiUnprotect(cipher).equals(probe) && !cipher.includes(probe);
  } catch { cached = false; }
  return cached;
}

/** 仅测试与诊断用：清掉探测缓存。 */
export function resetDpapiProbe() { cached = null; }
