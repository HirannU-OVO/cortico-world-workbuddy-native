import { WorkBuddyError } from './errors.js';
import { WireApi } from './wire.js';

export class QueueService {
  constructor(runtime) { this.runtime = runtime; this.entries = new Map(); }
  capture(id, context, report) {
    if (!context?.headers?.['X-Conversation-Request-ID']) return;
    this.entries.set(id, { context, value: { localRequestId: id, accountId: context.accountId, modelId: context.modelId,
      state: report?.state ?? 'unknown', position: report?.position ?? null, size: report?.size ?? null,
      asOf: new Date().toISOString(), lastError: null, nextAt: 0 }, expiresAt: Date.now() + 720000, lastReadAt: 0 });
    if (this.entries.size > 100) this.entries.delete(this.entries.keys().next().value);
  }
  available(row) {
    const saved = this.runtime.accounts.secrets.get(row.context.accountId);
    return Date.now() < row.expiresAt && !row.context.signal?.aborted && saved?.state === 'ready' && saved.version === row.context.version && !this.runtime.accounts.retiring.has(row.context.accountId);
  }
  view(row) { return { ...row.value, ...(!this.available(row) ? { state: 'expired', lastError: 'original-request-context-unavailable' } : {}) }; }
  snapshot() { return [...this.entries.values()].map((row) => this.view(row)); }
  refresh(id) {
    const row = this.entries.get(id);
    if (!row) throw new WorkBuddyError('queue-context-unavailable');
    if (this.runtime.jobs.pending.has('queue:' + id)) return this.runtime.jobs.pending.get('queue:' + id);
    if (!this.available(row) || Date.now() - row.lastReadAt < 15000) return Promise.resolve(this.view(row));
    return this.runtime.jobs.run('queue:' + id, async ({ signal, valid }) => {
      if (!this.available(row)) return this.view(row);
      row.lastReadAt = Date.now();
      try {
        const activeSignal = this.runtime.accountSignal(row.context.accountId, signal);
        const value = await this.runtime.readGate.run(() => new WireApi(row.context.entry).queueStatus(row.context, activeSignal), activeSignal);
        if (!valid() || !this.available(row)) throw new WorkBuddyError('cancelled');
        row.value = { ...row.value, ...value, asOf: new Date().toISOString(), lastError: null, nextAt: row.lastReadAt + 15000 };
        if (value.state === 'expired') row.expiresAt = 0;
        return this.view(row);
      } catch (error) {
        if (valid()) row.value = { ...row.value, lastError: error.kind ?? 'protocol', nextAt: error.detail?.retryAt ?? row.lastReadAt + 15000 };
        throw error;
      }
    });
  }
  removeAccount(id) { for (const [key, row] of this.entries) if (row.context.accountId === id) this.entries.delete(key); }
  dispose() { this.entries.clear(); }
}
