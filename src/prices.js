import { WorkBuddyError } from './errors.js';

export function parseMultiplier(value, bare = false) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+credits?$/i, '');
  const match = /^(?:x\s*(\d*\.?\d+)|(\d*\.?\d+)\s*x)$/i.exec(text);
  const number = match ? Number(match[1] ?? match[2]) : bare && /^\d*\.?\d+$/.test(text) ? Number(text) : NaN;
  return Number.isFinite(number) && number >= 0 ? number : null;
}
const clock = (value) => {
  const match = typeof value === 'string' && /^(\d{1,2}):(\d{2})$/.exec(value);
  return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? Number(match[1]) * 60 + Number(match[2]) : null;
};
function localParts(now, zone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)).map((part) => [part.type, part.value]));
  return { day: parts.year + '-' + parts.month + '-' + parts.day, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
function bound(value, now, zone, end) {
  if (value === undefined) return true;
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const at = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value || !zone) return null;
    const today = localParts(now, zone).day;
    return end ? today <= value : today >= value; // Date-only end includes its last local calendar day.
  }
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? end ? now < at : now >= at : null;
}
export function promotionState(promo, now = Date.now()) {
  const schedule = promo.schedule;
  if (!schedule) return 'active';
  if (schedule.invalid) return 'unknown';
  try {
    const zone = schedule.timezone;
    if (zone) localParts(now, zone); // Invalid zones remain unknown, never UTC fallback.
    const start = bound(schedule.validFrom, now, zone, false), end = bound(schedule.validUntil, now, zone, true);
    if (start === null || end === null) return 'unknown';
    if (!start || !end) return 'inactive';
    if (schedule.daily !== undefined) {
      if (!Array.isArray(schedule.daily) || !zone) return 'unknown';
      if (!schedule.daily.length) return 'active';
      const windows = schedule.daily.map((row) => ({ start: clock(row?.start), end: clock(row?.end) }));
      if (windows.some((row) => row.start === null || row.end === null)) return 'unknown';
      const minutes = localParts(now, zone).minutes;
      return windows.some(({ start, end }) => end > start ? minutes >= start && minutes < end : minutes >= start || minutes < end) ? 'active' : 'inactive';
    }
    return 'active';
  } catch { return 'unknown'; }
}
export function parsePriceDocument(data) {
  if (!Array.isArray(data?.models)) throw new WorkBuddyError('protocol');
  const promos = [];
  for (const [source, values] of [['promotion', data.modelPromotions], ['tier', data.modelTiers]]) {
    for (const raw of Array.isArray(values) ? values.slice(0, 256) : []) {
      if (!raw || raw.enabled === false || !Array.isArray(raw.modelIds) || typeof raw.badge?.label !== 'string') continue;
      const schedule = raw.schedule;
      promos.push({ id: typeof raw.id === 'string' ? raw.id.slice(0, 128) : 'unnamed-' + promos.length, source,
        label: raw.badge.label.slice(0, 80), display: raw.badge.display === 'activeOnly' ? 'activeOnly' : 'standing',
        modelIds: raw.modelIds.filter((id) => typeof id === 'string').slice(0, 256), priority: Number.isFinite(raw.priority) ? raw.priority : 0,
        ...(schedule !== undefined && (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) ? { schedule: { invalid: true } } :
          schedule && typeof schedule === 'object' ? { schedule: { timezone: schedule.timezone, validFrom: schedule.validFrom,
          validUntil: schedule.validUntil, ...(Object.hasOwn(schedule, 'daily') ? { daily: Array.isArray(schedule.daily)
            ? schedule.daily.map((row) => ({ start: row?.start, end: row?.end })) : null } : {}) } } : {}),
        discount: { multiplier: parseMultiplier(raw.discount?.discountedCredits, true),
          factor: Number.isFinite(raw.discount?.factor) && raw.discount.factor >= 0 ? raw.discount.factor : null,
          mode: ['replace', 'strikethrough'].includes(raw.discount?.displayMode) ? raw.discount.displayMode : null } });
    }
  }
  return { source: 'app-config', models: data.models.filter((row) => typeof row?.id === 'string' && row.disabled !== true).map((row) => ({
    id: row.id, baseMultiplier: Number.isFinite(row.creditMultiplier) && row.creditMultiplier >= 0 ? row.creditMultiplier : parseMultiplier(row.credits),
    promos: promos.filter((promo) => promo.modelIds.includes(row.id)).sort((a, b) => b.priority - a.priority) })) };
}
export function resolvePrices(cache, now = Date.now()) {
  if (!cache) return { state: 'unknown', asOf: null, stale: true, models: [] };
  return { ...cache, stale: cache.stale || !cache.asOf || now - Date.parse(cache.asOf) >= 21600000,
    models: cache.models.map((model) => {
      const promos = model.promos.map((promo) => ({ ...promo, state: promotionState(promo, now) }));
      const discount = promos.find((promo) => promo.source === 'promotion' && promo.state === 'active' && promo.discount.mode &&
        (promo.discount.multiplier !== null || (promo.discount.factor !== null && model.baseMultiplier !== null)));
      return { id: model.id, baseMultiplier: model.baseMultiplier,
        effectiveMultiplier: discount ? discount.discount.multiplier ?? model.baseMultiplier * discount.discount.factor : model.baseMultiplier,
        promoId: discount?.id ?? null, promos: promos.map(({ id, label, state, source, display }) => ({ id, label, state, source, display })) };
    }) };
}
