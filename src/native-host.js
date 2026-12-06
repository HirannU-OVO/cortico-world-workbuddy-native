// PLAN-v3 §1.3/5.1: Electron supplies safeStorage after ready; module import does no I/O.
// DPAPI also satisfies the storage requirement without Electron — see src/dpapi.js.
import { dpapiAvailable, dpapiProtect, dpapiUnprotect } from './dpapi.js';

let configured = null;

/**
 * 没有 Electron host 但 DPAPI 可用时的占位 host。
 *
 * 加解密走 DPAPI；`openExternal` 在 Core 子进程里没有浏览器可开，
 * 直接报错——面板网页登录通过 Coopanion 设置窗口自带的外部链接跳转与离线二维码完成。
 */
const DPAPI_STAND_IN = Object.freeze({
  canOpenExternal: false,
  identity: () => ({ pid: process.pid, type: 'dpapi' }),
  isEncryptionAvailable: () => dpapiAvailable(),
  encryptionBackend: () => 'dpapi-currentuser',
  encryptString: (text) => dpapiProtect(text),
  decryptString: (bytes) => dpapiUnprotect(bytes),
  openExternal: async () => { throw new Error('OAuth sign-in needs a browser; use panel-browser-qr or desktop import instead'); },
});
export function configureNativeHost(host) {
  for (const key of ['encryptString', 'decryptString', 'isEncryptionAvailable', 'openExternal', 'identity']) {
    if (typeof host?.[key] !== 'function') throw new TypeError('Missing native host capability: ' + key);
  }
  if (configured && configured !== host) throw new Error('Native WorkBuddy host is already configured');
  configured = host;
}
export function nativeHost() { return configured; }
export function nativeFacts() {
  const identity = configured?.identity();
  const sameProcess = identity?.pid === process.pid;
  const main = process.type === 'browser';
  // 加密可用性要看「有没有任何一条路」：Electron safeStorage 或 DPAPI。
  // 只看 host.isEncryptionAvailable() 会让 doctor 报 error，而 requireNativeHost()
  // 又因 DPAPI 放行——同一份状态下两个答案，那是 bug 不是严格。
  const hostEncryption = Boolean(sameProcess && configured?.isEncryptionAvailable());
  const dpapi = dpapiAvailable();
  const canOpenExternal = sameProcess && configured?.canOpenExternal !== false && typeof configured?.openExternal === 'function';
  const encryption = hostEncryption || dpapi;
  return {
    configured: Boolean(configured),
    main,
    mode: main ? 'electron-main' : dpapi ? 'core-dpapi' : hostEncryption ? 'configured-in-process' : 'read-only',
    originalMainTargetMet: main,
    encryption,
    encryptionBackend: dpapi ? 'dpapi-currentuser' : hostEncryption ? configured?.encryptionBackend?.() ?? 'configured-in-process' : 'unavailable',
    canOpenExternal,
    canLogin: encryption,
    loginMode: main ? 'electron-main' : 'panel-browser-qr',
    process: { pid: process.pid, type: process.type ?? 'node' },
  };
}
/**
 * 凭据存储是否可用。
 *
 * 原实现要求「必须是 Electron 主进程且 safeStorage 可用」，因为那时只有 safeStorage
 * 能加密。DPAPI 在普通 node 里可用之后，这个条件过严了：provider 以扩展形式跑在
 * Core 子进程时也能安全存凭据。所以判据改成「有没有一条可用的系统加密路径」。
 */
export function requireNativeHost() {
  const facts = nativeFacts();
  if (facts.encryption) return configured ?? DPAPI_STAND_IN;
  throw new Error('System encryption unavailable; credential storage is disabled');
}
/**
 * 要求「World 与 Provider 处于同一进程、共用一份 runtime」。
 *
 * 原实现把它写成「必须是 Electron 主进程」，那是 host patch 形态（Core 跑进主进程）
 * 的产物。现在 provider 以扩展形式跑在 Core 子进程里，DPAPI 已能加密凭据，
 * 所以真正要保证的是「同进程共享状态」，不是「在 Electron 里」。
 *
 * 判据：要么已配置为 Electron 主进程，要么当前进程能自己加密（DPAPI 可用）。
 */
export function requireNativeMain() {
  const facts = nativeFacts();
  if (facts.main || facts.encryption) return configured ?? DPAPI_STAND_IN;
  throw new Error('WorkBuddy needs an in-process encryption backend; this process has none');
}
