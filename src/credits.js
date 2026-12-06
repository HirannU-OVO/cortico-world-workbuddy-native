import { WorkBuddyError } from './errors.js';

export const AT_RISK_WINDOW_MS = 259_200_000; // 72 hours

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export function creditNumber(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
const instant = (value) => typeof value === 'number' && value > 1_000_000_000_000 ? value :
  typeof value === 'string' && value.trim() && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const precise = (row, key) => creditNumber(row[key + 'Precise'] ?? row[key]);
export function personalPage(data, page, pageSize) {
  const inner = data?.Response?.Data;
  if (!object(inner) || !Array.isArray(inner.Accounts)) throw new WorkBuddyError('protocol');
  const total = inner.TotalCount ?? inner.TotalRecords ?? inner.Total ?? data.Response.TotalCount;
  if (total !== undefined && (!Number.isInteger(Number(total)) || Number(total) < 0)) throw new WorkBuddyError('protocol');
  if (inner.PageNumber !== undefined && Number(inner.PageNumber) !== page) throw new WorkBuddyError('protocol');
  if (inner.Accounts.length > pageSize) throw new WorkBuddyError('protocol');
  return { rows: inner.Accounts, complete: total !== undefined ? (page - 1) * pageSize + inner.Accounts.length >= Number(total) : inner.Accounts.length < pageSize };
}
export function personalCredits(rows, { now = Date.now(), complete = true } = {}) {
  const packages = [];
  let subtotal = 0;
  let expiringSoon = 0;
  let nearestExpiryMs = null;
  let resettingSoon = 0;
  let nearestResetMs = null;
  for (const [index, row] of rows.entries()) {
    if (!object(row) || !Number.isInteger(row.CapacityType)) throw new WorkBuddyError('protocol');
    const monthly = row.CapacityType === 4;
    // The upstream's cycle balance, when supplied, is authoritative for both families.
    const key = row.CycleCapacityRemain !== undefined || row.CycleCapacityRemainPrecise !== undefined ? 'CycleCapacityRemain' : 'CapacityRemain';
    const balance = precise(row, key);
    if (balance === null) throw new WorkBuddyError('protocol');
    const remain = Math.max(0, balance), cycleEnd = instant(row.CycleEndTime);
    const expiresAt = monthly ? null : instant(row.ExpiredTime) ?? cycleEnd;
    if (!monthly && (remain === 0 || (expiresAt !== null && expiresAt <= now))) continue;
    subtotal += remain;
    if (!Number.isFinite(subtotal)) throw new WorkBuddyError('protocol');
    const resetsAtMs = monthly && cycleEnd !== null ? cycleEnd + 1000 : null;
    if (!monthly && expiresAt !== null) {
      if (nearestExpiryMs === null || expiresAt < nearestExpiryMs) nearestExpiryMs = expiresAt;
      if (expiresAt - now <= AT_RISK_WINDOW_MS) expiringSoon += remain;
    }
    if (monthly && remain > 0 && resetsAtMs !== null) {
      const untilReset = resetsAtMs - now;
      if (untilReset > 0 && untilReset <= AT_RISK_WINDOW_MS) {
        resettingSoon += remain;
        if (nearestResetMs === null || resetsAtMs < nearestResetMs) nearestResetMs = resetsAtMs;
      }
    }
    packages.push({ name: (monthly ? '月度积分包 ' : '一次性积分包 ') + (index + 1), remain,
      size: precise(row, 'CycleCapacitySize') ?? precise(row, 'CapacitySize'), monthly,
      expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
      resetsAt: resetsAtMs === null ? null : new Date(resetsAtMs).toISOString() });
  }
  const expiries = packages.filter((row) => row.remain > 0 && (row.expiresAt || row.resetsAt)).map((row) => row.expiresAt ?? row.resetsAt).sort();
  return { state: complete ? 'known' : 'partial', total: complete ? subtotal : null, knownSubtotal: subtotal,
    partial: !complete, packages, nextExpiryAt: expiries[0] ?? null, source: 'personal-paged',
    expiringSoon, nearestExpiryMs, resettingSoon, nearestResetMs };
}
export function enterpriseCredits(data) {
  const row = object(data?.Data) ? data.Data : data;
  const limit = creditNumber(row?.limitNum), spent = creditNumber(row?.credit);
  if (limit === null || spent === null || limit < 0 || spent < 0) throw new WorkBuddyError('protocol');
  const total = Math.max(0, limit - spent), reset = instant(row.cycleResetTime);
  return { state: 'known', total, knownSubtotal: total, partial: false, source: 'enterprise',
    packages: [{ name: '企业积分', remain: total, size: limit, monthly: true, expiresAt: null,
      resetsAt: reset === null ? null : new Date(reset).toISOString() }], nextExpiryAt: reset === null ? null : new Date(reset).toISOString(),
    expiringSoon: 0, nearestExpiryMs: null, resettingSoon: 0, nearestResetMs: null };
}
export const unknownCredits = () => ({ state: 'unknown', total: null, knownSubtotal: null, packages: [], partial: false,
  asOf: null, stale: true, lastError: null, nextExpiryAt: null,
  expiringSoon: 0, nearestExpiryMs: null, resettingSoon: 0, nearestResetMs: null });
