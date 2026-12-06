import { APP_VERSION } from './vendor/headers.js';
import { deadline, delay } from './async.js';
import { WorkBuddyError, failure } from './errors.js';
import { endpoints, globalBase, knownRegionOf } from './urls.js';
import { readBounded } from './wire.js';

export const ROUTER_MODEL_IDS = new Set(['auto', 'default-model']);

export function isRouterModelId(modelId) {
  return ROUTER_MODEL_IDS.has(modelId);
}

/** Pick the first non-router model for Console ACP activity activation. */
export function pickGrowthAcpModel({ models = [], region = 'cn', preferredModel } = {}) {
  const first = models.map((item) => (typeof item === 'string' ? item : item?.id))
    .find((id) => typeof id === 'string' && id && !isRouterModelId(id));
  if (first) return first;
  if (typeof preferredModel === 'string' && preferredModel && !isRouterModelId(preferredModel)) return preferredModel;
  return region === 'global' ? 'deepseek-v4.1-flash' : 'hy3';
}

/** Normalize a session link to its ACP endpoint without duplicating the suffix. */
export function resolveAcpEndpoint(link) {
  const value = String(link ?? '').trim().replace(/^http:\/\//u, 'https://').replace(/\/+$/u, '');
  if (!value) return '';
  if (/\/api\/v1\/acp$/u.test(value) || /\/acp$/u.test(value)) return value;
  return `${value}/api/v1/acp`;
}

/** Parse an SSE or JSON-RPC body and return the result payload for a given id. */
export function rpcResultFromSse(text, id) {
  const handle = (parsed) => {
    if (!parsed || typeof parsed !== 'object' || parsed.id !== id) return null;
    if (parsed.error !== undefined) throw new WorkBuddyError('protocol');
    return parsed.result && typeof parsed.result === 'object' ? parsed.result : {};
  };
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed.slice(5).trim()); } catch { continue; }
    const hit = handle(parsed);
    if (hit !== null) return hit;
  }
  const raw = String(text ?? '').trim();
  if (raw.startsWith('{')) {
    try {
      const hit = handle(JSON.parse(raw));
      if (hit !== null) return hit;
    } catch { /* Non-JSON response falls through to undefined. */ }
  }
  return undefined;
}

