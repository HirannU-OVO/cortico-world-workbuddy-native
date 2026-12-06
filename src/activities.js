import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readSmall, writeAtomic } from './vault.js';
import { WorkBuddyError } from './errors.js';
import { WireApi } from './wire.js';
import { resolveEndpoint } from './endpoint.js';
import { creditNumber } from './credits.js';
import { progressState, daydoneState, emptyDaydone } from './state-shapes.js';
import { pickGrowthAcpModel, triggerGrowthActivityAcp } from './growth-acp.js';

export const localDayKey = (now = new Date()) => [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0'),
].join('-');

const LEDGER_KEY = {
  checkin: 'checkin',
  growth: 'growthRedeem',
  growthRedeem: 'growthRedeem',
  growthActivity: 'growthActivity',
  compensation: 'compensation',
  gift: 'gift',
};

export class Activities {
  constructor(runtime) {
    this.runtime = runtime;
    this.cache = new Map();
    this.progress = new Map();
    this.daydone = emptyDaydone(localDayKey());
    this.readBackoff = new Map();
    this.writing = Promise.resolve();
    this.error = null;
  }
  ensureDay(today = localDayKey()) {
    if (this.daydone.day !== today) this.daydone = emptyDaydone(today);
    return today;
  }
  ledgerKey(kind) {
    return LEDGER_KEY[kind] ?? null;
  }
  isDoneToday(kind, accountId) {
    this.ensureDay();
    const key = this.ledgerKey(kind);
    return Boolean(key && this.daydone[key]?.includes(accountId));
  }
  daydoneSnapshot() {
    this.ensureDay();
    return structuredClone(this.daydone);
  }
  async open() {
    try {
      const doc = JSON.parse((await readSmall(join(this.runtime.stateDir, 'daily-tasks.json'))).toString('utf8'));
      for (const row of progressState(doc)) this.progress.set(row.key, row);
      this.daydone = daydoneState(doc, localDayKey());
    } catch (error) {
      if (error.code !== 'ENOENT') this.error = 'daily-progress-unreadable';
    }
  }
  async persist(valid = () => this.runtime.running, required = false) {
    this.ensureDay();
    const payload = JSON.stringify({
      schemaVersion: 1,
      items: [...this.progress.values()],
      daydone: this.daydoneSnapshot(),
    }, null, 2) + '\n';
    const write = this.writing.catch(() => {}).then(() => writeAtomic(join(this.runtime.stateDir, 'daily-tasks.json'), payload, valid));
    this.writing = write;
    try { await write; this.error = null; return true; }
    catch (error) {
      this.error = 'daily-progress-not-persisted';
      if (required || !valid()) throw error;
      return false;
    }
  }
  async save(row, valid, required = false) {
    this.progress.set(row.key, row);
    if (this.progress.size > 2048) this.progress.delete(this.progress.keys().next().value);
    row.persisted = await this.persist(valid, required);
    return row;
  }
  async markDoneToday(kind, accountId, valid = () => this.runtime.running) {
    this.ensureDay();
    const key = this.ledgerKey(kind);
    if (!key || !accountId) return false;
    if (this.daydone[key].includes(accountId)) return true;
    this.daydone[key] = [...this.daydone[key], accountId];
    return this.persist(valid);
  }
  member(id, entry, valid) {
    const current = resolveEndpoint(this.runtime).entry;
    if (!valid() || !current?.options?.pool?.memberAccountIds?.includes(id) || this.runtime.accountResetting) {
      throw new WorkBuddyError('cancelled');
    }
    const account = this.runtime.accounts.rows.find((row) => row.id === id && row.region === (entry.options?.region ?? 'cn'));
    if (!account) throw new WorkBuddyError('configuration');
    return this.runtime.accounts.credential(id);
  }
  async readOne(id, entry, kind, signal) {
    const backoff = this.readBackoff.get(id + ':' + kind);
    if (backoff?.retryAt > Date.now()) throw new WorkBuddyError(backoff.kind, { retryAt: backoff.retryAt });
    try {
      const { value } = await this.runtime.authenticated(id, entry, (credential, activeSignal) => {
        const wire = new WireApi(entry);
        if (kind === 'checkin') return wire.checkin(credential, activeSignal);
        if (kind === 'growthActivity') return wire.growthToday(credential, activeSignal);
        if (kind === 'growth') {
          return wire.growth(credential, activeSignal).then(async (growth) => ({
            ...growth,
            today: await wire.growthToday(credential, activeSignal).catch(() => ({ state: 'unknown' })),
          }));
        }
        return wire.benefit(credential, kind, activeSignal);
      }, signal);
      return value;
    } catch (error) {
      if (error.detail?.retryAt) this.readBackoff.set(id + ':' + kind, { retryAt: error.detail.retryAt, kind: error.kind });
      throw error;
    }
  }
  refresh(id, supplied) {
    const { entry } = resolveEndpoint(this.runtime, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    this.runtime.selectedAccount(entry, { forCatalog: true, accountId: id });
    return this.runtime.jobs.run('activities:' + id, async ({ signal, valid }) => {
      const old = this.cache.get(id), value = { accountId: id, asOf: new Date().toISOString(), partial: false, nextAt: 0, lastError: null };
      for (const kind of ['checkin', 'growth', 'compensation', 'gift']) {
        try {
          const observed = await this.readOne(id, entry, kind, signal);
          value[kind] = { ...observed, asOf: value.asOf, stale: false, lastError: null };
          if (valid()) {
            if (kind === 'checkin' && observed.todayCheckedIn === true) await this.markDoneToday('checkin', id, valid);
            if (kind === 'growth' && observed.today?.active === true) await this.markDoneToday('growthActivity', id, valid);
            if ((kind === 'compensation' || kind === 'gift') && observed.claimed === true) await this.markDoneToday(kind, id, valid);
          }
        } catch (error) {
          if (!valid()) throw error;
          value.partial = true;
          value[kind] = { ...(old?.[kind] ?? { state: 'unknown' }), stale: true, lastError: error.kind ?? 'protocol' };
          const retryAt = error.detail?.retryAt ?? Date.now() + 30000;
          value.nextAt = value.nextAt ? Math.min(value.nextAt, retryAt) : retryAt;
          value.lastError = error.kind ?? 'protocol';
        }
      }
      if (!valid()) throw new WorkBuddyError('cancelled');
      this.cache.set(id, value);
      return structuredClone(value);
    });
  }
  async reconcileCreditsAfterClaim(id, entry) {
    this.runtime.invalidateCredits(id);
    try {
      const credits = await this.runtime.refreshCredits(id, entry);
      this.runtime.reconcileCredits?.(id, credits);
    } catch { /* Credit refresh after claim is best-effort. */ }
  }
  claim(id, kind, supplied, { force = false } = {}) {
    const { entry } = resolveEndpoint(this.runtime, supplied);
    if (!entry || !['checkin', 'growth', 'compensation', 'gift'].includes(kind) || this.error) throw new WorkBuddyError('configuration');
    if (!force && this.isDoneToday(kind, id)) {
      return Promise.resolve({
        accountId: id,
        kind,
        status: 'skipped',
        reason: '今日已完成',
        results: [{ accountId: id, kind, day: localDayKey(), status: 'already', skippedByLedger: true }],
      });
    }
    return this.runtime.jobs.run('claim:' + id + ':' + kind, async ({ signal, valid }) => {
      if (!force && this.isDoneToday(kind, id)) {
        return {
          accountId: id,
          kind,
          status: 'skipped',
          reason: '今日已完成',
          results: [{ accountId: id, kind, day: localDayKey(), status: 'already', skippedByLedger: true }],
        };
      }
      this.member(id, entry, valid);
      let status = await this.readOne(id, entry, kind, signal);
      const targets = kind === 'growth' ? status.tiers.filter((row) => row.state === 'available').map((row) => row.tier) : [''];
      if (kind === 'growth' && !targets.length) {
        const allSettled = status.state === 'known' && (this.isDoneToday('growthActivity', id) || status.today?.active === true ||
          status.tiers.every((row) => row.state === 'claimed'));
        if (allSettled) await this.markDoneToday('growthRedeem', id, valid);
        return { accountId: id, kind, status: 'skipped', reason: '没有上游明确标记 available 的奖励', results: [] };
      }
      const results = [];
      let lastVerification = null;
      for (const tier of targets) {
        if (kind === 'growth') {
          status = await this.readOne(id, entry, kind, signal);
          if (!status.tiers.some((row) => row.tier === tier && row.state === 'available')) {
            results.push({ accountId: id, kind, tier, status: 'skipped', reason: '发送前复核：此档位不再 available' });
            continue;
          }
        }
        const day = localDayKey(), cycle = kind === 'growth' ? status.cycle ?? 'unknown-cycle' : kind === 'checkin' ? day : 'campaign';
        const key = [id, kind, tier, cycle].join(':'), previous = this.progress.get(key);
        const base = {
          key, accountId: id, region: entry.options?.region ?? 'cn', day, kind, tier: tier || null,
          cycle, scopeSize: entry.options?.pool?.memberAccountIds?.length ?? 0, lastAttemptAt: new Date().toISOString(),
          lastSuccessAt: previous?.lastSuccessAt ?? null, nextAt: 0, lastError: null, creditGranted: null, energyGranted: null,
        };
        if (status.state === 'unsupported' || status.state === 'skipped') {
          results.push(await this.save({ ...base, status: status.state, reason: status.reason }, valid));
          continue;
        }
        if (kind === 'checkin' ? status.todayCheckedIn : kind !== 'growth' && status.claimed) {
          const saved = await this.save({ ...base, status: 'already', lastSuccessAt: new Date().toISOString() }, valid);
          await this.markDoneToday(kind, id, valid);
          results.push(saved);
          continue;
        }
        if (status.state !== 'known' || status.stale || (kind !== 'growth' && (!status.active || status.timeInvalid || (status.endsAt && Date.parse(status.endsAt) <= Date.now())))) {
          results.push(await this.save({ ...base, status: 'skipped', reason: '活动未开放、已结束或状态未知' }, valid));
          continue;
        }
        if (previous?.status === 'pending') {
          results.push({ ...previous, reason: '上次写入结果待核验；不会盲目重发' });
          continue;
        }
        if (kind === 'growth' && previous?.status === 'claimed') {
          results.push({ ...previous, status: status.cycle ? 'already' : 'unknown', reason: status.cycle ? '本周期已核实领取' : '上游未给周期，需核对新周期后再领取' });
          continue;
        }
        const record = { ...base, status: 'pending', clientToken: kind === 'growth' ? previous?.clientToken ?? randomUUID() : null };
        await this.save(record, valid, true); // Record the idempotency key BEFORE a mutating request.
        let sent = false;
        try {
          this.member(id, entry, valid);
          sent = true;
          const { value: answer } = await this.runtime.authenticated(id, entry, (credential, activeSignal) => {
            const wire = new WireApi(entry);
            return kind === 'checkin' ? wire.claimCheckin(credential, activeSignal)
              : kind === 'growth' ? wire.claimGrowth(credential, tier, record.clientToken, activeSignal)
              : wire.claimBenefit(credential, kind, activeSignal);
          }, signal);
          const verification = await this.readOne(id, entry, kind, signal);
          lastVerification = verification;
          const credit = creditNumber(answer.credit_granted ?? answer.credit);
          const energy = creditNumber(answer.energy_granted ?? answer.energy);
          const verified = kind === 'checkin' ? verification.todayCheckedIn === true
            : kind === 'growth' ? credit !== null || energy !== null || verification.tiers.some((row) => row.tier === tier && row.state === 'claimed')
            : verification.claimed === true;
          Object.assign(record, {
            status: verified ? 'claimed' : 'pending',
            creditGranted: credit,
            energyGranted: energy,
            lastSuccessAt: verified ? new Date().toISOString() : null,
          });
          const cached = this.cache.get(id);
          if (cached) cached[kind] = { ...verification, asOf: new Date().toISOString(), stale: false, lastError: null };
          if (verified) {
            if (kind !== 'growth') await this.markDoneToday(kind, id, valid);
            await this.reconcileCreditsAfterClaim(id, entry);
          } else {
            this.runtime.invalidateCredits(id);
          }
        } catch (error) {
          if (!valid()) { record.status = sent ? 'pending' : 'cancelled'; throw error; }
          Object.assign(record, {
            status: sent && ['network', 'timeout', 'server', 'protocol'].includes(error.kind) ? 'pending' : 'failed',
            lastError: error.kind ?? 'protocol',
            nextAt: error.detail?.retryAt ?? Date.now() + 30000,
          });
          if (record.status === 'pending') {
            try {
              const check = await this.readOne(id, entry, kind, signal);
              lastVerification = check;
              const verified = kind === 'checkin' ? check.todayCheckedIn === true
                : kind === 'growth' ? check.tiers.some((row) => row.tier === tier && row.state === 'claimed')
                : check.claimed === true;
              if (verified) {
                record.status = 'claimed';
                record.lastSuccessAt = new Date().toISOString();
                record.lastError = null;
                if (kind !== 'growth') await this.markDoneToday(kind, id, valid);
                await this.reconcileCreditsAfterClaim(id, entry);
              }
            } catch { /* Preserve pending when verification itself is unavailable. */ }
          }
          await this.save(record, valid);
          if (record.status === 'failed') throw error;
        }
        results.push(await this.save(record, valid));
      }
      if (kind === 'growth' && results.some((row) => row.status === 'claimed' || row.status === 'already')) {
        const remainingAvailable = lastVerification?.tiers?.some((row) => row.state === 'available') ?? false;
        if (!remainingAvailable && (this.isDoneToday('growthActivity', id) || lastVerification?.today?.active === true || results.every((row) => row.status !== 'failed'))) {
          await this.markDoneToday('growthRedeem', id, valid);
        }
      }
      return { accountId: id, kind, results };
    });
  }
  runGrowthActivity(id, supplied, { force = false } = {}) {
    const { entry } = resolveEndpoint(this.runtime, supplied);
    if (!entry || this.error) throw new WorkBuddyError('configuration');
    if (!force && this.isDoneToday('growthActivity', id)) {
      return Promise.resolve({ accountId: id, kind: 'growthActivity', status: 'skipped', reason: '今日已完成活跃激活' });
    }
    return this.runtime.jobs.run('growthActivity:' + id, async ({ signal, valid }) => {
      if (!force && this.isDoneToday('growthActivity', id)) {
        return { accountId: id, kind: 'growthActivity', status: 'skipped', reason: '今日已完成活跃激活' };
      }
      this.member(id, entry, valid);
      const day = localDayKey();
      const key = [id, 'growthActivity', '', day].join(':');
      const previous = this.progress.get(key);
      const model = pickGrowthAcpModel({
        models: this.runtime.catalogs.get(id)?.models ?? [],
        region: entry.options?.region ?? 'cn',
        preferredModel: entry.spec?.model,
      });
      const base = {
        key, accountId: id, region: entry.options?.region ?? 'cn', day, kind: 'growthActivity', tier: null,
        cycle: day, scopeSize: entry.options?.pool?.memberAccountIds?.length ?? 0,
        lastAttemptAt: new Date().toISOString(), lastSuccessAt: previous?.lastSuccessAt ?? null,
        nextAt: 0, lastError: null, creditGranted: null, energyGranted: null,
      };
      const { value: result } = await this.runtime.authenticated(id, entry, (credential, activeSignal) =>
        triggerGrowthActivityAcp({
          wire: new WireApi(entry),
          entry,
          credential,
          model,
          pause: this.runtime.pause,
          signal: activeSignal,
        }), signal);
      if (result.status === 'already-active' || result.status === 'activated') {
        const status = result.status === 'already-active' ? 'already' : 'claimed';
        const saved = await this.save({ ...base, status, lastSuccessAt: new Date().toISOString() }, valid);
        await this.markDoneToday('growthActivity', id, valid);
        const cached = this.cache.get(id);
        if (cached) {
          cached.growth = {
            ...(cached.growth ?? { state: 'unknown' }),
            today: { active: true, score: result.score ?? null, date: day },
          };
        }
        return {
          accountId: id,
          kind: 'growthActivity',
          status,
          score: result.score ?? null,
          conversationId: result.conversationId ?? null,
          persisted: saved.persisted,
        };
      }
      await this.save({ ...base, status: 'failed', lastError: 'protocol', nextAt: Date.now() + 30_000 }, valid);
      return { accountId: id, kind: 'growthActivity', status: 'failed', reason: result.reason };
    });
  }
  batch(rawKind, supplied, { force = false } = {}) {
    const kind = rawKind === 'growthRedeem' ? 'growth' : rawKind;
    const { entry } = resolveEndpoint(this.runtime, supplied);
    if (!entry) throw new WorkBuddyError('configuration');
    if (!['checkin', 'growth', 'growthActivity', 'benefits', 'compensation', 'gift'].includes(kind)) {
      throw new WorkBuddyError('configuration');
    }
    return this.runtime.jobs.run('batch:' + kind + (force ? ':force' : ''), async ({ signal, valid }) => {
      const ids = [...(entry.options?.pool?.memberAccountIds ?? [])];
      const results = [];
      let issued = 0;
      for (const id of ids) {
        if (kind === 'benefits') {
          try {
            const lease = this.member(id, entry, valid);
            if (lease.credential.enterpriseId) {
              results.push({ accountId: id, kind: 'benefits', status: 'skipped', reason: '企业账号不执行个人福利领取' });
              continue;
            }
            const compDone = !force && this.isDoneToday('compensation', id);
            const giftDone = !force && this.isDoneToday('gift', id);
            if (compDone && giftDone) {
              results.push({ accountId: id, kind: 'benefits', status: 'skipped', reason: '今日已完成' });
              continue;
            }
            if (issued > 0) await this.runtime.pause(400, signal);
            issued++;
            const compensation = await this.claim(id, 'compensation', entry, { force });
            const gift = await this.claim(id, 'gift', entry, { force });
            results.push({ accountId: id, kind: 'benefits', status: 'done', compensation, gift });
          } catch (error) {
            if (!valid()) throw error;
            results.push({ accountId: id, kind: 'benefits', status: 'failed', lastError: error.kind ?? 'protocol' });
          }
          continue;
        }
        if (!force && this.isDoneToday(kind, id)) {
          results.push({ accountId: id, kind, status: 'skipped', reason: '今日已完成' });
          continue;
        }
        if (issued > 0) await this.runtime.pause(400, signal);
        try {
          this.member(id, entry, valid);
          issued++;
          results.push(kind === 'growthActivity'
            ? await this.runGrowthActivity(id, entry, { force })
            : await this.claim(id, kind, entry, { force }));
        } catch (error) {
          if (!valid()) throw error;
          results.push({ accountId: id, kind, status: 'failed', lastError: error.kind ?? 'protocol' });
        }
      }
      const failed = results.filter((row) => row.status === 'failed' || row.results?.some?.((item) => item.status === 'failed')).length;
      return {
        ok: failed === 0,
        result: { kind, scopeSize: ids.length, failed, results },
        ...(failed ? { error: { message: '批次部分失败；请查看逐项进度。' } } : {}),
      };
    });
  }
  snapshot() {
    const day = localDayKey();
    return {
      error: this.error,
      daydone: this.daydoneSnapshot(),
      accounts: [...this.cache.values()].map((row) => structuredClone(row)),
      progress: [...this.progress.values()].map(({ clientToken: _clientToken, ...row }) => ({
        ...row,
        ...(row.kind === 'checkin' && row.day !== day ? { status: 'stale', reason: '本地日历已换日，需重新读取状态' } : {}),
      })),
    };
  }
}
