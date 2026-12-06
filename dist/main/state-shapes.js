import { isAccountId } from './vault.js';
import { safeErrorKind } from './errors.js';

export const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const check = (value) => { if (!value) throw new Error('Invalid persisted state shape'); };
const text = (value, max = 256) => typeof value === 'string' && value.length <= max && !/[\x00-\x1f]/.test(value);
const time = (value) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const dayKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
const number = (value) => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
const errorKind = (value) => value == null ? null : safeErrorKind(value);
const DAYDONE_KEYS = ['checkin', 'growthActivity', 'growthRedeem', 'compensation', 'gift'];
const BUSY_LEVELS = new Set(['idle', 'normal', 'busy', 'congested', 'unavailable', 'unknown']);

function items(doc, key, limit = 64) {
  check(record(doc) && doc.schemaVersion === 1 && Array.isArray(doc[key]) && doc[key].length <= limit);
  return doc[key];
}

export function catalogState(doc, ids) {
  return items(doc, 'accounts').map((row) => {
    check(record(row) && isAccountId(row.accountId) && Array.isArray(row.models) && row.models.length <= 2048);
    const models = row.models.map((model) => {
      check(record(model) && text(model.id) && model.id.length > 0);
      const out = { id: model.id, inputImages: model.inputImages === true };
      for (const key of ['displayName', 'baseName', 'promoLabel', 'promoValidUntil']) {
        if (model[key] !== undefined && model[key] !== null) { check(text(model[key])); out[key] = model[key]; }
        else if (model[key] === null && key !== 'displayName') out[key] = null;
      }
      for (const key of ['contextWindow', 'maxOutputTokens']) if (model[key] !== undefined) {
        check(Number.isSafeInteger(model[key]) && model[key] > 0); out[key] = model[key];
      }
      for (const key of ['supportsToolCall', 'isFree', 'isTimedFree', 'reasoning']) {
        if (model[key] !== undefined) { check(typeof model[key] === 'boolean'); out[key] = model[key]; }
      }
      for (const key of ['creditMultiplier', 'baseMultiplier', 'effectiveMultiplier']) {
        if (model[key] !== undefined) { check(number(model[key])); out[key] = model[key]; }
      }
      if (model.promoDaily !== undefined) {
        if (model.promoDaily === null) out.promoDaily = null;
        else {
          check(Array.isArray(model.promoDaily) && model.promoDaily.length <= 32);
          out.promoDaily = model.promoDaily.map((slot) => {
            check(record(slot));
            return { start: text(slot.start, 5) ? slot.start : null, end: text(slot.end, 5) ? slot.end : null };
          });
        }
      }
      if (model.busyLevel !== undefined) {
        check(typeof model.busyLevel === 'string' && BUSY_LEVELS.has(model.busyLevel));
        out.busyLevel = model.busyLevel;
      }
      return out;
    });
    check(new Set(models.map((model) => model.id)).size === models.length);
    check(row.asOf == null || time(row.asOf));
    return { accountId: row.accountId, models, asOf: row.asOf ?? null, partial: row.partial === true,
      source: ['app', 'legacy', 'cli'].includes(row.source) ? row.source : 'cache', persisted: row.persisted !== false };
  }).filter((row) => ids.has(row.accountId));
}

export function healthState(doc, ids) {
  return items(doc, 'credits').map((row) => {
    check(record(row) && isAccountId(row.accountId) && ['known', 'partial', 'unknown'].includes(row.state) &&
      number(row.total) && (row.state !== 'known' || typeof row.total === 'number') && number(row.knownSubtotal ?? null) && time(row.asOf ?? null) && Array.isArray(row.packages) && row.packages.length <= 5000);
    const packages = row.packages.map((value) => {
      check(record(value) && text(value.name, 80) && number(value.remain) && value.remain !== null && number(value.size ?? null) &&
        typeof value.monthly === 'boolean' && time(value.expiresAt ?? null) && time(value.resetsAt ?? null));
      return { name: value.name, remain: value.remain, size: value.size ?? null, monthly: value.monthly,
        expiresAt: value.expiresAt ?? null, resetsAt: value.resetsAt ?? null };
    });
    const out = { accountId: row.accountId, state: row.state, total: row.total, knownSubtotal: row.knownSubtotal ?? null,
      packages, asOf: row.asOf ?? null, stale: true, partial: row.partial === true, nextExpiryAt: time(row.nextExpiryAt ?? null) ? row.nextExpiryAt ?? null : null,
      source: ['personal-paged', 'enterprise'].includes(row.source) ? row.source : 'cache', lastError: errorKind(row.lastError) };
    for (const key of ['expiringSoon', 'nearestExpiryMs', 'resettingSoon', 'nearestResetMs']) {
      if (row[key] !== undefined) { check(number(row[key])); out[key] = row[key]; }
    }
    return out;
  }).filter((row) => ids.has(row.accountId));
}

