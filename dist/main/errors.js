// R/src/upstream.ts:798-903,1631-1704; PLAN-v3 §5.3 splits account/unknown throttles.
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export function businessCode(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch {
      const match = /"code"\s*:\s*"?(\d{4,6})(?!\d)/u.exec(raw);
      return match ? Number(match[1]) : undefined;
    }
  }
  if (!object(raw)) return undefined;
  for (const value of [raw.code, raw.error?.data?.code, raw.error?.code, raw.data?.code]) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^\d{1,6}$/u.test(value.trim())) return Number(value);
  }
  return undefined;
}
export function isErrorEnvelope(value) {
  if (!object(value)) return true;
  const code = businessCode(value);
  return (code !== undefined && code !== 0 && code !== 200) || Boolean(value.error) || value.type === 'error';
}

// 一次性诊断（2026-12-06）：把上游错误说明脱敏后带进 detail，供宿主日志定位 11115/11133。
// 只取 msg/message 文字，不取 headers/token；值一律按最坏情况脱敏并封顶长度。
export function redactUpstreamMessage(text, maximum = 500) {
  if (typeof text !== 'string') {
    try { text = JSON.stringify(text); } catch { return ''; }
  }
  return text.slice(0, maximum)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '<jwt>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}/gi, '<api-key>')
    .replace(/\b(?:accessToken|refreshToken|apiKey|password|secret)\b\s*[:=]\s*\S+/gi, '<credential-redacted>')
    .replace(/\b1[3-9]\d{9}\b/g, '<mobile>')
    .replace(/\b[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, '<email>')
    .replace(/[A-Za-z0-9+/]{60,}={0,2}/g, '<blob>');
}

function upstreamMessage(body) {
  let raw = body;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return redactUpstreamMessage(raw); }
  }
  if (!object(raw)) return '';
  const msg = raw.msg ?? raw.message ?? raw.error?.msg ?? raw.error?.message
    ?? raw.displayMsg?.zh ?? raw.displayTips?.zh;
  return typeof msg === 'string' ? redactUpstreamMessage(msg) : '';
}

export function retryAfterAt(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return now + Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(at, now) : null;
}
export function upstreamResetAt(text) {
  // R/src/probe.ts:335: honour the stated UTC offset, reject calendar overflow.
  const match = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-])(\d{1,2})(?::?(\d{2}))?/i.exec(text);
  if (!match) return null;
  const [, y, m, d, h, min, s, sign, oh, om = '0'] = match;
  const utc = Date.UTC(+y, +m - 1, +d, +h, +min, +s);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +m - 1 || check.getUTCDate() !== +d ||
      check.getUTCHours() !== +h || check.getUTCMinutes() !== +min || check.getUTCSeconds() !== +s ||
      +om > 59 || (+oh * 60 + +om) > 14 * 60) return null;
  return utc - (sign === '-' ? -1 : 1) * (+oh * 60 + +om) * 60_000;
}

const CREDIT = [
  'insufficient credit', 'no credit', 'credit exhausted', 'credits exhausted', 'out of credit',
  'quota exceeded', 'quota exhaust', 'payment required', 'credit not enough', 'not enough credit',
  'credits not enough', '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
];
const MESSAGES = {
  quota: 'WorkBuddy credits exhausted',
  'account-rate': 'WorkBuddy account/model rate limit',
  'soft-rate': 'WorkBuddy account/model rate limit',
  'model-busy': 'WorkBuddy model is busy; retry later',
  'model-queue': 'WorkBuddy model queue requires operator attention',
  'auth-invalid': 'WorkBuddy session invalid; sign in again',
  'gateway-auth': 'WorkBuddy gateway rejected the request; account retained',
  'model-unavailable': 'WorkBuddy model is unavailable for this account',
  'content-reject': 'WorkBuddy content policy refusal',
  'account-restricted': 'WorkBuddy account restricted',
  'channel-reject': 'WorkBuddy channel verification refusal',
  'invalid-request': 'WorkBuddy rejected request parameters',
  server: 'WorkBuddy upstream server error',
  network: 'WorkBuddy transport failed',
  timeout: 'WorkBuddy request timed out',
  cancelled: 'WorkBuddy request cancelled',
  protocol: 'Invalid or incomplete WorkBuddy response',
  callback: 'WorkBuddy response observer failed; request will not be replayed',
  storage: 'WorkBuddy encrypted state could not be saved',
  stopped: 'WorkBuddy World is stopped',
  configuration: 'WorkBuddy local configuration is incomplete',
  'invalid-alias': '本地账号别名须为最多 80 字符的单行文本；重命名时不能为空',
  'login-unavailable': '当前宿主没有 WorkBuddy 浏览器登录能力；请使用显式的一次性本机账号导入',
  'queue-context-unavailable': '没有有效的原账号/模型/请求头上下文，不能查询实时队列；不会新发 Chat 入队',
};
export const safeErrorKind = (kind) => Object.hasOwn(MESSAGES, kind) ? kind : 'protocol';
export class WorkBuddyError extends Error {
  constructor(kind, detail = {}) {
    // PLAN-v3 §5.1/6.4: never echo upstream bodies, identity fields or fetch error messages.
    const suffix = detail.code === undefined ? '' : ' (code ' + detail.code + ')';
    super((MESSAGES[kind] ?? MESSAGES.protocol) + suffix);
    this.name = 'WorkBuddyError';
    this.kind = kind;
    this.detail = { kind, status: detail.status ?? 0, ...detail };
  }
}

