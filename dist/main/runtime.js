import { createHash, randomUUID } from 'node:crypto';
import { resolve, normalize, join } from 'node:path';
import { readSmall, writeAtomic } from './vault.js';
import { AccountStore, cleanAlias, needsPreRefresh } from './accounts.js';
import { nativeFacts, requireNativeHost } from './native-host.js';
import { WireApi } from './wire.js';
import { WorkBuddyError } from './errors.js';
import {
  importDesktopSession, discoverDesktopCandidates,
  importAllDesktopCandidates, syncDesktopCredentials,
} from './desktop-import.js';
import { exportAccounts, previewImport, applyImport } from './transfer.js';
import { endpoints } from './urls.js';
import { beginOAuth, pollOAuth } from './oauth.js';
import { abortable, delay, ConcurrencyGate } from './async.js';
import { resolveEndpoint } from './endpoint.js';
import { withEndpointLock, readHubSnapshot } from './endpoint-lock.js';
import { rankAccounts, failurePolicy, modelPriorityChain } from './pool.js';
import { RuntimeJobs, normalizeJobOptions } from './jobs.js';
import { unknownCredits } from './credits.js';
import { Activities } from './activities.js';
import { QueueService } from './queue.js';
import { resolvePrices } from './prices.js';
import { catalogState, healthState, priceState, poolState } from './state-shapes.js';

const runtimes = new Map();
export function runtimeFor(stateDir) {
  // PLAN-v3 §1.1: World and Provider import this one ESM module; endpoint paths are the key.
  let key = normalize(resolve(stateDir));
  if (process.platform === 'win32') key = key.toLowerCase();
  if (!runtimes.has(key)) runtimes.set(key, new WorkBuddyRuntime(key));
  return runtimes.get(key);
}
export function existingRuntime(stateDir) {
  let key = normalize(resolve(stateDir));
  if (process.platform === 'win32') key = key.toLowerCase();
  return runtimes.get(key);
}

