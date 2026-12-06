import { createHash, randomUUID } from 'node:crypto';
import { endpoints, knownRegionOf } from './urls.js';
import { nativeHost } from './native-host.js';
import { chatHeaders, refreshHeaders, billingHeaders, catalogIdentityHeaders, legacyCommonHeaders, APP_VERSION } from './vendor/headers.js';
import { abortable, deadline } from './async.js';
import { WorkBuddyError, businessCode, failure, isErrorEnvelope } from './errors.js';
import { parseModelDirectory } from './models.js';
import { personalPage, personalCredits, enterpriseCredits, creditNumber } from './credits.js';
import { parsePriceDocument } from './prices.js';

const BUSY_LEVELS = new Set(['idle', 'normal', 'busy', 'congested', 'unavailable', 'unknown']);
const CLI_CATALOG_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const APP_CATALOG_UA = `WorkBuddy/${APP_VERSION}`;
const PROBE_SYSTEM_PROMPT = 'You are a connectivity check. Reply with a single word.';
const PROBE_FILLER_LINE = 'The quick brown fox jumps over the lazy dog. ';
const PROBE_CHARS_PER_TOKEN = 4.5;
const DEFAULT_PROBE_INPUT_TOKENS = 25_000;

export async function readBounded(response, signal, maximum = 1_048_576) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let size = 0;
  const parts = [];
  try {
    for (;;) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > maximum) throw new WorkBuddyError('protocol');
      parts.push(value);
    }
    return Buffer.concat(parts).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function mergeGlobalModels(primaryModels, secondaryModels) {
  const merged = [...primaryModels];
  const indexById = new Map(merged.map((model, index) => [model.id, index]));
  for (const secondary of secondaryModels) {
    const existingIndex = indexById.get(secondary.id);
    if (existingIndex === undefined) {
      indexById.set(secondary.id, merged.length);
      merged.push(secondary);
      continue;
    }
    const primary = merged[existingIndex];
    const hasPrimaryPromo = Boolean(primary.promoLabel || primary.isTimedFree);
    const hasSecondaryPromo = Boolean(secondary.promoLabel || secondary.isTimedFree);
    const grafted = {
      ...primary,
      ...(primary.inputImages !== true && secondary.inputImages === true ? { inputImages: true } : {}),
      ...(primary.supportsToolCall === undefined && secondary.supportsToolCall !== undefined ? { supportsToolCall: secondary.supportsToolCall } : {}),
      ...(primary.reasoning === undefined && secondary.reasoning !== undefined ? { reasoning: secondary.reasoning } : {}),
      ...(!hasPrimaryPromo && hasSecondaryPromo ? {
        promoLabel: secondary.promoLabel,
        promoValidUntil: secondary.promoValidUntil,
        promoDaily: secondary.promoDaily,
        isTimedFree: secondary.isTimedFree,
        ...(secondary.isTimedFree ? { effectiveMultiplier: 0 } : {}),
        ...(primary.displayName === (primary.baseName ?? primary.id) && secondary.displayName ? { displayName: secondary.displayName } : {}),
      } : {}),
    };
    merged[existingIndex] = grafted;
  }
  return merged;
}

function mergeGlobalPrices(primaryDoc, secondaryDoc) {
  const merged = [...primaryDoc.models];
  const indexById = new Map(merged.map((model, index) => [model.id, index]));
  for (const secondary of secondaryDoc.models) {
    const existingIndex = indexById.get(secondary.id);
    if (existingIndex === undefined) {
      indexById.set(secondary.id, merged.length);
      merged.push(secondary);
      continue;
    }
    const primary = merged[existingIndex];
    if ((!primary.promos || !primary.promos.length) && secondary.promos?.length) {
      merged[existingIndex] = { ...primary, promos: secondary.promos };
    }
  }
  return { source: 'app-config', models: merged };
}

