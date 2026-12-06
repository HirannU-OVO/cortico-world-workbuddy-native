export const MANUAL_FAILURE = Object.freeze({ quota: 'auto', accountRate: 'auto', softRate: 'auto',
  authInvalid: 'stop', modelUnavailable: 'stop', modelBusy: 'stop' });

export function modelPriorityChain(entry) {
  const chain = [];
  const seen = new Set();
  for (const candidate of [entry?.spec?.model, ...(Array.isArray(entry?.options?.fallbackModels) ? entry.options.fallbackModels : [])]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    chain.push(trimmed);
  }
  return chain;
}
const policyKeys = { quota: 'quota', 'account-rate': 'accountRate', 'soft-rate': 'softRate',
  'auth-invalid': 'authInvalid', 'model-unavailable': 'modelUnavailable', 'model-busy': 'modelBusy' };
const AUTO_FAILOVER_KINDS = new Set([
  'quota', 'account-rate', 'soft-rate', 'auth-invalid', 'account-restricted',
  'model-unavailable', 'gateway-auth', 'server', 'network', 'timeout',
]);
const AT_RISK_WINDOW_MS = 259_200_000;

export function failurePolicy(pool, kind) {
  if (pool?.mode === 'auto') return AUTO_FAILOVER_KINDS.has(kind) ? 'auto' : 'stop';
  const key = policyKeys[kind];
  return key ? pool?.manualFailure?.[key] ?? MANUAL_FAILURE[key] : 'stop';
}

function atRiskOf(row, credits, now, isAuto) {
  const fresh = credits?.state === 'known' && !credits?.stale && Number.isFinite(credits?.total);
  if (!fresh) return { amount: 0, deadline: Infinity, total: 0 };

  let expiringSoon = 0;
  let nearestExpiryMs = Infinity;
  if (typeof credits.expiringSoon === 'number') {
    expiringSoon = Math.max(0, credits.expiringSoon);
    if (expiringSoon > 0 && Number.isFinite(credits.nearestExpiryMs) && credits.nearestExpiryMs > now) {
      nearestExpiryMs = credits.nearestExpiryMs;
    }
  } else if (Array.isArray(credits.packages)) {
    for (const pack of credits.packages) {
      if (pack.monthly || !Number.isFinite(pack.remain) || pack.remain <= 0 || !pack.expiresAt) continue;
      const ms = Date.parse(pack.expiresAt);
      if (Number.isFinite(ms) && ms > now && ms - now <= AT_RISK_WINDOW_MS) {
        expiringSoon += pack.remain;
        if (ms < nearestExpiryMs) nearestExpiryMs = ms;
      }
    }
  } else if (credits.nextExpiryAt) {
    const ms = Date.parse(credits.nextExpiryAt);
    if (Number.isFinite(ms) && ms > now && ms - now <= AT_RISK_WINDOW_MS && credits.total > 0) {
      expiringSoon = credits.total;
      nearestExpiryMs = ms;
    }
  }

  let resettingSoon = 0;
  let nearestResetMs = Infinity;
  const isEnterprise = row.enterprise === true || Boolean(row.enterpriseId) || credits.source === 'enterprise';
  if (isAuto && !isEnterprise) {
    if (typeof credits.resettingSoon === 'number') {
      resettingSoon = Math.max(0, credits.resettingSoon);
      if (resettingSoon > 0 && Number.isFinite(credits.nearestResetMs) && credits.nearestResetMs > now) {
        nearestResetMs = credits.nearestResetMs;
      }
    } else if (Array.isArray(credits.packages)) {
      for (const pack of credits.packages) {
        if (!pack.monthly || !Number.isFinite(pack.remain) || pack.remain <= 0 || !pack.resetsAt) continue;
        const ms = Date.parse(pack.resetsAt);
        if (Number.isFinite(ms) && ms > now && ms - now <= AT_RISK_WINDOW_MS) {
          resettingSoon += pack.remain;
          if (ms < nearestResetMs) nearestResetMs = ms;
        }
      }
    }
  }

  const amount = expiringSoon + resettingSoon;
  const deadline = amount > 0 ? Math.min(nearestExpiryMs, nearestResetMs) : Infinity;
  return { amount, deadline, total: credits.total };
}

