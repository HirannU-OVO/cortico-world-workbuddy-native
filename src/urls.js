// PLAN-v3 §3.2; R/src/cn-gateway.ts:75-92 and upstream.ts:1861-1892.
export const DEFAULT_CHAT_BASE = 'https://copilot.tencent.com/v2';
export const DEFAULT_BILLING_BASE = 'https://www.codebuddy.cn';
const CN = ['copilot.tencent.com', 'tencentbuddy.com', 'workbuddy.cn', 'codebuddy.cn'];
const GLOBAL = ['workbuddy.ai', 'codebuddy.ai'];
const within = (host, domains) => domains.some((domain) => host === domain || host.endsWith('.' + domain));

export function knownRegionOf(domain) {
  if (typeof domain !== 'string') return undefined;
  const host = domain.trim().toLowerCase();
  if (within(host, GLOBAL)) return 'global';
  if (within(host, CN)) return 'cn';
  return undefined;
}
export function globalBase(domain) {
  return within(domain.toLowerCase(), ['codebuddy.ai']) ? 'https://www.codebuddy.ai' : 'https://www.workbuddy.ai';
}

function checkedUrl(raw, region, domain) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('WorkBuddy URL must be absolute HTTPS'); }
  const domains = region === 'cn' ? CN : GLOBAL;
  if (url.protocol !== 'https:' || !within(url.hostname, domains) || url.username || url.password ||
      url.search || url.hash || (url.port && url.port !== '443')) {
    throw new Error('WorkBuddy URL is outside the HTTPS allowlist');
  }
  // R/src/upstream.ts:1882: international brand credentials are not interchangeable.
  if (region === 'global' && domain && globalBase(url.hostname) !== globalBase(domain)) {
    throw new Error('WorkBuddy login domain and endpoint brand differ');
  }
  return url;
}

export function chatBase(raw = DEFAULT_CHAT_BASE, region = 'cn', domain) {
  const url = checkedUrl(raw, region, domain);
  const path = url.pathname.replace(/\/+$/, '');
  if (path !== '' && path !== '/v2') throw new Error('Chat base must end at /v2 exactly once');
  return url.origin + '/v2';
}
export function billingBase(raw = DEFAULT_BILLING_BASE, region = 'cn', domain) {
  const url = checkedUrl(raw, region, domain);
  if (url.pathname.replace(/\/+$/, '') !== '') throw new Error('Billing base must be an origin');
  return url.origin;
}
export function loginUrl(raw, region) {
  // R/src/oauth.ts:143; PLAN-v3 §5.1: OAuth state belongs in this main-only URL's query.
  const url = new URL(raw);
  const address = new URL(url);
  address.search = '';
  address.hash = '';
  checkedUrl(address.href, region);
  return url.href;
}
export function endpoints(entry, credential) {
  const region = entry.options?.region ?? 'cn';
  if (!['cn', 'global'].includes(region)) throw new Error('Unknown WorkBuddy region');
  if (credential && knownRegionOf(credential.domain) !== region) throw new Error('Account region differs from endpoint');
  const fallback = region === 'cn' ? DEFAULT_CHAT_BASE : globalBase(credential?.domain ?? 'workbuddy.ai') + '/v2';
  const billing = region === 'cn' ? DEFAULT_BILLING_BASE : globalBase(credential?.domain ?? 'workbuddy.ai');
  return {
    region,
    chat: chatBase(entry.baseUrl || fallback, region, credential?.domain),
    billing: billingBase(entry.options?.billingBaseUrl || billing, region, credential?.domain),
  };
}