export class WireApi {
  constructor(entry, { fetchImpl, now = Date.now } = {}) {
    this.entry = entry;
    this.fetchImpl = fetchImpl ?? nativeHost()?.fetchImpl ?? globalThis.fetch;
    this.now = now;
  }
  async fetch(url, init, signal) {
    if (signal?.aborted) throw new WorkBuddyError('cancelled');
    try {
      return await abortable(this.fetchImpl(url, { ...init, redirect: 'error', signal }), signal);
    } catch (error) {
      if (error instanceof WorkBuddyError) throw error;
      throw new WorkBuddyError(signal?.aborted ? 'cancelled' : 'network');
    }
  }
  async json(url, init = {}, signal, phase = 'metadata', { allowEmpty = false, allowArray = false, timeoutMs = 30_000 } = {}) {
    const clock = deadline(signal, timeoutMs);
    try {
      const response = await this.fetch(url, init, clock.signal);
      const text = await readBounded(response, clock.signal);
      if (!response.ok) throw failure({ status: response.status, body: text, headers: response.headers, phase, now: this.now() });
      let raw;
      try { raw = JSON.parse(text); } catch { throw new WorkBuddyError('protocol'); }
      if (isErrorEnvelope(raw)) throw failure({ status: response.status, body: raw, headers: response.headers, phase, now: this.now() });
      const validData = raw.data == null
        ? allowEmpty
        : typeof raw.data === 'object' && (allowArray || !Array.isArray(raw.data));
      if (![0, 200].includes(businessCode(raw)) || !validData) {
        throw new WorkBuddyError('protocol');
      }
      return raw.data ?? (allowArray ? [] : {});
    } finally { clock.dispose(); }
  }
  async openChat(lease, body, sessionId, signal) {
    const credential = lease.credential;
    const target = endpoints(this.entry, credential);
    const wire = this.entry.options?.wire ?? {};
    if (wire.deviceTier && wire.deviceTier !== 'virtual') throw new WorkBuddyError('configuration');
    // PLAN-v3 §5.4: affinity is stable within endpoint/account/session, never shared across accounts.
    const hash = createHash('sha256').update('workbuddy-native/session/v1\0' + lease.accountId + '\0' + sessionId).digest('hex').slice(0, 32);
    const stable = hash.slice(0, 8) + '-' + hash.slice(8, 12) + '-4' + hash.slice(13, 16) +
      '-' + ((parseInt(hash[16], 16) & 3) | 8).toString(16) + hash.slice(17, 20) + '-' + hash.slice(20);
    const headers = {
      ...chatHeaders(credential, { profile: wire.profile ?? 'balanced', deviceTier: 'virtual',
        deviceSalt: credential.deviceSalt, usageIdentity: wire.usageIdentity === true }, stable),
      Authorization: 'Bearer ' + credential.accessToken,
    };
    this.lastChatContext = { entry: structuredClone(this.entry), headers: { ...headers }, chatBase: target.chat,
      accountId: lease.accountId, version: lease.version, modelId: JSON.parse(body).model, signal };
    return this.fetch(target.chat + '/chat/completions', { method: 'POST', headers, body }, signal);
  }
  async probeModel(lease, modelId, inputTokens = DEFAULT_PROBE_INPUT_TOKENS, signal) {
    if (!modelId || typeof modelId !== 'string') throw new WorkBuddyError('configuration');
    const resolvedLease = lease?.credential ? lease : { accountId: lease?.uid ?? 'probe', version: 1, credential: lease };
    const tokens = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : DEFAULT_PROBE_INPUT_TOKENS;
    const targetChars = Math.ceil(tokens * PROBE_CHARS_PER_TOKEN);
    const filler = PROBE_FILLER_LINE.repeat(Math.ceil(targetChars / PROBE_FILLER_LINE.length));
    const body = JSON.stringify({
      model: modelId,
      messages: [
        { role: 'system', content: PROBE_SYSTEM_PROMPT },
        { role: 'user', content: filler + 'Reply with a single word.' },
      ],
      max_tokens: 1,
      stream: true,
    });
    const clock = deadline(signal, 30_000);
    const startedAt = this.now();
    try {
      const response = await this.openChat(resolvedLease, body, 'probe:' + randomUUID(), clock.signal);
      const elapsedMs = Math.max(0, this.now() - startedAt);
      if (!response.ok) {
        const text = await readBounded(response, clock.signal);
        const err = failure({ status: response.status, body: text, headers: response.headers, phase: 'chat', now: this.now() });
        return {
          ok: false, modelId, outcome: err.kind, kind: err.kind, status: err.detail.status ?? response.status,
          ...(err.detail.code !== undefined ? { code: err.detail.code } : {}),
          ...(err.detail.retryAt ? { retryAt: err.detail.retryAt, retrySource: err.detail.retrySource } : {}),
          elapsedMs: Math.max(0, this.now() - startedAt), message: err.message,
        };
      }
      const text = await readBounded(response, clock.signal);
      let inlineError = null;
      let sawContent = false;
      for (const line of text.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:') || trimmed === 'data: [DONE]') continue;
        let parsed;
        try { parsed = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
        if (parsed?.choices?.some?.((choice) => choice?.delta?.content || choice?.delta?.reasoning_content || choice?.delta?.tool_calls)) {
          sawContent = true;
        }
        if (!sawContent && isErrorEnvelope(parsed)) {
          inlineError = failure({ status: response.status, body: parsed, headers: response.headers, phase: 'chat', now: this.now() });
          break;
        }
      }
      if (inlineError) {
        return {
          ok: false, modelId, outcome: inlineError.kind, kind: inlineError.kind, status: inlineError.detail.status ?? response.status,
          ...(inlineError.detail.code !== undefined ? { code: inlineError.detail.code } : {}),
          ...(inlineError.detail.retryAt ? { retryAt: inlineError.detail.retryAt, retrySource: inlineError.detail.retrySource } : {}),
          elapsedMs: Math.max(0, this.now() - startedAt), message: inlineError.message,
        };
      }
      const creditMatch = /"credit"\s*:\s*(-?[0-9]*\.?[0-9]+)/u.exec(text);
      const credit = creditMatch ? Number(creditMatch[1]) : null;
      return {
        ok: true, modelId, outcome: 'ok', status: response.status,
        elapsedMs: Math.max(elapsedMs, this.now() - startedAt),
        ...(Number.isFinite(credit) ? { credit } : {}),
      };
    } catch (error) {
      if (signal?.aborted) throw error instanceof WorkBuddyError ? error : new WorkBuddyError('cancelled');
      const err = error instanceof WorkBuddyError ? error : new WorkBuddyError(clock.signal.aborted ? 'timeout' : 'network');
      return {
        ok: false, modelId, outcome: err.kind, kind: err.kind, status: err.detail?.status ?? 0,
        ...(err.detail?.code !== undefined ? { code: err.detail.code } : {}),
        ...(err.detail?.retryAt ? { retryAt: err.detail.retryAt, retrySource: err.detail.retrySource } : {}),
        elapsedMs: Math.max(0, this.now() - startedAt), message: err.message,
      };
    } finally { clock.dispose(); }
  }
  async busy(credential, modelIds, signal) {
    if (knownRegionOf(credential.domain) !== 'cn') return {};
    const unique = [...new Set((Array.isArray(modelIds) ? modelIds : []).filter((id) => typeof id === 'string' && id.length > 0))];
    if (!unique.length) return {};
    const target = endpoints(this.entry, credential);
    const headers = {
      ...legacyCommonHeaders(credential),
      Authorization: 'Bearer ' + credential.accessToken,
      'Content-Type': 'application/json',
    };
    const levels = {};
    for (let index = 0; index < unique.length; index += 50) {
      const batch = unique.slice(index, index + 50);
      const data = await this.json(target.chat + '/chat/busy', {
        method: 'POST',
        headers,
        body: JSON.stringify({ models: batch }),
      }, signal, 'metadata', { allowArray: true, timeoutMs: 5_000 });
      for (const row of Array.isArray(data) ? data : []) {
        if (!row || typeof row !== 'object' || typeof row.model !== 'string' || !row.model) continue;
        if (['__proto__', 'constructor', 'prototype'].includes(row.model)) continue;
        levels[row.model] = BUSY_LEVELS.has(row.busy_level) ? row.busy_level : 'unknown';
      }
    }
    return levels;
  }
  async queueStatus(context, signal) {
    if (!context.headers?.['X-Conversation-Request-ID'] || !context.modelId) throw new WorkBuddyError('queue-context-unavailable');
    const data = await this.json(context.chatBase + '/chat/queue/status', { method: 'POST', headers: { ...context.headers },
      body: JSON.stringify({ model: context.modelId }) }, signal, 'queue');
    return { state: ['waiting', 'full', 'user_limit', 'expired', 'ready'].includes(data.status) ? data.status : 'unsupported',
      position: Number.isInteger(data.queue_position) && data.queue_position >= 0 ? data.queue_position : null,
      size: Number.isInteger(data.queue_size) && data.queue_size >= 0 ? data.queue_size : null };
  }
  async prices(credential, signal) {
    const target = endpoints(this.entry, credential);
    const headers = { ...legacyCommonHeaders(credential), ...catalogIdentityHeaders(credential), Authorization: 'Bearer ' + credential.accessToken,
      'User-Agent': 'WorkBuddy/' + APP_VERSION + ' WorkBuddy/' + APP_VERSION + ' CLI/2.161.0' };
    return parsePriceDocument(await this.json(new URL(target.chat).origin + '/v3/config', { method: 'GET', headers }, signal));
  }
  async refresh(credential, signal) {
    const target = endpoints(this.entry, credential);
    const data = await this.json(target.chat + '/plugin/auth/token/refresh',
      { method: 'POST', headers: refreshHeaders(credential) }, signal, 'refresh');
    if (typeof data.accessToken !== 'string' || !data.accessToken) throw new WorkBuddyError('auth-invalid');
    if (data.domain && (knownRegionOf(data.domain) !== target.region || data.domain.toLowerCase() !== credential.domain)) {
      throw new WorkBuddyError('auth-invalid');
    }
    return { accessToken: data.accessToken,
      ...(typeof data.refreshToken === 'string' && data.refreshToken ? { refreshToken: data.refreshToken } : {}),
      ...(typeof data.expiresIn === 'number' && data.expiresIn > 0 ? { expiresAtMs: this.now() + data.expiresIn * 1000 } : {}) };
  }
  async billing(credential, path, body, signal, options) {
    const target = endpoints(this.entry, credential);
    const headers = billingHeaders(credential, { profile: this.entry.options?.wire?.profile ?? 'balanced',
      deviceTier: 'virtual', deviceSalt: credential.deviceSalt });
    return this.json(target.billing + path, { method: 'POST', headers, body: JSON.stringify(body) }, signal, 'billing', options);
  }
  async checkin(credential, signal) {
    if (knownRegionOf(credential.domain) !== 'cn') return { state: 'unsupported', reason: 'CN 个人签到以外未获支持证据' };
    if (credential.enterpriseId) return { state: 'skipped', reason: '企业账号不执行个人签到' };
    const data = await this.billing(credential, '/v2/billing/meter/checkin-activity-status', {}, signal);
    if (typeof data.active !== 'boolean' || typeof data.today_checked_in !== 'boolean') throw new WorkBuddyError('protocol');
    return { state: 'known', active: data.active, todayCheckedIn: data.today_checked_in,
      dailyCredit: creditNumber(data.daily_credit), todayCredit: creditNumber(data.today_credit),
      streakDays: Number.isInteger(data.streak_days) ? data.streak_days : null };
  }
  claimCheckin(credential, signal) { return this.billing(credential, '/v2/billing/meter/daily-checkin', {}, signal, { allowEmpty: true }); }
  async benefit(credential, kind, signal) {
    const path = { compensation: '/billing/meter/compensation-status', gift: '/billing/meter/check-gift-claimed' }[kind];
    if (!path) throw new WorkBuddyError('configuration');
    const data = await this.billing(credential, path, {}, signal);
    if (typeof data.active !== 'boolean' || typeof data.claimed !== 'boolean') throw new WorkBuddyError('protocol');
    const endsAt = typeof data.end_time === 'string' && Number.isFinite(Date.parse(data.end_time)) ? new Date(data.end_time).toISOString() : null;
    return { state: 'known', kind, active: data.active, claimed: data.claimed, creditNum: creditNumber(data.credit_num), endsAt,
      timeInvalid: data.end_time != null && data.end_time !== '' && endsAt === null };
  }
  claimBenefit(credential, kind, signal) {
    const path = { compensation: '/billing/meter/claim-compensation', gift: '/billing/meter/claim-gift' }[kind];
    if (!path) throw new WorkBuddyError('configuration');
    return this.billing(credential, path, {}, signal, { allowEmpty: true });
  }
  async growthData(credential, path, signal) {
    const target = endpoints(this.entry, credential), headers = billingHeaders(credential, { deviceTier: 'virtual', deviceSalt: credential.deviceSalt });
    try { return await this.json(target.billing + '/v2' + path, { method: 'GET', headers }, signal); }
    catch (error) { if (error.detail?.status !== 404) throw error; }
    return this.json(target.billing + path, { method: 'GET', headers }, signal);
  }
  async growth(credential, signal) {
    const data = await this.growthData(credential, '/activity/growth/streak', signal);
    const status = data.redemption_status;
    if (!status || typeof status !== 'object' || Array.isArray(status)) throw new WorkBuddyError('protocol');
    return { state: 'known', days: Number.isInteger(data.streak?.days) ? data.streak.days : null,
      cycle: typeof data.cycle_id === 'string' ? data.cycle_id.slice(0, 80) : null,
      tiers: ['7d', '14d', '28d'].map((tier) => ({ tier,
        state: ({ available: 'available', locked: 'unavailable', claimed: 'claimed' })[status['tier_' + tier + '_status']] ?? 'unknown' })) };
  }
  async growthToday(credential, signal) {
    const data = await this.growthData(credential, '/activity/growth/heatmap', signal);
    if (!data.today || typeof data.today.is_active !== 'boolean') throw new WorkBuddyError('protocol');
    return { active: data.today.is_active, score: creditNumber(data.today.score), date: typeof data.today.date === 'string' ? data.today.date.slice(0, 10) : null };
  }
  async claimGrowth(credential, tier, clientToken, signal) {
    if (!['7d', '14d', '28d'].includes(tier) || typeof clientToken !== 'string') throw new WorkBuddyError('configuration');
    const body = { tier, client_token: clientToken };
    try { return await this.billing(credential, '/activity/growth/redeem', body, signal, { allowEmpty: true }); }
    catch (error) { if (error?.detail?.status !== 404) throw error; }
    return this.billing(credential, '/v2/activity/growth/redeem', body, signal, { allowEmpty: true });
  }
  async credits(credential, signal, { pageSize = 100, maxPages = 50 } = {}) {
    if (credential.enterpriseId) return enterpriseCredits(await this.billing(credential, '/billing/meter/get-enterprise-user-usage', {}, signal));
    const now = this.now(), date = new Date(now);
    const stamp = (value) => {
      const pad = (number) => String(number).padStart(2, '0');
      return value.getFullYear() + '-' + pad(value.getMonth() + 1) + '-' + pad(value.getDate()) + ' ' + pad(value.getHours()) + ':' + pad(value.getMinutes()) + ':' + pad(value.getSeconds());
    };
    const rows = [], pages = new Set();
    try {
      for (let page = 1; page <= maxPages; page++) {
        const data = await this.billing(credential, '/v2/billing/meter/get-user-resource', { PageNumber: page, PageSize: pageSize,
          ProductCode: 'p_tcaca', Status: [0, 3], PackageEndTimeRangeBegin: stamp(date),
          PackageEndTimeRangeEnd: stamp(new Date(now + 365 * 101 * 86400000)) }, signal);
        const parsed = personalPage(data, page, pageSize), signature = JSON.stringify(parsed.rows);
        if (parsed.rows.length && pages.has(signature)) throw new WorkBuddyError('protocol');
        pages.add(signature); rows.push(...parsed.rows);
        if (parsed.complete) return personalCredits(rows, { now });
        if (!parsed.rows.length) throw new WorkBuddyError('protocol');
      }
      throw new WorkBuddyError('protocol');
    } catch (error) {
      if (rows.length) { try { error.partialCredits = personalCredits(rows, { now, complete: false }); } catch { /* Invalid partials remain unknown. */ } }
      throw error;
    }
  }
  async models(credential, signal) {
    const target = endpoints(this.entry, credential);
    const origin = new URL(target.chat).origin;
    const keepId = this.entry.spec?.model;
    const now = this.now();
    const read = async (path, userAgent, extra = {}) => {
      const headers = {
        ...legacyCommonHeaders(credential),
        ...catalogIdentityHeaders(credential),
        Authorization: 'Bearer ' + credential.accessToken,
        ...extra,
        'User-Agent': userAgent,
      };
      const data = await this.json(origin + path, { method: 'GET', headers }, signal);
      return {
        models: parseModelDirectory(data, keepId, { now }),
        priceDoc: parsePriceDocument(data),
      };
    };

    if (knownRegionOf(credential.domain) === 'global') {
      let cli;
      try {
        cli = await read('/v3/config', CLI_CATALOG_UA, { 'X-Product': 'SaaS' });
      } catch (error) {
        if (signal?.aborted || ['soft-rate', 'account-rate', 'auth-invalid', 'gateway-auth'].includes(error.kind)) throw error;
        const appOnly = await read('/v3/config', APP_CATALOG_UA, { 'X-Product': 'SaaS' });
        return { models: appOnly.models, priceDoc: appOnly.priceDoc, source: 'app', partial: true };
      }
      try {
        const app = await read('/v3/config', APP_CATALOG_UA, { 'X-Product': 'SaaS' });
        return {
          models: mergeGlobalModels(cli.models, app.models),
          priceDoc: mergeGlobalPrices(cli.priceDoc, app.priceDoc),
          source: 'app',
          partial: false,
        };
      } catch (error) {
        if (signal?.aborted) throw error;
        return { models: cli.models, priceDoc: cli.priceDoc, source: 'legacy', partial: true };
      }
    }

    const cnUa = 'WorkBuddy/' + APP_VERSION + ' WorkBuddy/' + APP_VERSION + ' CLI/2.161.0';
    try {
      const app = await read('/v3/config', cnUa);
      return { models: app.models, priceDoc: app.priceDoc, source: 'app', partial: false };
    } catch (error) {
      // R/src/upstream.ts:6354-6371: fallback is explicit degradation; no paid Chat probe.
      if (signal?.aborted || ['soft-rate', 'account-rate', 'auth-invalid', 'gateway-auth'].includes(error.kind)) throw error;
      const legacy = await read('/v2/enterprises/personal/models', cnUa);
      return { models: legacy.models, priceDoc: legacy.priceDoc, source: 'legacy', partial: true };
    }
  }
}