/** Pure deterministic selection; health observations never rewrite the operator's pool. */
export function rankAccounts(rows, { pool, region = 'cn', model, forCatalog = false, catalogs = new Map(),
  health = new Map(), cooldowns = new Map(), now = Date.now(), lastSuccessfulAccountId, exclude = [], orderAccountIds } = {}) {
  const members = pool?.memberAccountIds ?? [], omitted = new Set(exclude);
  const active = (value) => value && (value.blocked === true || value.retryAt > now);
  if (!forCatalog && active(cooldowns.get('*\0' + model))) return [];

  const isAuto = pool?.mode === 'auto';
  const explicitOrder = Array.isArray(orderAccountIds) ? orderAccountIds
    : Array.isArray(pool?.orderAccountIds) ? pool.orderAccountIds : null;
  const orderMap = new Map();
  if (explicitOrder) {
    for (const [index, id] of explicitOrder.entries()) if (!orderMap.has(id)) orderMap.set(id, index);
  }

  const eligible = rows.filter((row) => {
    if (!members.includes(row.id) || omitted.has(row.id) || row.region !== region || row.state !== 'ready') return false;
    if (forCatalog) return true;
    if (active(cooldowns.get(row.id + '\0*')) || active(cooldowns.get(row.id + '\0' + model))) return false;
    const catalog = catalogs.get(row.id);
    if (catalog && !catalog.models?.some((item) => item.id === model)) return false;
    const credits = health.get(row.id);
    const modelInfo = catalog?.models?.find((item) => item.id === model);
    const multiplier = modelInfo?.effectiveMultiplier ?? modelInfo?.creditMultiplier;
    if (credits?.state === 'known' && !credits?.stale && credits?.total === 0 && multiplier > 0) return false;
    return true;
  });

  const ranked = eligible.map((row) => {
    const risk = atRiskOf(row, health.get(row.id), now, isAuto);
    const manualOrder = explicitOrder
      ? (orderMap.has(row.id) ? orderMap.get(row.id) : Infinity)
      : pool?.mode === 'manual'
        ? (pool?.priority?.[row.id] ?? members.indexOf(row.id))
        : Infinity;
    return {
      row,
      atRisk: risk.amount > 0,
      atRiskAmount: risk.amount,
      firstDeadline: risk.deadline,
      manualOrder,
      incumbent: Boolean(lastSuccessfulAccountId && row.id === lastSuccessfulAccountId),
      total: risk.total,
      expiresAtMs: row.expiresAtMs ?? row.tokenExpiresAtMs ?? 0,
      autoPriority: pool?.priority?.[row.id] ?? Infinity,
    };
  });

  ranked.sort((a, b) => {
    if (a.atRisk !== b.atRisk) return a.atRisk ? -1 : 1;
    if (a.manualOrder !== b.manualOrder) return a.manualOrder - b.manualOrder;
    if (a.atRisk && b.atRisk && a.firstDeadline !== b.firstDeadline) return a.firstDeadline - b.firstDeadline;
    if (a.atRisk && b.atRisk && a.incumbent !== b.incumbent) return a.incumbent ? -1 : 1;
    if (a.atRiskAmount !== b.atRiskAmount) return b.atRiskAmount - a.atRiskAmount;
    if (a.total !== b.total) return b.total - a.total;
    if (a.expiresAtMs !== b.expiresAtMs) return b.expiresAtMs - a.expiresAtMs;
    if (a.autoPriority !== b.autoPriority) return a.autoPriority - b.autoPriority;
    return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
  });

  return ranked.map((entry) => entry.row.id);
}
