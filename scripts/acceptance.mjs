import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function inspectDeployment(api, endpoint) {
  const list = await api('/api/providers');
  const snapshot = await api('/api/webui/providers/world%3Aworkbuddy-native/panels/status/snapshot?args=[]');
  const detail = await api('/api/providers/' + encodeURIComponent(endpoint));
  const provider = await api('/api/webui/providers/llm%3Aworkbuddy-native/panels/status/snapshot?args=' + encodeURIComponent(JSON.stringify([endpoint])));
  const row = list.providers?.find((value) => value.id === endpoint);
  const configured = snapshot.endpoint === endpoint && detail.entry?.kind === 'workbuddy-native' && row?.module === 'workbuddy-native';
  const adopted = list.active === endpoint && row?.active === true;
  const assembly = { sharedRuntime: typeof snapshot.runtimeId === 'string' && snapshot.runtimeId === provider.runtimeId,
    sameProcess: Number.isInteger(snapshot.process?.pid) && snapshot.process.pid === provider.process?.pid,
    modeSupported: ['core-dpapi', 'electron-main'].includes(snapshot.native?.mode) && snapshot.native?.encryptionAvailable === true,
    originalMainTargetMet: snapshot.native?.originalMainTargetMet === true };
  const ready = row?.readiness?.state === 'ready' && snapshot.availability?.state === 'available' && provider.endpoint === endpoint &&
    assembly.sharedRuntime && assembly.sameProcess && assembly.modeSupported;
  return { accepted: Boolean(configured && adopted && ready), configured, adopted, ready, activeProvider: list.active ?? null,
    readiness: row?.readiness ?? null, assembly, snapshot, detail };
}
export function verifyGenerationEvidence(evidence, snapshot, endpoint, model, sessionId) {
  const origin = evidence?.origin, success = snapshot.sessionCredits?.sessions?.find((row) => row.sessionId === sessionId) ?? snapshot.generation?.lastSuccess;
  return Boolean(evidence?.response?.status === 'completed' && evidence.response.model === model &&
    origin?.module === 'workbuddy-native' && origin.instance === endpoint && origin.model === model &&
    success?.purpose === 'generation' && success.model === model && success.responseModel === model && success.origin?.module === 'workbuddy-native' && success.origin.instance === endpoint && success.origin.model === model &&
    (!sessionId || success.sessionId === sessionId) && evidence.attempts?.some((attempt) =>
      attempt.purpose === 'generation' && attempt.outcome === 'completed' && attempt.generationId === success.generationId &&
      attempt.origin?.module === 'workbuddy-native' && attempt.origin.instance === endpoint && attempt.origin.model === model));
}
export async function main(argv = process.argv.slice(2)) {
  const arg = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
  if (argv.includes('--help') || !arg('--console-url')) {
    console.log('node scripts/acceptance.mjs --console-url http://127.0.0.1:<actual-port> [--endpoint workbuddy-native]');
    console.log('Default: read-only deployment adoption/readiness check; never activates or generates.');
    console.log('--generation-file <exported-Generation.json> --session <id> verifies an operator-run normal main/fork turn and matching native success.');
    console.log('--fork-generation-file <file> --fork-session <id> additionally verifies the existing fork from its own session projection.');
    console.log('--live --model <saved-id> explicitly sends one diagnostic; diagnostic success does not certify the main conversation.');
    return;
  }
  const base = new URL(arg('--console-url'));
  if (!['http:', 'https:'].includes(base.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || base.pathname !== '/') throw new Error('Use a loopback console origin without credentials or path');
  const endpoint = arg('--endpoint') ?? 'workbuddy-native';
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(endpoint)) throw new Error('Invalid endpoint name');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'x-cortico-language': 'zh' };
  if (process.env.WORKBUDDY_NATIVE_CONSOLE_COOKIE_FILE) {
    const cookie = (await readFile(process.env.WORKBUDDY_NATIVE_CONSOLE_COOKIE_FILE, 'utf8')).trim();
    if (/[\r\n]/.test(cookie)) throw new Error('Cookie file must contain one header value');
    headers.Cookie = cookie;
  }
  const api = async (path, body) => {
    const response = await fetch(new URL(path, base), { method: body === undefined ? 'GET' : 'POST', headers,
      redirect: 'error', signal: AbortSignal.timeout(330_000), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error('Console request failed: HTTP ' + response.status);
    return response.json();
  };
  const result = await inspectDeployment(api, endpoint);
  const { snapshot, detail } = result;
  console.log(JSON.stringify({ mode: 'deployment-read-only', accepted: result.accepted, configured: result.configured,
    adopted: result.adopted, activeProvider: result.activeProvider, readiness: result.readiness, state: snapshot.state,
    process: snapshot.process, native: snapshot.native, revision: detail.revision, model: detail.entry?.spec?.model,
    assembly: result.assembly, history: snapshot.generation, mainConversationAccepted: false }, null, 2));
  if (!result.accepted) throw new Error('部署尚未采用可用的 WorkBuddy 端点；请由操作者保存并显式激活。未发送诊断或对话。');
  if (arg('--generation-file')) {
    const evidence = JSON.parse(await readFile(arg('--generation-file'), 'utf8'));
    if (!arg('--session') || !verifyGenerationEvidence(evidence, snapshot, endpoint, detail.entry.spec.model, arg('--session')))
      throw new Error('主对话/fork 的 Generation origin、模型、会话或本进程成功记录不匹配');
    console.log(JSON.stringify({ mode: 'operator-normal-turn-evidence', mainConversationAccepted: true, session: arg('--session') }));
  }
  if (arg('--fork-generation-file')) {
    const evidence = JSON.parse(await readFile(arg('--fork-generation-file'), 'utf8'));
    if (!arg('--fork-session') || !verifyGenerationEvidence(evidence, snapshot, endpoint, detail.entry.spec.model, arg('--fork-session')))
      throw new Error('已有 fork 的独立会话/绑定证据不匹配');
    console.log(JSON.stringify({ mode: 'operator-existing-fork-evidence', accepted: true, session: arg('--fork-session') }));
  }
  if (argv.includes('--live')) {
    if (!arg('--model') || detail.entry.spec?.model !== arg('--model') || !snapshot.native?.encryptionAvailable)
      throw new Error('Explicit diagnostic requires the saved model id and an encrypted account');
    const probe = await api('/api/providers/' + encodeURIComponent(endpoint) + '/test', {});
    if (probe.ok !== true) throw new Error('Diagnostic failed');
    console.log(JSON.stringify({ mode: 'explicit-diagnostic-only', ok: true, model: probe.model, status: probe.status,
      elapsedMs: probe.elapsedMs, mainConversationAccepted: false }));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