export class WorkBuddyRuntime {
  constructor(stateDir, {
    desktopImporter = importDesktopSession,
    desktopScanner = discoverDesktopCandidates,
    desktopAllImporter = importAllDesktopCandidates,
    desktopSyncer = syncDesktopCredentials,
  } = {}) {
    this.stateDir = stateDir;
    this.runtimeId = randomUUID();
    this.accounts = new AccountStore(stateDir);
    this.desktopImporter = desktopImporter;
    this.desktopScanner = desktopScanner;
    this.desktopAllImporter = desktopAllImporter;
    this.desktopSyncer = desktopSyncer;
    this.importCandidates = new Map();
    this.running = false;
    this.epoch = 0;
    this.controller = null;
    this.tasks = new Set();
    this.inFlight = new Map();
    this.accountControllers = new Map();
    this.accountResetting = false;
    this.catalogs = new Map();
    this.cooldowns = new Map();
    this.lastDepletedCheck = new Map();
    this.credits = new Map();
    this.accounts.creditReader = (id) => this.creditSnapshot(id);
    this.jobs = new RuntimeJobs(this);
    this.jobsConfigSignature = null;
    this.healthWriting = Promise.resolve();
    this.poolWriting = Promise.resolve();
    this.poolStateError = null;
    this.sessionBindings = new Map();
    this.activities = new Activities(this);
    this.queues = new QueueService(this);
    this.prices = new Map();
    this.priceWriting = Promise.resolve();
    this.catalogWriting = Promise.resolve();
    this.readGate = new ConcurrencyGate(2);
    this.lastUsed = new Map();
    this.attemptAudit = [];
    this.busyLevels = {};
    this.busyAsOf = null;
    this.pause = delay;
    this.lastSuccessfulAccountId = null;
    this.lastModelId = null;
    this.lastError = null;
    this.lastSuccess = null;
    this.loginState = { phase: 'idle' };
    this.entryReader = null;
    this.starting = null;
    this.stopping = null;
    this.stoppedExplicitly = false;
  }
  bindEntry(reader) { this.entryReader = reader; }
  async ensureStarted() {
    if (!this.running && !this.stoppedExplicitly && !this.stopping) {
      await this.start();
    }
  }
  async start() {
    if (this.running) return;
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    this.stoppedExplicitly = false;
    // PLAN-v3 §1.1/1.4: an unusable account must not take down Core or its diagnostic panel.
    // Mount read-only diagnostics even when encryption is unavailable; writes keep their guard.
    const epoch = ++this.epoch;
    this.controller = new AbortController();
    this.starting = (async () => {
      await this.accounts.open();
      const accountIds = new Set(this.accounts.rows.map((row) => row.id));
      try {
        const cache = JSON.parse((await readSmall(join(this.stateDir, 'catalog.json'))).toString('utf8'));
        for (const entry of catalogState(cache, accountIds)) this.catalogs.set(entry.accountId, entry);
      } catch (error) {
        if (error.code !== 'ENOENT') this.catalogError = 'catalog-unreadable';
      }
      try {
        const health = JSON.parse((await readSmall(join(this.stateDir, 'health.json'))).toString('utf8'));
        for (const row of healthState(health, accountIds)) this.credits.set(row.accountId, row);
      } catch (error) { if (error.code !== 'ENOENT') this.healthError = 'health-unreadable'; }
      await this.activities.open();
      try {
        const prices = JSON.parse((await readSmall(join(this.stateDir, 'catalog-prices.json'))).toString('utf8'));
        for (const row of priceState(prices, accountIds)) this.prices.set(row.accountId, row);
      } catch (error) { if (error.code !== 'ENOENT') this.priceError = 'prices-unreadable'; }
      try {
        const pool = JSON.parse((await readSmall(join(this.stateDir, 'pool-state.json'))).toString('utf8'));
        for (const row of poolState(pool, accountIds)) this.cooldowns.set(row.key, row);
      } catch (error) { if (error.code !== 'ENOENT') this.poolStateError = 'pool-state-unreadable'; }
      if (this.epoch !== epoch || this.controller.signal.aborted) throw new WorkBuddyError('cancelled');
      this.running = true;
      this.syncJobsConfig(resolveEndpoint(this).entry, { force: true });
    })();
    try { await this.starting; } finally { this.starting = null; }
  }
  syncJobsConfig(entry, { force = false } = {}) {
    if (!this.running || !entry) return false;
    const normalized = normalizeJobOptions(entry.options?.jobs);
    const signature = JSON.stringify(normalized);
    if (!force && signature === this.jobsConfigSignature) return false;
    this.jobsConfigSignature = signature;
    this.jobs.configure(entry);
    return true;
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stoppedExplicitly = true;
    this.running = false;
    ++this.epoch;
    this.controller?.abort();
    this.loginController?.abort();
    this.jobs.dispose();
    this.jobsConfigSignature = null;
    this.stopping = (async () => {
      if (this.starting) await this.starting.catch(() => {});
      await Promise.allSettled([...this.tasks]);
      await Promise.allSettled([...this.jobs.pending.values()]);
      await this.accounts.writing.catch(() => {});
      await this.healthWriting.catch(() => {});
      await this.poolWriting.catch(() => {});
      await this.priceWriting.catch(() => {});
      await this.catalogWriting.catch(() => {});
      await this.activities.writing.catch(() => {});
      this.inFlight.clear();
      this.importCandidates.clear();
      this.queues.dispose();
      if (['starting', 'waiting', 'importing'].includes(this.loginState.phase)) this.loginState = { phase: 'cancelled' };
    })();
    try { await this.stopping; } finally { this.stopping = null; }
  }
  async run(operation, externalSignal) {
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    const epoch = this.epoch;
    const signal = externalSignal ? AbortSignal.any([externalSignal, this.controller.signal]) : this.controller.signal;
    const valid = () => this.running && this.epoch === epoch && !signal.aborted;
    const task = Promise.resolve().then(() => {
      if (!valid()) throw new WorkBuddyError('cancelled');
      return operation({ signal, valid });
    });
    this.tasks.add(task);
    try { return await task; } finally { this.tasks.delete(task); }
  }
  selectionRevision(entry) {
    // PLAN-v3 §5.4: M1 snapshot fingerprint only; ProviderHub CAS uses its own authoritative revision (§6.1).
    return createHash('sha256').update(JSON.stringify({
      spec: entry.spec,
      pool: entry.options?.pool,
      fallbackModels: entry.options?.fallbackModels ?? [],
    })).digest('hex').slice(0, 16);
  }
  candidateAccounts(entry, { forCatalog = false, exclude = [], model = entry.spec?.model } = {}) {
    let pool = entry.options?.pool;
    if (forCatalog && !pool?.memberAccountIds?.length) pool = { mode: 'auto', memberAccountIds: this.accounts.rows.map((row) => row.id) };
    return rankAccounts(this.accounts.snapshot(), {
      pool, region: entry.options?.region ?? 'cn', model,
      forCatalog, catalogs: this.catalogs,
      health: new Map([...this.credits.keys()].map((id) => [id, this.creditSnapshot(id)])),
      cooldowns: this.cooldowns, exclude,
      lastSuccessfulAccountId: this.lastSuccessfulAccountId, lastUsed: this.lastUsed,
    });
  }
  selectedAccount(entry, { forCatalog = false, accountId, model = entry.spec?.model } = {}) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    const pool = entry.options?.pool;
    if (forCatalog && accountId) {
      const row = this.accounts.rows.find((item) => item.id === accountId && item.region === (entry.options?.region ?? 'cn'));
      if (!row) throw new WorkBuddyError('configuration');
      this.accounts.credential(accountId);
      return accountId;
    }
    if (!forCatalog && !model) throw new WorkBuddyError('configuration');
    const candidates = this.candidateAccounts(entry, { forCatalog, model });
    const id = pool?.mode === 'manual' ? pool.manualAccountId : candidates[0];
    if (pool?.mode === 'manual' && id && !candidates.includes(id) && !forCatalog) {
      const saved = this.accounts.snapshot().find((row) => row.id === id);
      const catalog = this.catalogs.get(id);
      const kind = saved?.state !== 'ready' ? 'auth-invalid'
        : catalog && !catalog.models.some((item) => item.id === model) ? 'model-unavailable'
        : this.activeCooldown(id, model)?.kind ?? 'configuration';
      if (failurePolicy(pool, kind) === 'auto' && candidates.length) return candidates[0];
      throw new WorkBuddyError(kind);
    }
    if (!id || !candidates.includes(id)) throw new WorkBuddyError('configuration');
    const row = this.accounts.rows.find((item) => item.id === id);
    if (!row || row.region !== (entry.options?.region ?? 'cn')) throw new WorkBuddyError('configuration');
    this.accounts.credential(id);
    const catalog = this.catalogs.get(id);
    if (!forCatalog && catalog && !catalog.models.some((item) => item.id === model)) {
      throw new WorkBuddyError('model-unavailable');
    }
    return id;
  }
  nextAccount(entry, used, kind, { model = entry.spec?.model } = {}) {
    return failurePolicy(entry.options?.pool, kind) === 'auto'
      ? this.candidateAccounts(entry, { exclude: [...used], model })[0] ?? null : null;
  }
  availability(entry) {
    if (!entry || entry.kind !== 'workbuddy-native') return { ready: false, reason: '尚未保存 WorkBuddy 端点' };
    if (!this.running) return { ready: false, reason: '请先启用 WorkBuddy 原生 World 或打开管理台启动 Provider' };
    if (!nativeFacts().encryption) return { ready: false, reason: '系统加密不可用' };
    const chain = modelPriorityChain(entry);
    if (!chain.length) {
      try { this.selectedAccount(entry); return { ready: true }; }
      catch (error) { return { ready: false, reason: error.message }; }
    }
    let firstError = null;
    for (const model of chain) {
      try {
        this.selectedAccount(entry, { model });
        return { ready: true };
      } catch (error) {
        firstError ??= error;
      }
    }
    return { ready: false, reason: firstError?.message ?? '配置不完整' };
  }
  activeCooldown(id, model) {
    const now = Date.now();
    return [
      this.cooldowns.get('*\0' + model),
      this.cooldowns.get(id + '\0*'),
      this.cooldowns.get(id + '\0' + model),
    ].find((value) => value?.blocked || value?.retryAt > now);
  }
  checkCooldown(id, model) {
    const cooldown = this.activeCooldown(id, model);
    if (cooldown?.blocked || cooldown?.retryAt > Date.now()) throw new WorkBuddyError(cooldown.kind, cooldown);
  }
  persistPoolState(valid = () => this.running) {
    const now = Date.now();
    const cooldowns = [];
    for (const [key, value] of this.cooldowns) {
      if (!value || (!value.blocked && !(value.retryAt > now))) continue;
      const sep = key.indexOf('\0');
      if (sep <= 0) continue;
      const accountId = key.slice(0, sep);
      const modelId = key.slice(sep + 1);
      cooldowns.push({
        key,
        accountId,
        modelId,
        kind: value.kind,
        ...(value.blocked ? { blocked: true } : {}),
        ...(value.retryAt != null ? { retryAt: value.retryAt } : {}),
        ...(value.retrySource ? { retrySource: value.retrySource } : {}),
        ...(value.status != null ? { status: value.status } : {}),
        ...(value.code != null ? { code: value.code } : {}),
        ...(value.scope ? { scope: value.scope } : {}),
        updatedAt: value.updatedAt ?? new Date(now).toISOString(),
      });
    }
    const task = this.poolWriting.catch(() => {}).then(() => writeAtomic(join(this.stateDir, 'pool-state.json'),
      JSON.stringify({ schemaVersion: 1, cooldowns }, null, 2) + '\n', valid));
    this.poolWriting = task;
    return task;
  }
  isFreeModel(id, model) {
    if (!model) return false;
    const own = this.catalogs.get(id)?.models?.find((row) => row.id === model);
    const found = own ?? [...this.catalogs.values()].flatMap((cat) => cat.models ?? []).find((row) => row.id === model);
    if (!found) return false;
    return found.isFree === true || found.isTimedFree === true || found.effectiveMultiplier === 0 || found.creditMultiplier === 0;
  }
  noteCooldown(id, model, error) {
    const kind = error?.kind ?? 'protocol';
    const detail = error?.detail ?? {};
    const now = Date.now();
    let key = null;
    let entry = null;
    if (kind === 'model-busy') {
      key = '*\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'model', retryAt: detail.retryAt ?? now + 120_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'model-queue') {
      key = '*\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'model', retryAt: detail.retryAt ?? now + 60_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'soft-rate') {
      key = id + '\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'account-model', retryAt: detail.retryAt ?? now + 1_800_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'account-rate') {
      key = id + '\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'account-model', retryAt: detail.retryAt ?? now + 60_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'timeout') {
      key = id + '\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'account-model', retryAt: detail.retryAt ?? now + 60_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'model-unavailable') {
      key = id + '\0' + model;
      entry = { ...structuredClone(detail), kind, scope: 'account-model', blocked: true, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'quota') {
      const paid = this.creditSnapshot(id);
      const depletedPaid = paid?.state === 'known' && !paid.stale && paid.total === 0;
      if (this.isFreeModel(id, model) && !depletedPaid) {
        const nextReset = new Date(now);
        nextReset.setHours(24, 5, 0, 0);
        const retryAt = detail.retryAt && detail.retryAt > now ? Math.min(detail.retryAt, now + 86_400_000) : nextReset.getTime();
        key = id + '\0' + model;
        entry = { ...structuredClone(detail), kind, scope: 'account-model', retryAt, updatedAt: new Date(now).toISOString() };
      } else {
        key = id + '\0*';
        entry = { ...structuredClone(detail), kind, scope: 'account', blocked: true, updatedAt: new Date(now).toISOString() };
        this.lastDepletedCheck.set(id, now);
      }
    } else if (['account-restricted', 'auth-invalid'].includes(kind)) {
      key = id + '\0*';
      entry = { ...structuredClone(detail), kind, scope: 'account', blocked: true, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'server') {
      key = id + '\0*';
      entry = { ...structuredClone(detail), kind, scope: 'account', retryAt: detail.retryAt ?? now + 1_800_000, updatedAt: new Date(now).toISOString() };
    } else if (kind === 'network') {
      key = id + '\0*';
      entry = { ...structuredClone(detail), kind, scope: 'account', retryAt: detail.retryAt ?? now + 60_000, updatedAt: new Date(now).toISOString() };
    } else if (detail.retryAt) {
      key = id + '\0' + model;
      entry = { ...structuredClone(detail), kind, updatedAt: new Date(now).toISOString() };
    }
    if (!key || !entry) return;
    this.cooldowns.set(key, entry);
    if (this.running) void this.persistPoolState(() => this.running).catch(() => {});
  }
  async clearCooldown({ accountId, modelId, kind } = {}) {
    let changed = false;
    if (!accountId && !modelId && !kind) {
      changed = this.cooldowns.size > 0;
      this.cooldowns.clear();
      this.lastDepletedCheck.clear();
    } else {
      for (const [key, value] of [...this.cooldowns]) {
        const sep = key.indexOf('\0');
        const keyAccount = sep > 0 ? key.slice(0, sep) : '';
        const keyModel = sep > 0 ? key.slice(sep + 1) : '';
        if (accountId && keyAccount !== accountId) continue;
        if (modelId && keyModel !== modelId) continue;
        if (kind && value?.kind !== kind) continue;
        this.cooldowns.delete(key);
        changed = true;
      }
      if (accountId) this.lastDepletedCheck.delete(accountId);
    }
    if (changed && this.running) {
      await this.persistPoolState(() => this.running).catch(() => {});
    }
    return { ok: true, remaining: this.cooldowns.size };
  }
  clearAccountAuthCooldowns(id) {
    let changed = false;
    for (const [key, value] of [...this.cooldowns]) {
      if (key.startsWith(id + '\0') && ['auth-invalid', 'account-restricted'].includes(value?.kind)) {
        this.cooldowns.delete(key);
        changed = true;
      }
    }
    if (changed && this.running) void this.persistPoolState(() => this.running).catch(() => {});
  }
  reconcileCredits(id, credits) {
    if (credits?.state !== 'known' || !(credits.total > 0)) return false;
    let cleared = false;
    for (const [key, cooldown] of [...this.cooldowns]) {
      if (!key.startsWith(id + '\0') || cooldown?.kind !== 'quota') continue;
      const modelId = key.slice(id.length + 1);
      if (modelId !== '*' && this.isFreeModel(id, modelId)) continue;
      this.cooldowns.delete(key);
      cleared = true;
    }
    if (cleared) {
      this.lastDepletedCheck.delete(id);
      if (this.running) void this.persistPoolState(() => this.running).catch(() => {});
    }
    return cleared;
  }
  async reconcileDepletedAccounts(entry, signal) {
    if (!this.running || !entry) return { checked: 0, cleared: [] };
    const members = entry.options?.pool?.memberAccountIds ?? this.accounts.rows.map((row) => row.id);
    const now = Date.now();
    const depleted = members.filter((id) => {
      const hasQuotaBlock = [...this.cooldowns.entries()].some(([key, value]) =>
        key.startsWith(id + '\0') && value?.kind === 'quota' && value.blocked === true &&
        (key === id + '\0*' || !this.isFreeModel(id, key.slice(id.length + 1))));
      if (!hasQuotaBlock) return false;
      const lastChecked = this.lastDepletedCheck.get(id) ?? 0;
      return now - lastChecked >= 60_000;
    });
    if (!depleted.length) return { checked: 0, cleared: [] };
    let checked = 0;
    const cleared = [];
    for (const id of depleted) {
      if (signal?.aborted || !this.running) break;
      this.lastDepletedCheck.set(id, Date.now());
      checked++;
      try {
        const fresh = await this.refreshCredits(id, entry);
        this.reconcileCredits(id, fresh);
        const stillBlocked = [...this.cooldowns.entries()].some(([key, value]) =>
          key.startsWith(id + '\0') && value?.kind === 'quota');
        if (!stillBlocked && fresh?.state === 'known' && fresh.total > 0) cleared.push(id);
      } catch { /* Keep quota block intact if credit check fails. */ }
    }
    return { checked, cleared };
  }
  async refreshAccount(id, lease, entry, waitingSignal, { force = false } = {}) {
    // PLAN-v3 §5.1/5.4: caller cancellation releases its wait, not another request's shared refresh.
    if (!this.running) throw new WorkBuddyError('stopped');
    const epoch = this.epoch, controller = this.controller;
    const accountSignal = this.accountSignal(id, controller.signal);
    const valid = () => this.running && this.epoch === epoch && !accountSignal.aborted && !this.accounts.retiring.has(id);
    const task = this.accounts.refresh(id, lease,
      (credential) => new WireApi(entry).refresh(credential, accountSignal), valid, { force });
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    const refreshed = await abortable(task, waitingSignal);
    if (refreshed?.version > lease.version) this.clearAccountAuthCooldowns(id);
    return refreshed;
  }
  accountSignal(id, signal) {
    if (!this.accountControllers.has(id)) this.accountControllers.set(id, new AbortController());
    const own = this.accountControllers.get(id).signal;
    return signal ? AbortSignal.any([signal, own]) : own;
  }
  async removeAccount({ accountId, expectedRevision, reset = false } = {}) {
    if (!this.running || this.accountResetting) throw new WorkBuddyError('stopped');
    if (reset ? !this.accounts.error : !this.accounts.rows.some((row) => row.id === accountId)) throw new WorkBuddyError('configuration');
    const ids = reset ? this.accounts.rows.map((row) => row.id) : [accountId];
    this.accountResetting = true;
    const detached = (entry) => reset ? !entry.options?.pool?.memberAccountIds?.length && !entry.options?.pool?.manualAccountId :
      !entry.options?.pool?.memberAccountIds?.includes(accountId) && entry.options?.pool?.manualAccountId !== accountId;
    try {
      const before = await readHubSnapshot(this.stateDir);
      if (before.revision !== expectedRevision || !detached(before.entry)) throw new WorkBuddyError('configuration');
      for (const id of ids) { this.accounts.retiring.add(id); this.accountControllers.get(id)?.abort(); }
      this.cancelLogin();
      const pending = [...this.tasks];
      return await this.run(async ({ valid }) => {
        await Promise.allSettled(pending);
        await this.accounts.writing.catch(() => {});
        if (!valid()) throw new WorkBuddyError('cancelled');
        return withEndpointLock(this.stateDir, expectedRevision, async (entry) => {
          if (!detached(entry)) throw new WorkBuddyError('configuration');
          const result = reset ? await this.accounts.resetInvalid(valid) : await this.accounts.remove(accountId, valid);
          for (const id of ids) {
            this.catalogs.delete(id); this.accountControllers.delete(id); this.credits.delete(id); this.prices.delete(id); this.queues.removeAccount(id);
            this.activities.cache.delete(id);
            this.lastDepletedCheck.delete(id);
            for (const key of [...this.cooldowns.keys()]) if (key.startsWith(id + '\0')) this.cooldowns.delete(key);
          }
          // Catalog & pool state contain no secrets. Persist the account removal so a restart cannot revive it.
          await this.persistCatalogs(valid);
          await this.persistPoolState(valid).catch(() => {});
          return result;
        });
      });
    } finally {
      this.accountResetting = false;
      for (const id of ids) { this.accounts.retiring.delete(id); if (this.accountControllers.get(id)?.signal.aborted) this.accountControllers.delete(id); }
    }
  }
  async authenticated(id, entry, operation, signal) {
    signal = this.accountSignal(id, signal);
    let lease = this.accounts.credential(id), refreshed = false, retried = false;
    const renew = async (force = false) => {
      refreshed = true;
      try { lease = await this.refreshAccount(id, lease, entry, signal, { force }); }
      catch (error) {
        if (error.kind === 'auth-invalid') this.accounts.markInvalid(id, lease.version);
        throw error;
      }
    };
    if (needsPreRefresh(lease.credential)) await renew(false);
    try {
      let value;
      try { value = await this.readGate.run(() => operation(lease.credential, signal), signal); }
      catch (error) {
        if (error.kind !== 'auth-invalid' || refreshed) throw error;
        await renew(true);
        retried = true;
        value = await this.readGate.run(() => operation(lease.credential, signal), signal);
      }
      return { value, lease, authentication: { refreshed, retried } };
    } catch (error) {
      if (error.kind === 'auth-invalid') this.accounts.markInvalid(id, lease.version);
      if (error instanceof WorkBuddyError) {
        const safe = new WorkBuddyError(error.kind, { ...error.detail, refreshed, retried });
        if (error.partialCredits) safe.partialCredits = error.partialCredits;
        throw safe;
      }
      throw error;
    }
  }
  creditSnapshot(id) {
    const value = this.credits.get(id);
    return value ? { ...structuredClone(value), stale: value.stale || !value.asOf || Date.now() - Date.parse(value.asOf) >= 300000 } : unknownCredits();
  }
  persistHealth(valid) {
    const task = this.healthWriting.catch(() => {}).then(() => writeAtomic(join(this.stateDir, 'health.json'),
      JSON.stringify({ schemaVersion: 1, credits: [...this.credits].filter(([id]) => this.accounts.rows.some((row) => row.id === id))
        .map(([accountId, value]) => ({ accountId, ...value })) }, null, 2) + '\n', valid));
    this.healthWriting = task;
    return task;
  }
  invalidateCredits(id) {
    const old = this.credits.get(id);
    if (old) this.credits.set(id, { ...old, stale: true });
    this.jobs.schedule(100);
  }
  async refreshCredits(id, supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    id = this.selectedAccount(entry, { forCatalog: true, accountId: id });
    return this.jobs.run('credits:' + id, async ({ signal, valid }) => {
      try {
        const { value, lease } = await this.authenticated(id, entry,
          (credential, activeSignal) => new WireApi(entry).credits(credential, activeSignal), signal);
        if (!valid() || this.accounts.credential(id).version !== lease.version) throw new WorkBuddyError('cancelled');
        const cached = { ...value, asOf: new Date().toISOString(), stale: false, lastError: null };
        this.credits.set(id, cached);
        this.reconcileCredits(id, cached);
        try { await this.persistHealth(valid); this.healthError = null; }
        catch (error) { if (!valid()) throw error; this.healthError = 'health-not-persisted'; cached.persisted = false; }
        return this.creditSnapshot(id);
      } catch (error) {
        if (valid()) {
          const old = this.credits.get(id);
          this.credits.set(id, { ...(old ?? error.partialCredits ?? unknownCredits()), stale: true,
            partial: Boolean(error.partialCredits) || old?.partial === true, lastError: error.kind ?? 'protocol' });
        }
        throw error;
      }
    });
  }
  async refreshReadOnlyJobs() {
    const { entry } = resolveEndpoint(this);
    if (!entry) return { allWriteTasksDone: true, hasPendingWriteTasks: false };
    const settings = normalizeJobOptions(entry.options?.jobs);
    const members = (entry.options?.pool?.memberAccountIds ?? []).filter((id) => this.accounts.rows.some((row) => row.id === id));
    let cursor = 0;
    await Promise.allSettled(Array.from({ length: Math.min(2, members.length) }, async () => {
      while (cursor < members.length && this.running) {
        const id = members[cursor++];
        if (!this.catalogs.has(id) || !this.catalogs.get(id)?.models?.length) {
          try { await this.refreshModels(entry, { accountId: id }); } catch { /* Lazy catalog fill is best-effort. */ }
        }
        if (settings.readOnly) {
          try { if (this.creditSnapshot(id).stale) await this.refreshCredits(id, entry); } catch { /* Visible in cache/jobs. */ }
          try {
            const activity = this.activities.cache.get(id);
            if (!activity?.asOf || (activity.partial && activity.nextAt <= Date.now()) || Date.now() - Date.parse(activity.asOf) >= 1800000) {
              await this.activities.refresh(id, entry);
            }
          } catch { /* Per-account diagnostics. */ }
          try { if (this.priceSnapshot(id).stale) await this.refreshPrices(id, entry); } catch { /* Keep the last prices. */ }
        }
      }
    }));

    const saved = resolveEndpoint(this).entry ?? entry;
    const savedJobs = normalizeJobOptions(saved.options?.jobs);
    const savedMembers = (saved.options?.pool?.memberAccountIds ?? []).filter((id) => this.accounts.rows.some((row) => row.id === id));
    const region = saved.options?.region ?? 'cn';
    let progressed = false;
    let writeFailures = 0;

    const foldBatch = (outcome) => {
      const rows = outcome?.result?.results ?? [];
      for (const row of rows) {
        if (row.status === 'claimed' || row.status === 'already' || row.status === 'done') {
          if (!row.skippedByLedger) progressed = true;
        }
        if (Array.isArray(row.results)) {
          for (const sub of row.results) {
            if ((sub.status === 'claimed' || sub.status === 'already') && !sub.skippedByLedger) progressed = true;
          }
        }
      }
      if (outcome?.result?.failed > 0) writeFailures += outcome.result.failed;
    };

    if (savedJobs.autoCheckin && this.running) {
      try { foldBatch(await this.activities.batch('checkin', saved)); } catch { writeFailures++; }
    }
    if (savedJobs.growthActivity && this.running) {
      try { foldBatch(await this.activities.batch('growthActivity', saved)); } catch { writeFailures++; }
    }
    if (savedJobs.growthRedeem && this.running) {
      try { foldBatch(await this.activities.batch('growth', saved)); } catch { writeFailures++; }
    }
    if (savedJobs.autoBenefits && this.running) {
      try { foldBatch(await this.activities.batch('benefits', saved)); } catch { writeFailures++; }
    }

    const isPersonal = (id) => {
      try { return !this.accounts.credential(id).credential.enterpriseId; } catch { return false; }
    };
    let hasPendingWriteTasks = false;
    for (const id of savedMembers) {
      if (savedJobs.autoCheckin && region === 'cn' && isPersonal(id) && !this.activities.isDoneToday('checkin', id)) {
        hasPendingWriteTasks = true;
      }
      if (savedJobs.growthActivity && !this.activities.isDoneToday('growthActivity', id)) {
        hasPendingWriteTasks = true;
      }
      if (savedJobs.growthRedeem && !this.activities.isDoneToday('growthRedeem', id)) {
        hasPendingWriteTasks = true;
      }
      if (savedJobs.autoBenefits && isPersonal(id) && (!this.activities.isDoneToday('compensation', id) || !this.activities.isDoneToday('gift', id))) {
        hasPendingWriteTasks = true;
      }
    }

    return {
      progressed,
      writeFailures,
      hasPendingWriteTasks,
      allWriteTasksDone: !hasPendingWriteTasks,
    };
  }
  priceSnapshot(id) {
    try { return resolvePrices(this.prices.get(id)); }
    catch { return { state: 'unknown', asOf: null, stale: true, models: [], lastError: 'prices-invalid' }; }
  }
  refreshPrices(id, supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    this.selectedAccount(entry, { forCatalog: true, accountId: id });
    return this.jobs.run('prices:' + id, async ({ signal, valid }) => {
      try {
        const { value, lease } = await this.authenticated(id, entry, (credential, activeSignal) => new WireApi(entry).prices(credential, activeSignal), signal);
        if (!valid() || this.accounts.credential(id).version !== lease.version) throw new WorkBuddyError('cancelled');
        this.prices.set(id, { ...value, state: 'known', asOf: new Date().toISOString(), stale: false, lastError: null });
        const write = this.priceWriting.catch(() => {}).then(() => writeAtomic(join(this.stateDir, 'catalog-prices.json'),
          JSON.stringify({ schemaVersion: 1, accounts: [...this.prices].map(([accountId, value]) => ({ accountId, ...value })) }, null, 2) + '\n', valid));
        this.priceWriting = write;
        try { await write; this.priceError = null; } catch (error) { if (!valid()) throw error; this.priceError = 'prices-not-persisted'; }
        return this.priceSnapshot(id);
      } catch (error) {
        if (valid() && this.prices.has(id)) this.prices.set(id, { ...this.prices.get(id), stale: true, lastError: error.kind ?? 'protocol' });
        throw error;
      }
    });
  }
  async refreshModels(entry = resolveEndpoint(this).entry, { publish = true, accountId } = {}) {
    if (!entry) throw new WorkBuddyError('configuration');
    const frozen = structuredClone(entry);
    const id = this.selectedAccount(frozen, { forCatalog: true, accountId });
    const operation = async ({ signal, valid }) => {
      const { value: catalog, lease, authentication } = await this.authenticated(id, frozen,
        (credential, activeSignal) => new WireApi(frozen).models(credential, activeSignal), signal);
      if (!valid() || this.accounts.credential(id).version !== lease.version) throw new WorkBuddyError('cancelled');
      const old = this.catalogs.get(id);
      const models = catalog.partial && old
        ? [...new Map([...old.models, ...catalog.models].map((model) => [model.id, model])).values()]
        : catalog.models;
      const nowIso = new Date().toISOString();
      const cached = {
        accountId: id, models, source: catalog.source, partial: catalog.partial,
        asOf: nowIso, persisted: true, authentication,
      };
      if (!publish) return { ...cached, persisted: false, preview: true };
      this.catalogs.set(id, cached);
      if (catalog.priceDoc) {
        this.prices.set(id, { ...catalog.priceDoc, state: 'known', asOf: nowIso, stale: false, lastError: null });
        const write = this.priceWriting.catch(() => {}).then(() => writeAtomic(join(this.stateDir, 'catalog-prices.json'),
          JSON.stringify({ schemaVersion: 1, accounts: [...this.prices].map(([accId, value]) => ({ accountId: accId, ...value })) }, null, 2) + '\n', valid));
        this.priceWriting = write;
        void write.catch(() => {});
      }
      for (const model of models) {
        if (this.cooldowns.get(id + '\0' + model.id)?.kind === 'model-unavailable') this.cooldowns.delete(id + '\0' + model.id);
      }
      this.catalogError = null;
      try {
        await this.persistCatalogs(valid);
      } catch (error) {
        if (!valid()) throw error;
        cached.persisted = false;
        this.catalogError = 'catalog-not-persisted';
      }
      return structuredClone(cached);
    };
    return publish ? this.jobs.run('models:' + id, operation) : this.run(operation);
  }
  persistCatalogs(valid) {
    const task = this.catalogWriting.catch(() => {}).then(() => writeAtomic(join(this.stateDir, 'catalog.json'),
      JSON.stringify({ schemaVersion: 1, accounts: [...this.catalogs.values()] }, null, 2) + '\n', valid));
    this.catalogWriting = task; return task;
  }
  async probeAccount(options = {}, supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    const accountId = this.selectedAccount(entry, { forCatalog: true, accountId: options.accountId });
    const modelId = options.modelId || entry.spec?.model;
    if (!modelId) throw new WorkBuddyError('configuration');
    const inputTokens = options.inputTokens ?? entry.options?.pool?.probeInputTokens;
    return this.jobs.run('probe:' + accountId + ':' + modelId, async ({ signal, valid }) => {
      const lease = this.accounts.credential(accountId);
      const wire = new WireApi(entry);
      const result = await wire.probeModel({ ...lease, accountId }, modelId, inputTokens, signal);
      if (!valid()) throw new WorkBuddyError('cancelled');
      if (result.ok) {
        let changed = false;
        for (const [key, value] of [...this.cooldowns]) {
          if ((key === accountId + '\0' + modelId || key === accountId + '\0*') &&
              ['quota', 'account-rate', 'soft-rate', 'model-unavailable', 'server', 'network'].includes(value?.kind)) {
            this.cooldowns.delete(key);
            changed = true;
          }
          if (key === '*\0' + modelId && value?.kind === 'model-busy') {
            this.cooldowns.delete(key);
            changed = true;
          }
        }
        if (changed) void this.persistPoolState(() => this.running).catch(() => {});
      } else if (result.kind) {
        this.noteCooldown(accountId, modelId, new WorkBuddyError(result.kind, result));
      }
      return { ok: result.ok, accountId, ...result };
    });
  }
  async refreshBusy(options = {}, supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    const region = entry.options?.region ?? 'cn';
    if (region !== 'cn') return { ok: true, region, levels: {}, skipped: true };
    const accountId = this.selectedAccount(entry, { forCatalog: true, accountId: options.accountId });
    const rawIds = Array.isArray(options.modelIds) && options.modelIds.length
      ? options.modelIds
      : [...new Set([
          ...(this.catalogs.get(accountId)?.models ?? []).map((m) => m.id),
          ...((entry.spec?.model ? [entry.spec.model] : [])),
        ])];
    if (!rawIds.length) return { ok: true, region, asOf: new Date().toISOString(), levels: {} };
    return this.jobs.run('busy:' + region, async ({ signal, valid }) => {
      const { value: levels } = await this.authenticated(accountId, entry,
        (credential, activeSignal) => new WireApi(entry).busy(credential, rawIds, activeSignal), signal);
      if (!valid()) throw new WorkBuddyError('cancelled');
      const asOf = new Date().toISOString();
      this.busyLevels = { ...this.busyLevels, ...levels };
      this.busyAsOf = asOf;
      for (const catalog of this.catalogs.values()) {
        for (const model of catalog.models) {
          if (Object.hasOwn(levels, model.id)) model.busyLevel = levels[model.id];
        }
      }
      return { ok: true, region, asOf, levels: { ...levels } };
    });
  }
  async startLogin(alias = '', supplied) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    alias = cleanAlias(alias, { fallback: '' });
    requireNativeHost();
    const facts = nativeFacts();
    if (!facts.canLogin) throw new WorkBuddyError('login-unavailable');
    if (['starting', 'waiting', 'importing'].includes(this.loginState.phase)) throw new WorkBuddyError('configuration');
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    const frozen = structuredClone(entry);
    this.loginController = new AbortController();
    const controller = this.loginController;
    const loginId = randomUUID();
    this.loginState = { phase: 'starting', loginId };
    const wire = new WireApi(frozen);
    let session;
    try {
      session = await this.run(async ({ signal, valid }) => {
        const created = await beginOAuth(wire, endpoints(frozen), signal);
        if (!valid()) throw new WorkBuddyError('cancelled');
        if (facts.main && facts.canOpenExternal) {
          await requireNativeHost().openExternal(created.verificationUri);
          if (!valid()) throw new WorkBuddyError('cancelled');
        }
        return created;
      }, controller.signal);
    } catch (error) {
      if (this.running && this.loginState.loginId === loginId) this.loginState = { phase: 'error', error: error.kind ?? 'configuration' };
      throw error;
    }
    this.loginState = {
      phase: 'waiting',
      loginId,
      verificationUri: session.verificationUri,
      expiresAtMs: session.expiresAt,
    };
    const task = this.run(async ({ signal, valid }) => {
      const credential = await pollOAuth(wire, session, signal);
      if (!valid()) throw new WorkBuddyError('cancelled');
      const account = await this.accounts.save({ ...credential, source: 'oauth' }, alias, valid);
      if (!valid()) throw new WorkBuddyError('cancelled');
      this.clearAccountAuthCooldowns(account.id);
      this.loginState = { phase: 'done', loginId, accountId: account.id, joinedPool: false };
      void this.refreshCredits(account.id, frozen).catch(() => {});
      void this.refreshModels(frozen, { accountId: account.id }).catch(() => {});
    }, controller.signal);
    void task.catch((error) => {
      if (!this.running || this.loginState.loginId !== loginId) return;
      this.loginState = {
        phase: controller.signal.aborted || !this.running ? 'cancelled' : 'error',
        loginId,
        error: error instanceof WorkBuddyError ? error.kind : 'protocol',
      };
    });
    return { ...this.loginState };
  }
  cancelLogin() {
    this.loginController?.abort();
    this.loginState = { phase: 'cancelled' };
    return { phase: 'cancelled' };
  }
  async scanDesktopImports(supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    return this.run(async ({ signal, valid }) => {
      const candidates = await this.desktopScanner({
        region: entry.options?.region ?? 'cn',
        accountStore: this.accounts,
        signal,
        valid,
      });
      if (!valid()) throw new WorkBuddyError('cancelled');
      this.importCandidates = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      return {
        ok: true,
        candidates: candidates.map(({ id, label, kind, region, nickname, uidMasked, expiresAtMs, encrypted, alreadyImportedHint }) => ({
          id, label, kind, region, nickname, uidMasked, expiresAtMs, encrypted, alreadyImportedHint,
        })),
      };
    });
  }
  async importDesktop(options = {}, supplied) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    const alias = cleanAlias(options.alias, { fallback: 'CodeBuddy 桌面账号' });
    requireNativeHost();
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    if (this.accounts.error) throw new WorkBuddyError('storage');
    const { entry } = resolveEndpoint(this, supplied);
    const candidate = this.importCandidates.get(options.candidateId);
    if (!entry || !candidate || candidate.region !== (entry.options?.region ?? 'cn')) throw new WorkBuddyError('configuration');
    if (['starting', 'waiting', 'importing'].includes(this.loginState.phase)) throw new WorkBuddyError('configuration');
    const controller = this.loginController = new AbortController(), operationId = randomUUID();
    this.loginState = { phase: 'importing', operationId };
    try {
      return await this.run(async ({ signal, valid }) => {
        const result = await this.desktopImporter(this.accounts, alias,
          { candidate, region: entry.options?.region ?? 'cn', entry: structuredClone(entry), signal, valid });
        if (!valid()) throw new WorkBuddyError('cancelled');
        this.clearAccountAuthCooldowns(result.account.id);
        this.loginState = { phase: 'done', accountId: result.account.id, joinedPool: false, imported: true };
        return { imported: true, accountId: result.account.id, alias: result.account.alias };
      }, controller.signal);
    } catch (error) {
      if (this.running && this.loginState.operationId === operationId) {
        this.loginState = { phase: controller.signal.aborted ? 'cancelled' : 'error', error: error.kind ?? 'protocol' };
      }
      throw error;
    }
  }
  async importAllDesktop(options = {}, supplied) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    requireNativeHost();
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    if (this.accounts.error) throw new WorkBuddyError('storage');
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    if (['starting', 'waiting', 'importing'].includes(this.loginState.phase)) throw new WorkBuddyError('configuration');
    const region = entry.options?.region ?? 'cn';
    const controller = this.loginController = new AbortController(), operationId = randomUUID();
    this.loginState = { phase: 'importing', operationId };
    try {
      return await this.run(async ({ signal, valid }) => {
        const candidates = options.useCached && this.importCandidates.size
          ? [...this.importCandidates.values()].filter((c) => c.region === region)
          : await this.desktopScanner({ region, accountStore: this.accounts, signal, valid });
        if (!valid()) throw new WorkBuddyError('cancelled');
        const result = await this.desktopAllImporter(this.accounts, candidates, {
          region, entry: structuredClone(entry), signal, valid,
        });
        if (!valid()) throw new WorkBuddyError('cancelled');
        for (const account of result.accounts ?? []) this.clearAccountAuthCooldowns(account.id);
        this.loginState = { phase: 'done', joinedPool: false, imported: true, count: result.accounts?.length ?? 0 };
        return { ok: true, ...result };
      }, controller.signal);
    } catch (error) {
      if (this.running && this.loginState.operationId === operationId) {
        this.loginState = { phase: controller.signal.aborted ? 'cancelled' : 'error', error: error.kind ?? 'protocol' };
      }
      throw error;
    }
  }
  async syncDesktop(options = {}, supplied) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    requireNativeHost();
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    if (this.accounts.error) throw new WorkBuddyError('storage');
    const { entry } = resolveEndpoint(this, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    const region = entry.options?.region ?? 'cn';
    return this.run(async ({ signal, valid }) => {
      const result = await this.desktopSyncer(this.accounts, {
        region,
        entry: structuredClone(entry),
        includeNew: options.includeNew === true,
        signal,
        valid,
      });
      if (!valid()) throw new WorkBuddyError('cancelled');
      if (result.updated > 0) {
        for (const row of this.accounts.rows) if (row.region === region) this.clearAccountAuthCooldowns(row.id);
      }
      return { ok: true, ...result };
    });
  }
  exportTransfer(supplied) {
    requireNativeHost();
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    const { entry } = resolveEndpoint(this, supplied);
    const region = entry?.options?.region ?? 'cn';
    const accounts = exportAccounts(this.accounts, { region });
    return { ok: true, region, accounts };
  }
  previewTransfer(input, supplied) {
    const { entry } = resolveEndpoint(this, supplied);
    const region = entry?.options?.region ?? 'cn';
    const raw = typeof input === 'string' ? input : input?.rawJson ?? input?.text ?? input?.data ?? input;
    return { ok: true, region, ...previewImport(raw, { region }) };
  }
  async importTransfer(input, supplied) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    requireNativeHost();
    if (!this.running || this.stopping) throw new WorkBuddyError('stopped');
    if (this.accounts.error) throw new WorkBuddyError('storage');
    const { entry } = resolveEndpoint(this, supplied);
    const region = entry?.options?.region ?? 'cn';
    const raw = typeof input === 'string' ? input : input?.rawJson ?? input?.text ?? input?.data ?? input;
    return this.run(async ({ valid }) => {
      const result = await applyImport(this.accounts, raw, { region, valid });
      for (const row of this.accounts.rows) if (row.region === region) this.clearAccountAuthCooldowns(row.id);
      return { ok: true, region, ...result };
    });
  }
  renameAccount({ accountId, alias } = {}) {
    if (this.accountResetting) throw new WorkBuddyError('cancelled');
    return this.run(({ valid }) => this.accounts.rename(accountId, alias, valid));
  }
  snapshot(entry, context = {}) {
    // Local config reads only: never scan credentials, contact upstream, write, or start timers.
    const resolved = resolveEndpoint(this, entry, context);
    entry = resolved.entry;
    if (this.running && entry) this.syncJobsConfig(entry);
    const available = entry ? this.availability(entry) : { ready: false, reason: resolved.configuration.reason };
    const facts = nativeFacts();
    const now = Date.now();
    const cooldowns = [...this.cooldowns.entries()]
      .filter(([, value]) => value?.blocked || value?.retryAt > now)
      .map(([key, value]) => {
        const sep = key.indexOf('\0');
        return {
          accountId: sep > 0 ? key.slice(0, sep) : '',
          modelId: sep > 0 ? key.slice(sep + 1) : '',
          kind: value.kind,
          blocked: value.blocked === true,
          retryAt: value.retryAt ?? null,
          retrySource: value.retrySource ?? null,
          scope: value.scope ?? null,
        };
      });
    return {
      endpoint: resolved.endpoint, configuration: resolved.configuration, deployment: resolved.deployment,
      runtimeId: this.runtimeId,
      availability: { state: !entry ? resolved.configuration.state : available.ready ? 'available' : 'unavailable',
        reason: available.reason ?? null },
      // Legacy ready means endpoint usability only, never deployment adoption or historical success.
      enabled: this.running, state: this.running ? 'running' : 'stopped', ready: available.ready,
      process: facts.process, lastModelId: this.lastModelId,
      native: { main: facts.main, encryptionAvailable: facts.encryption,
        canOpenExternal: facts.canOpenExternal, canLogin: facts.canLogin,
        loginMode: facts.loginMode,
        mode: facts.mode, originalMainTargetMet: facts.originalMainTargetMet, encryptionBackend: facts.encryptionBackend },
      generation: { state: this.lastSuccess ? 'success-observed' : 'no-success-observed', scope: 'current-runtime',
        lastSuccess: this.lastSuccess ? structuredClone(this.lastSuccess) : null },
      lastDiagnostic: this.lastDiagnostic ? structuredClone(this.lastDiagnostic) : null,
      selectionRevision: entry ? this.selectionRevision(entry) : null,
      inFlight: [...this.inFlight.values()].map((value) => ({ ...value })),
      lastSuccessfulAccountId: this.lastSuccessfulAccountId,
      nextCandidateAccountId: entry ? this.candidateAccounts(entry)[0] ?? null : null,
      attemptAudit: this.attemptAudit.slice(-30).map((item) => ({ ...item })),
      cooldowns, poolStateError: this.poolStateError ?? null,
      busyLevels: { ...this.busyLevels }, busyAsOf: this.busyAsOf,
      accounts: this.accounts.snapshot(), accountStoreError: this.accounts.error,
      login: { ...this.loginState }, lastError: this.lastError,
      catalogs: [...this.catalogs.values()].map((catalog) => ({ ...catalog, models: catalog.models.map((model) => ({ ...model })) })),
      catalogError: this.catalogError ?? null,
      jobs: this.jobs.snapshot(), healthError: this.healthError ?? null,
      activities: this.activities.snapshot(), queues: this.queues.snapshot(),
      prices: [...this.prices.keys()].map((accountId) => ({ accountId, ...this.priceSnapshot(accountId) })), priceError: this.priceError ?? null,
      sessionCredits: { hostModelAreaMounted: false, reason: '当前宿主没有会话模型区扩展挂载接口；不以全局最近账号冒充会话归属',
        sessions: [...this.sessionBindings].map(([sessionId, value]) => ({ sessionId, ...value, credits: this.creditSnapshot(value.accountId) })) },
    };
  }
  doctor(entry, context = {}) {
    const facts = nativeFacts();
    const snapshot = this.snapshot(entry, context);
    return { state: snapshot.state, endpoint: snapshot.endpoint, configuration: snapshot.configuration,
      availability: snapshot.availability, deployment: snapshot.deployment, generation: snapshot.generation, checks: [
      { key: 'process-mode', status: facts.encryption ? 'ok' : 'warn', detail: facts.mode },
      { key: 'main', status: facts.main ? 'ok' : 'warn', detail: facts.main ? '原 Electron main 目标已达成' : '原 Electron main 目标未达成；当前插件采用 ' + facts.mode + '，不改宿主' },
      { key: 'encryption', status: facts.encryption ? 'ok' : 'error', detail: facts.encryptionBackend },
      { key: 'mounted', status: this.running ? 'ok' : 'warn', detail: this.running ? 'World running' : 'World stopped; operations disabled' },
      { key: 'endpoint', status: snapshot.ready ? 'ok' : 'warn', detail: snapshot.availability.reason ?? '端点可用；不代表已成为主供应商' },
      { key: 'deployment', status: snapshot.deployment.state === 'active' ? 'ok' : 'warn', detail: snapshot.deployment.activeProvider ?? snapshot.deployment.reason },
      { key: 'accounts', status: this.accounts.error || (this.accounts.rows.length && !this.accounts.snapshot().some((row) => row.state === 'ready')) ? 'error' : this.accounts.rows.length ? 'ok' : 'warn',
        detail: this.accounts.error ?? (this.accounts.snapshot().map((row) => row.id + ': ' + row.state).join(', ') || 'No local account') },
      { key: 'windows-acl', status: 'unknown', detail: 'Private files inherit the endpoint directory ACL; no ACL repair is performed' },
      { key: 'live-auth', status: 'unknown', detail: 'Local credentials do not prove a successful online request' },
    ] };
  }
}
