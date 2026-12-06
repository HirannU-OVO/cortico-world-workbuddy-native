/**
 * 真机验收：确认「复用现有登录态」这条路真的走得通。
 *
 * 只做三件事，按顺序：
 *   1. 从 DSH vault 读一份登录态（不解 envelope、不启动桌面应用）；
 *   2. 确认它与桌面 .info 是同一账号（用 uid/uin/domain 比对，不碰加密字段）；
 *   3. 用这份 token 打一次真实上游，确认它仍有效。
 *
 * 输出纪律：token/refreshToken 一律不打印、不写文件、不进日志；
 * 只输出长度、布尔值、账号标识（uid 前 8 位）与 HTTP 状态。
 *
 * 用法：node scripts/acceptance-live.mjs
 * 这是显式的一次性诊断，不会被 npm test 带起来。
 */
import { readDshVaultSession, dshVaultRoots, readDesktopSession, desktopAuthRoots } from '../src/desktop-import.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

// 路径解析只要求「已配置 native host」，不真的加解密；这里给一个明确拒绝加解密的最小桩，
// 确保这个脚本绝不会在磁盘上产生任何加密/明文产物。
import { configureNativeHost, nativeHost } from '../src/native-host.js';
if (!nativeHost()) {
  configureNativeHost({
    identity: () => ({ pid: process.pid, type: 'browser' }),
    isEncryptionAvailable: () => true,
    encryptionBackend: () => 'acceptance-readonly-stub',
    openExternal: async () => {},
    encryptString: () => { throw new Error('acceptance-live: 本脚本不写任何凭据'); },
    decryptString: () => { throw new Error('acceptance-live: 本脚本不读加密文件'); },
  });
}

const redact = (value) => (typeof value === 'string'
  ? `<len=${value.length} sha256:${createHash('sha256').update(value).digest('hex').slice(0, 8)}>`
  : '<absent>');

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

// ---- 1. DSH vault ----
let session = null;
try {
  session = await readDshVaultSession();
  if (session) {
    record('DSH vault 读到登录态', true,
      `region=${session.region} uid=${session.credential.uid.slice(0, 8)}… domain=${session.credential.domain}`);
    console.log(`      accessToken  ${redact(session.credential.accessToken)}`);
    console.log(`      refreshToken ${redact(session.credential.refreshToken)}`);
    console.log(`      过期时间     ${new Date(session.credential.expiresAtMs).toISOString()}`);
  } else {
    record('DSH vault 读到登录态', false, 'vault 里没有可用的明文条目');
  }
} catch (error) {
  record('DSH vault 读到登录态', false, error.message);
}

// ---- 2. 与桌面 .info 是否同账号（只比 uid/uin/domain，不解密任何字段）----
if (session) {
  try {
    const roots = desktopAuthRoots();
    let matched = null;
    for (const root of roots) {
      for (const name of ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']) {
        try {
          const doc = JSON.parse((await readFile(resolve(root, name))).toString('utf8'));
          const account = doc.account ?? {};
          if (account.uid === session.credential.uid) {
            matched = { file: name, uin: account.uin, domain: doc.auth?.domain };
            break;
          }
        } catch { /* 该文件不存在或不是 JSON，继续 */ }
      }
      if (matched) break;
    }
    record('与桌面 .info 是同一账号', Boolean(matched),
      matched ? `uin=${matched.uin} domain=${matched.domain}` : '未在桌面目录找到同 uid 的记录');
  } catch (error) {
    record('与桌面 .info 是同一账号', false, error.message);
  }
}

// ---- 3. 真实上游调用 ----
if (session) {
  const { accessToken, domain } = session.credential;
  const base = /workbuddy\.ai$/i.test(domain) ? 'https://www.workbuddy.ai' : 'https://copilot.tencent.com';
  const body = JSON.stringify({
    model: 'hy4flash-free',
    messages: [{ role: 'system', content: 'hi' }, { role: 'user', content: '回一个字：好' }],
    stream: true,
    max_tokens: 16,
  });
  try {
    const response = await fetch(`${base}/v2/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(60_000),
    });
    const ok = response.ok;
    let first = '';
    if (ok) {
      const reader = response.body.getReader();
      const { value } = await reader.read();
      first = new TextDecoder().decode(value ?? new Uint8Array()).slice(0, 80);
      await reader.cancel().catch(() => {});
    } else {
      first = (await response.text()).slice(0, 160);
    }
    record('用该 token 真实调用上游', ok, ok ? `HTTP ${response.status} ${first.replace(/\s+/g, ' ').slice(0, 60)}` : `HTTP ${response.status} ${first}`);
  } catch (error) {
    record('用该 token 真实调用上游', false, error.message);
  }
}

// ---- 4. 桌面 .info 直接导入的预期行为（应当拒绝）----
try {
  await readDesktopSession();
  record('桌面 .info 直接导入被拒绝（预期）', false, '竟然导入成功了，说明格式假设变了，需要重新评估');
} catch (error) {
  const expected = error.code === 'WORKBUDDY_DESKTOP_ENCRYPTED'
    || /应用专属加密/.test(error.message) || /不是可安全导入的会话格式/.test(error.message);
  record('桌面 .info 直接导入被拒绝（预期）', expected, error.code ?? error.message.slice(0, 60));
}

const failed = results.filter((r) => !r.ok);
console.log('');
console.log(`合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项。`);
process.exitCode = failed.length ? 1 : 0;