export function priceState(doc, ids) {
  return items(doc, 'accounts').map((row) => {
    check(record(row) && isAccountId(row.accountId) && Array.isArray(row.models) && row.models.length <= 2048 && time(row.asOf ?? null));
    const models = row.models.map((model) => {
      check(record(model) && text(model.id) && number(model.baseMultiplier) && Array.isArray(model.promos) && model.promos.length <= 256);
      const promos = model.promos.map((promo) => {
        check(record(promo) && text(promo.id, 128) && text(promo.label, 80) && ['tier', 'promotion'].includes(promo.source) &&
          record(promo.discount) && number(promo.discount.multiplier) && number(promo.discount.factor));
        let schedule;
        if (promo.schedule !== undefined) {
          const raw = promo.schedule; check(record(raw));
          schedule = { ...(typeof raw.timezone === 'string' ? { timezone: raw.timezone.slice(0, 80) } : {}),
            ...(raw.invalid ? { invalid: true } : {}) };
          for (const key of ['validFrom', 'validUntil']) if (raw[key] !== undefined) { check(text(raw[key], 80)); schedule[key] = raw[key]; }
          if (raw.daily !== undefined) schedule.daily = Array.isArray(raw.daily) ? raw.daily.map((value) => {
            check(record(value)); return { start: text(value.start, 5) ? value.start : null, end: text(value.end, 5) ? value.end : null };
          }) : null;
        }
        return { id: promo.id, label: promo.label, source: promo.source, priority: Number.isFinite(promo.priority) ? promo.priority : 0,
          display: promo.display === 'activeOnly' ? 'activeOnly' : 'standing', ...(schedule ? { schedule } : {}),
          discount: { multiplier: promo.discount.multiplier, factor: promo.discount.factor,
            mode: ['replace', 'strikethrough'].includes(promo.discount.mode) ? promo.discount.mode : null } };
      });
      return { id: model.id, baseMultiplier: model.baseMultiplier, promos };
    });
    return { accountId: row.accountId, models, state: 'known', source: 'app-config', asOf: row.asOf ?? null, stale: true, lastError: errorKind(row.lastError) };
  }).filter((row) => ids.has(row.accountId));
}

export function progressState(doc) {
  return items(doc, 'items', 2048).map((row) => {
    check(record(row) && isAccountId(row.accountId) && ['cn', 'global'].includes(row.region) && text(row.key, 512) &&
      ['checkin', 'growth', 'growthActivity', 'compensation', 'gift'].includes(row.kind) &&
      ['pending', 'claimed', 'already', 'skipped', 'unsupported', 'failed', 'cancelled', 'unknown', 'stale'].includes(row.status) &&
      dayKey(row.day) && time(row.lastAttemptAt) && time(row.lastSuccessAt ?? null) &&
      text(row.cycle, 80) && (row.tier === null || ['7d', '14d', '28d'].includes(row.tier)) && number(row.nextAt) &&
      number(row.creditGranted ?? null) && number(row.energyGranted ?? null) && (row.clientToken == null || isAccountId(row.clientToken)));
    check(row.key === [row.accountId, row.kind, row.tier ?? '', row.cycle].join(':'));
    return { key: row.key, accountId: row.accountId, region: row.region, day: row.day, kind: row.kind, tier: row.tier, cycle: row.cycle,
      status: row.status, clientToken: row.clientToken ?? null, lastAttemptAt: row.lastAttemptAt, lastSuccessAt: row.lastSuccessAt ?? null,
      nextAt: row.nextAt, lastError: errorKind(row.lastError), creditGranted: row.creditGranted ?? null, energyGranted: row.energyGranted ?? null,
      scopeSize: Number.isInteger(row.scopeSize) && row.scopeSize >= 0 && row.scopeSize <= 64 ? row.scopeSize : 0,
      persisted: true };
  });
}

export function emptyDaydone(day) {
  return { day, checkin: [], growthActivity: [], growthRedeem: [], compensation: [], gift: [] };
}

export function daydoneState(doc, today) {
  check(record(doc) && doc.schemaVersion === 1);
  if (doc.daydone === undefined) return emptyDaydone(today);
  const dd = doc.daydone;
  check(record(dd) && dayKey(dd.day));
  const out = emptyDaydone(today);
  if (dd.day !== today) return out;
  for (const key of DAYDONE_KEYS) {
    const list = dd[key] ?? [];
    check(Array.isArray(list) && list.length <= 64 && list.every((id) => isAccountId(id)));
    out[key] = [...new Set(list)];
  }
  return out;
}

export function poolState(doc, ids, now = Date.now()) {
  const rows = items(doc, 'cooldowns', 4096);
  const result = [];
  for (const row of rows) {
    check(record(row) && typeof row.key === 'string' && row.key.length <= 320);
    const sep = row.key.indexOf('\0');
    check(sep > 0 && row.key.indexOf('\0', sep + 1) === -1);
    const accountId = row.key.slice(0, sep);
    const modelId = row.key.slice(sep + 1);
    check((accountId === '*' || isAccountId(accountId)) && text(modelId) && modelId.length > 0);
    const kind = safeErrorKind(row.kind);
    const blocked = row.blocked === true;
    const retryAt = row.retryAt == null ? null : (number(row.retryAt) ? row.retryAt : null);
    check(row.retryAt == null || retryAt !== null);
    if (accountId !== '*' && !ids.has(accountId)) continue;
    if (now !== null && !blocked && !(retryAt > now)) continue;
    const out = {
      key: row.key,
      accountId,
      modelId,
      kind,
      ...(blocked ? { blocked: true } : {}),
      ...(retryAt !== null ? { retryAt } : {}),
      ...(text(row.retrySource, 64) ? { retrySource: row.retrySource } : {}),
      ...(Number.isInteger(row.status) && row.status >= 0 ? { status: row.status } : {}),
      ...(Number.isInteger(row.code) ? { code: row.code } : {}),
      ...(text(row.scope, 32) ? { scope: row.scope } : {}),
      ...(time(row.updatedAt ?? null) && row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    };
    result.push(out);
  }
  return result;
}