/** Open a Console ACP session, run initialize + session/prompt, and always DELETE on exit. */
export async function sendAcpSession({
  wire, base, origin, accessToken, model, prompt = '你好',
  userAgent = `WorkBuddy/${APP_VERSION}`, signal,
}) {
  const cleanBase = String(base ?? '').replace(/\/+$/u, '');
  const cleanOrigin = String(origin ?? cleanBase).replace(/\/+$/u, '');
  if (!cleanBase || !accessToken || !model) throw new WorkBuddyError('configuration');
  const doFetch = wire?.fetch
    ? (url, init, activeSignal) => wire.fetch(url, init, activeSignal)
    : (url, init, activeSignal) => globalThis.fetch(url, { ...init, redirect: 'error', signal: activeSignal });
  const jsonHeaders = (token) => ({
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-codebuddy-request': '1',
    'x-client-platform': 'web',
    'user-agent': userAgent,
    authorization: `Bearer ${token}`,
    origin: cleanOrigin,
    referer: `${cleanOrigin}/`,
  });

  let created;
  let lastFailure = null;
  for (const withPlugins of [true, false]) {
    const body = withPlugins ? { prompt, model, plugins: [] } : { prompt, model };
    const clock = deadline(signal, 60_000);
    try {
      const response = await doFetch(`${cleanBase}/console/as/conversations/`, {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(body),
      }, clock.signal);
      const text = await readBounded(response, clock.signal);
      if (response.ok) {
        try { created = JSON.parse(text); } catch { throw new WorkBuddyError('protocol'); }
        break;
      }
      lastFailure = failure({ status: response.status, body: text, headers: response.headers, phase: 'billing' });
      if (response.status !== 400 && response.status !== 404) throw lastFailure;
    } finally { clock.dispose(); }
  }
  if (!created || typeof created !== 'object') throw lastFailure ?? new WorkBuddyError('protocol');
  const data = created.data && typeof created.data === 'object' ? created.data : created;
  const id = String(data.id ?? data.conversationId ?? data.info?.id ?? '');
  if (!id) throw new WorkBuddyError('protocol');

  let session = data.session && typeof data.session === 'object' ? data.session : null;
  if (!session || typeof session.link !== 'string' || typeof session.token !== 'string') {
    const clock = deadline(signal, 60_000);
    try {
      const response = await doFetch(`${cleanBase}/console/as/conversations/${encodeURIComponent(id)}/session`, {
        method: 'GET',
        headers: jsonHeaders(accessToken),
      }, clock.signal);
      const text = await readBounded(response, clock.signal);
      if (!response.ok) throw failure({ status: response.status, body: text, headers: response.headers, phase: 'billing' });
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw new WorkBuddyError('protocol'); }
      session = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    } finally { clock.dispose(); }
  }

  const link = resolveAcpEndpoint(session?.link ?? session?.endpoint ?? '');
  const sessionToken = String(session?.token ?? session?.accessToken ?? '');
  const sessionId = String(session?.sessionId ?? session?.session_id ?? '');
  if (!link || !link.startsWith('https://') || !sessionToken || !sessionId) throw new WorkBuddyError('protocol');

  let sseResponse;
  const sseClock = deadline(signal, 60_000);
  try {
    sseResponse = await doFetch(link, {
      method: 'GET',
      headers: { ...jsonHeaders(sessionToken), accept: 'text/event-stream' },
    }, sseClock.signal);
  } finally { sseClock.dispose(); }

  const connectionId = sseResponse.headers.get('acp-connection-id') ?? '';
  if (!sseResponse.ok || !connectionId) {
    void sseResponse.body?.cancel?.().catch(() => {});
    if (!sseResponse.ok) throw failure({ status: sseResponse.status, body: '', headers: sseResponse.headers, phase: 'billing' });
    throw new WorkBuddyError('protocol');
  }

  const rpc = async (method, params, rpcId) => {
    const clock = deadline(signal, 60_000);
    try {
      const response = await doFetch(link, {
        method: 'POST',
        headers: {
          ...jsonHeaders(sessionToken),
          accept: 'application/json, text/event-stream',
          'acp-connection-id': connectionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
      }, clock.signal);
      const text = await readBounded(response, clock.signal);
      if (!response.ok) throw failure({ status: response.status, body: text, headers: response.headers, phase: 'billing' });
      return rpcResultFromSse(text, rpcId);
    } finally { clock.dispose(); }
  };

  try {
    await rpc('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'cortico-world-workbuddy-native', version: '1.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        _meta: { 'codebuddy.ai': { question: false, terminalOutput: false } },
      },
    }, 1);
    await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    }, 2);
  } finally {
    void sseResponse.body?.cancel?.().catch(() => {});
    const deleteClock = deadline(undefined, 10_000);
    try {
      await doFetch(link, {
        method: 'DELETE',
        headers: { ...jsonHeaders(sessionToken), 'acp-connection-id': connectionId },
      }, deleteClock.signal);
    } catch { /* Best-effort ACP session cleanup. */ }
    finally { deleteClock.dispose(); }
  }
  return id;
}

/**
 * Activate today's growth heatmap via Console ACP if not already active,
 * then poll wire.growthToday() up to verifyAttempts times to confirm.
 */
export async function triggerGrowthActivityAcp({
  wire, entry, credential, model, prompt = '你好',
  verifyAttempts = 4, verifyIntervalMs = 1500, pause = delay, signal,
}) {
  const before = await wire.growthToday(credential, signal);
  if (before.active === true) {
    return { status: 'already-active', score: before.score ?? null };
  }
  const target = endpoints(entry, credential);
  const region = knownRegionOf(credential.domain);
  const origin = region === 'global' ? globalBase(credential.domain) : 'https://www.codebuddy.cn';
  const conversationId = await sendAcpSession({
    wire,
    base: target.billing,
    origin,
    accessToken: credential.accessToken,
    model,
    prompt,
    signal,
  });
  for (let attempt = 0; attempt < verifyAttempts; attempt++) {
    if (attempt > 0) await pause(verifyIntervalMs, signal);
    const current = await wire.growthToday(credential, signal);
    if (current.active === true) {
      return { status: 'activated', score: current.score ?? null, conversationId };
    }
  }
  return {
    status: 'failed',
    conversationId,
    reason: 'ACP session sent but heatmap today.is_active stayed false',
  };
}
