import { join } from 'node:path';
import { providerDir } from 'cortico/paths.ts';
import { validateProviderName } from 'cortico/providers/name.ts';
import { runtimeFor } from './runtime.js';
import { nativeFacts, nativeHost } from './native-host.js';
import { TOOL_DESCRIBE } from './describe.js';
import { resolveEndpoint } from './endpoint.js';
import { WorkBuddyError } from './errors.js';
export { TOOL_DESCRIBE };

function normalizeProbeArgs(args) {
  if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) return args[0];
  return {
    ...(typeof args[0] === 'string' && args[0] ? { accountId: args[0] } : {}),
    ...(typeof args[1] === 'string' && args[1] ? { modelId: args[1] } : {}),
    ...(typeof args[2] === 'number' ? { inputTokens: args[2] } : {}),
  };
}

function normalizeBusyArgs(args) {
  if (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) return args[0];
  return {
    ...(typeof args[0] === 'string' && args[0] ? { accountId: args[0] } : {}),
    ...(Array.isArray(args[1]) ? { modelIds: args[1] } : {}),
  };
}

export async function invokeRuntime(runtime, method, args = [], endpoint = 'workbuddy-native', context = {}) {
  const scope = { ...context, endpoint };
  if (method === 'snapshot') return runtime.snapshot(undefined, scope);
  if (method === 'doctor') return runtime.doctor(undefined, scope);
  if (!runtime.running) throw new Error('WorkBuddy World is stopped');
  const { entry } = resolveEndpoint(runtime, undefined, scope);
  if (method !== 'jobs.configure' && entry) runtime.syncJobsConfig?.(entry);
  if (method === 'login') return runtime.startLogin(typeof args[0] === 'string' ? args[0] : '', entry);
  if (method === 'import-desktop.scan') return runtime.scanDesktopImports(entry);
  if (method === 'import-desktop') return runtime.importDesktop(args[0] ?? {}, entry);
  if (method === 'import-desktop.all') return runtime.importAllDesktop(args[0] ?? {}, entry);
  if (method === 'desktop.sync') return runtime.syncDesktop(args[0] ?? {}, entry);
  if (method === 'transfer.export') return runtime.exportTransfer(entry);
  if (method === 'transfer.preview') return runtime.previewTransfer(args[0], entry);
  if (method === 'transfer.import') return runtime.importTransfer(args[0], entry);
  if (method === 'cancel-login') return runtime.cancelLogin();
  if (method === 'account.delete') return runtime.removeAccount(args[0] ?? {});
  if (method === 'account.rename') return runtime.renameAccount(args[0] ?? {});
  if (method === 'account.probe') return runtime.probeAccount(normalizeProbeArgs(args), entry);
  if (method === 'credits.refresh') return runtime.refreshCredits(args[0], entry);
  if (method === 'jobs.configure') {
    if (!runtime.syncJobsConfig?.(entry, { force: true })) runtime.jobs.configure(entry);
    return runtime.jobs.snapshot();
  }
  if (method === 'activities.refresh') return runtime.activities.refresh(args[0], entry);
  if (method === 'daily.checkinAll') return runtime.activities.batch('checkin', entry, { force: args[0]?.force === true || args[0] === true });
  if (method === 'daily.claimAll') return runtime.activities.batch('growth', entry, { force: args[0]?.force === true || args[0] === true });
  if (method === 'daily.growthActivityAll') return runtime.activities.batch('growthActivity', entry, { force: args[0]?.force === true || args[0] === true });
  if (method === 'daily.benefitsAll') return runtime.activities.batch('benefits', entry, { force: args[0]?.force === true || args[0] === true });
  if (method === 'benefits.claim') return runtime.activities.claim(args[0], args[1], entry, { force: args[2]?.force === true });
  if (method === 'prices.refresh') return runtime.refreshPrices(args[0], entry);
  if (method === 'queue.refresh') return runtime.queues.refresh(args[0]);
  if (method === 'busy.refresh') return runtime.refreshBusy(normalizeBusyArgs(args), entry);
  if (method === 'cooldown.clear') return runtime.clearCooldown(args[0] ?? {});
  if (method === 'models.refresh') {
    try { return { ok: true, result: await runtime.refreshModels(entry, { accountId: args[0] || undefined }) }; }
    catch (error) {
      const safe = error instanceof WorkBuddyError ? error : new WorkBuddyError('protocol');
      return { ok: false, error: { kind: safe.kind, message: safe.message,
        refreshed: safe.detail.refreshed === true, retried: safe.detail.retried === true },
        cacheRetained: runtime.catalogs.size > 0 };
    }
  }
  throw new Error('Unknown WorkBuddy native action');
}

export class WorkBuddyWorld {
  constructor(ctx) {
    this.ctx = ctx;
    this.id = 'workbuddy-native';
    this.endpoint = ctx.cfg.endpoint ?? 'workbuddy-native';
    if (validateProviderName(this.endpoint)) throw new Error('Invalid WorkBuddy endpoint name');
    this.runtime = runtimeFor(providerDir(this.endpoint));
    this.context = { endpoint: this.endpoint, deploymentFile: ctx.botDir ? join(ctx.botDir, 'config.json') : undefined };
    // 只在真的拿得到 host.currentEntry 时才绑定。
    // 无头 Core 里 nativeHost() 是 DPAPI stand-in，没有 currentEntry；
    // 若在这里绑一个永远返回 undefined 的 reader，会把 provider.create() 之后
    // 绑定的真实 entryReader 语义搅乱，导致 refreshModels 报「配置不完整」。
    const host = nativeHost();
    if (!this.runtime.entryReader && typeof host?.currentEntry === 'function') {
      this.runtime.bindEntry(() => host.currentEntry(this.endpoint));
    }
  }
  envPromptVars() { return null; }
  tools() {
    return TOOL_DESCRIBE.map((tool) => ({ ...tool, handler: async () => ({
      text: JSON.stringify(tool.name === 'workbuddy_status' ? this.status() : this.runtime.doctor(undefined, this.context)),
    }) }));
  }
  status() { return this.runtime.snapshot(undefined, this.context ?? { endpoint: this.endpoint }); }
  async start(host) {
    await this.runtime.start();
    host.log?.info?.('WorkBuddy native mounted', nativeFacts().process);
  }
  async stop() { await this.runtime.stop(); }
  webUi() {
    return {
      label: 'WorkBuddy 原生',
      lamps: [{ label: '原生运行', state: this.runtime.running ? 'online' : 'offline', hint: '本地挂载状态；不代表在线认证已验证' }],
      panels: [{ id: 'status', title: 'WorkBuddy 原生 · 账号池', getMethods: ['snapshot', 'doctor'] }],
      invoke: async (panel, method, args) => {
        if (panel !== 'status') throw new Error('Unknown WorkBuddy panel');
        if (method === 'snapshot') return this.status();
        return invokeRuntime(this.runtime, method, args, this.endpoint, this.context);
      },
    };
  }
}
