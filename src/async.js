import { WorkBuddyError } from './errors.js';

export class ConcurrencyGate {
  constructor(limit = 2) { this.limit = limit; this.active = 0; this.waiters = []; }
  async run(operation, signal) {
    if (signal?.aborted) throw new WorkBuddyError('cancelled');
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal };
      waiter.abort = () => { this.waiters = this.waiters.filter((item) => item !== waiter); reject(new WorkBuddyError('cancelled')); };
      if (this.active < this.limit) { this.active++; resolve(); }
      else { this.waiters.push(waiter); signal?.addEventListener('abort', waiter.abort, { once: true }); }
    });
    try { if (signal?.aborted) throw new WorkBuddyError('cancelled'); return await operation(); }
    finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) { next.signal?.removeEventListener('abort', next.abort); this.active++; next.resolve(); }
    }
  }
}

// PLAN-v3 §1.4: even a fixture or transport that ignores abort must not publish a late result.
export function abortable(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  if (signal.aborted) return Promise.reject(new WorkBuddyError('cancelled'));
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(new WorkBuddyError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'));
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then((value) => {
      if (signal.aborted) {
        void value?.body?.cancel?.().catch(() => {});
        return;
      }
      resolve(value);
    }, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export function delay(ms, signal) {
  if (signal?.aborted) return Promise.reject(new WorkBuddyError('cancelled'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); reject(new WorkBuddyError('cancelled')); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export function deadline(signal, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('WorkBuddy deadline', 'TimeoutError')), ms);
  return { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    dispose: () => clearTimeout(timer) };
}