const COOLDOWN_POLICY = {
  'soft-rate': { fallbackMs: 1_800_000, scope: 'account-model' },
  'account-rate': { fallbackMs: 60_000, scope: 'account-model' },
  'model-busy': { fallbackMs: 120_000, scope: 'model' },
  'model-queue': { fallbackMs: 60_000, scope: 'model' },
  server: { fallbackMs: 1_800_000, scope: 'account' },
  network: { fallbackMs: 60_000, scope: 'account' },
};

export function classifyFailure({ status = 0, body = '', headers, phase = 'chat', now = Date.now(), cause } = {}) {
  if (cause instanceof WorkBuddyError) return cause.detail;
  if (cause?.name === 'AbortError') return { kind: 'cancelled', status };
  if (cause?.name === 'TimeoutError') return { kind: 'timeout', status };
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const code = businessCode(body);
  const lower = text.toLowerCase();
  let kind;
  // The upstream gives business verdicts precedence over generic HTTP status branches.
  if (status === 402 || code === 14018 || CREDIT.some((marker) => lower.includes(marker))) kind = 'quota';
  else if (code === 12153 || lower.includes('offline user session not found')) kind = 'auth-invalid';
  else if (code === 11140 && /unusual activity|restricted|异常行为|限制使用/u.test(lower)) kind = 'account-restricted';
  else if (code === 11140 || /content policy|content filter|内容违规|内容安全/u.test(lower)) kind = 'content-reject';
  else if (code === 11128) kind = 'channel-reject';
  else if ([11115, 11129, 11133].includes(code)) kind = 'invalid-request';
  else if (code === 14003) kind = 'model-busy';
  else if ([6020, 6021, 6022].includes(code)) kind = 'model-queue';
  else if (code === 6004) kind = 'account-rate';
  else if (phase === 'refresh' && (status === 401 || status === 403)) kind = 'auth-invalid';
  else if (status === 429) kind = 'soft-rate';
  else if (status === 404) kind = 'model-unavailable';
  else if (status === 401 || status === 403) kind = 'gateway-auth';
  else if (status >= 500) kind = 'server';
  else if (status >= 400 || (code !== undefined && code !== 0 && code !== 200)) kind = 'invalid-request';
  else kind = status === 0 ? 'network' : 'protocol';
  const result = { kind, status, ...(code === undefined ? {} : { code }) };
  const diagnosticMessage = upstreamMessage(body);
  if (diagnosticMessage) result.upstreamMessage = diagnosticMessage;
  const cooldown = COOLDOWN_POLICY[kind];
  if (cooldown) {
    const header = headers?.get ? headers.get('retry-after') : headers?.['retry-after'];
    const fromHeader = retryAfterAt(header, now);
    const fromBody = upstreamResetAt(text);
    result.retryAt = fromHeader ?? fromBody ?? now + cooldown.fallbackMs;
    result.retrySource = fromHeader !== null ? 'retry-after' : fromBody !== null ? 'upstream-message' : 'local-backoff';
    result.scope = cooldown.scope;
  }
  if (kind === 'model-queue') {
    let raw;
    try { raw = typeof body === 'string' ? JSON.parse(body) : body; } catch { raw = {}; }
    const data = raw.data ?? raw.error?.data ?? raw;
    result.queue = {
      state: ({ 6020: 'waiting', 6021: 'full', 6022: 'user_limit' })[code],
      position: Number.isInteger(data.queue_position) && data.queue_position >= 0 ? data.queue_position : null,
      size: Number.isInteger(data.queue_size) && data.queue_size >= 0 ? data.queue_size : null,
    };
  }
  return result;
}
export const failure = (info) => new WorkBuddyError(classifyFailure(info).kind, classifyFailure(info));
