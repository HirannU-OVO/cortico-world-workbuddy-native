import { WorkBuddyError } from './errors.js';

export const JOB_KEYS = Object.freeze(['readOnly', 'autoCheckin', 'growthActivity', 'growthRedeem', 'autoBenefits']);
export const JOB_BACKOFF_MS = Object.freeze([30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000]);
export const IDLE_HEARTBEAT_MS = 1_800_000;
export const READONLY_HEARTBEAT_MS = 300_000;

export function normalizeJobOptions(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const key of JOB_KEYS) out[key] = src[key] === true;
  if (src.growthRedeem === undefined && src.autoDailyClaims === true) out.growthRedeem = true;
  return out;
}

/** One endpoint scheduler/singleflight. Snapshots never run, repair or schedule jobs. */
export class RuntimeJobs {
  constructor(runtime) {
    this.runtime = runtime;
    this.pending = new Map();
    this.states = new Map();
    this.timer = null;
    this.enabled = false;
    this.nextRunAt = 0;
    this.options = normalizeJobOptions();
    this.writeFailures = 0;
    this.followUpMs = null;
    this.ticking = false;
  }
  run(key, operation) {
    if (this.pending.has(key)) return this.pending.get(key);
    const old = this.states.get(key), now = Date.now(), epoch = this.runtime.epoch;
    if (old?.nextAt > now) return Promise.reject(new WorkBuddyError(old.lastError ?? 'soft-rate', { retryAt: old.nextAt }));
    const state = {
      key, state: 'running', lastAttemptAt: new Date(now).toISOString(),
      lastSuccessAt: old?.lastSuccessAt ?? null, failures: old?.failures ?? 0, nextAt: 0, lastError: null,
    };
    this.states.set(key, state);
    const task = this.runtime.run(operation).then((value) => {
      if (this.runtime.running && this.runtime.epoch === epoch) {
        Object.assign(state, value?.partial || value?.ok === false
          ? { state: 'partial', failures: state.failures + 1, nextAt: value.nextAt || Date.now() + 30_000, lastError: value.lastError ?? 'protocol' }
          : { state: 'success', lastSuccessAt: new Date().toISOString(), failures: 0, nextAt: 0, lastError: null });
      }
      return value;
    }, (error) => {
      if (this.runtime.running && this.runtime.epoch === epoch) {
        const failures = state.failures + 1;
        Object.assign(state, {
          state: error.kind === 'cancelled' ? 'cancelled' : 'failed',
          failures,
          lastError: error.kind ?? 'protocol',
          nextAt: error.detail?.retryAt ?? Date.now() + JOB_BACKOFF_MS[Math.min(failures - 1, JOB_BACKOFF_MS.length - 1)],
        });
      }
      throw error;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
  configure(entry) {
    const options = normalizeJobOptions(entry?.options?.jobs);
    const enabled = JOB_KEYS.some((key) => options[key] === true);
    this.dispose();
    this.options = options;
    this.enabled = enabled;
    this.writeFailures = 0;
    if (this.enabled && this.runtime.running) this.schedule(0);
  }
  computeNextDelay(outcome = {}, now = Date.now()) {
    const writeEnabled = ['autoCheckin', 'growthActivity', 'growthRedeem', 'autoBenefits'].some((key) => this.options[key] === true);
    if (outcome.progressed === true) this.writeFailures = 0;
    else if (outcome.writeFailures > 0) this.writeFailures = Math.min(JOB_BACKOFF_MS.length, this.writeFailures + 1);
    else if (outcome.allWriteTasksDone === true || outcome.hasPendingWriteTasks === false) this.writeFailures = 0;

    let writeDelay = Infinity;
    if (writeEnabled) {
      if (outcome.allWriteTasksDone === true || outcome.hasPendingWriteTasks === false) {
        writeDelay = IDLE_HEARTBEAT_MS;
      } else if (this.writeFailures > 0) {
        writeDelay = JOB_BACKOFF_MS[Math.min(this.writeFailures - 1, JOB_BACKOFF_MS.length - 1)];
      } else {
        writeDelay = JOB_BACKOFF_MS[0];
      }
    }

    let readDelay = Infinity;
    if (this.options.readOnly === true) {
      readDelay = READONLY_HEARTBEAT_MS;
      const backoffs = [...this.states.values()].map((row) => row.nextAt - now).filter((wait) => wait > 0);
      if (backoffs.length) readDelay = Math.min(readDelay, ...backoffs);
    }

    const chosen = Math.min(writeDelay, readDelay, this.followUpMs ?? Infinity);
    return Math.max(1000, Number.isFinite(chosen) ? chosen : IDLE_HEARTBEAT_MS);
  }
  schedule(ms = IDLE_HEARTBEAT_MS) {
    if (!this.enabled || !this.runtime.running) return;
    if (this.ticking) { this.followUpMs = Math.min(this.followUpMs ?? Infinity, ms); return; }
    if (this.timer && this.nextRunAt <= Date.now() + ms) return;
    clearTimeout(this.timer);
    this.nextRunAt = Date.now() + ms;
    this.timer = setTimeout(async () => {
      this.timer = null;
      this.nextRunAt = 0;
      this.ticking = true;
      let outcome;
      try { outcome = await this.runtime.refreshReadOnlyJobs(); }
      catch { outcome = { writeFailures: 1, hasPendingWriteTasks: true }; }
      finally {
        const next = this.computeNextDelay(outcome ?? {});
        this.followUpMs = null;
        this.ticking = false;
        if (this.enabled && this.runtime.running) this.schedule(next);
      }
    }, ms);
    this.timer.unref?.();
  }
  dispose() {
    clearTimeout(this.timer);
    this.timer = null;
    this.enabled = false;
    this.nextRunAt = 0;
    this.followUpMs = null;
    for (const state of this.states.values()) if (state.state === 'running') state.state = 'cancelled';
  }
  snapshot() {
    return {
      implemented: true,
      enabled: this.enabled,
      options: { ...this.options },
      intervalMs: this.options.readOnly ? READONLY_HEARTBEAT_MS : IDLE_HEARTBEAT_MS,
      writeFailures: this.writeFailures,
      nextRunAt: this.nextRunAt || null,
      pending: [...this.pending.keys()],
      states: [...this.states.values()].map((row) => ({ ...row })),
    };
  }
}
