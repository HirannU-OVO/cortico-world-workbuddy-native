import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function readObject(file) {
  if (!file) return { state: 'unknown' };
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return object(value) ? { state: 'read', value } : { state: 'invalid' };
  } catch (error) { return { state: error.code === 'ENOENT' ? 'missing' : 'invalid' }; }
}

/** One read-only resolution boundary for tools, status, doctor and both panels. */
export function resolveEndpoint(runtime, supplied, { endpoint = basename(runtime.stateDir), deploymentFile } = {}) {
  let entry = supplied, source = supplied ? 'supplied' : null, state;
  if (entry === undefined) {
    try { entry = runtime.entryReader?.(); source = entry ? 'saved-reader' : null; }
    catch { state = 'invalid'; }
    if (entry == null) {
      const disk = readObject(join(runtime.stateDir, 'config.json'));
      entry = disk.value; state = disk.state; source = disk.value ? 'saved-file' : null;
    }
  }
  const configured = object(entry) && entry.kind === 'workbuddy-native';
  const configuration = { state: configured ? 'configured' : entry || state === 'invalid' ? 'invalid' : 'unconfigured',
    source, reason: configured ? null : state === 'invalid' || entry ? '端点配置无效或无法读取' : '尚未保存 WorkBuddy 端点' };
  const disk = readObject(deploymentFile);
  const activeProvider = typeof disk.value?.activeProvider === 'string' ? disk.value.activeProvider : null;
  return { endpoint, entry: configured ? entry : null, configuration,
    deployment: { state: activeProvider === null ? 'unknown' : activeProvider === endpoint ? 'active' : 'inactive',
      activeProvider, reason: activeProvider === null ? '此入口未取得部署选择；面板以 /api/providers 为准' : null } };
}
