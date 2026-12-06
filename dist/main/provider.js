import { providerDir } from 'cortico/paths.ts';
import { runtimeFor, existingRuntime } from './runtime.js';
import { WorkBuddyClient } from './client.js';
import { endpoints, DEFAULT_CHAT_BASE } from './urls.js';
import { isAccountId } from './vault.js';
import { invokeRuntime } from './world.js';
import { resolveEndpoint } from './endpoint.js';
import { MANUAL_FAILURE, modelPriorityChain } from './pool.js';
import { PROVIDER_DESCRIBE, PROVIDER_META } from './describe.js';

export { modelPriorityChain };

const JOB_KEYS = ['readOnly', 'autoCheckin', 'growthActivity', 'growthRedeem', 'autoBenefits'];
const ALLOWED_JOB_KEYS = new Set([...JOB_KEYS, 'autoDailyClaims']);
const knownRuntimes = new Set();

function findCatalogModel(entry, modelId) {
  if (!modelId) return null;
  const members = entry?.options?.pool?.memberAccountIds ?? [];
  const manual = entry?.options?.pool?.manualAccountId;
  const orderedIds = manual ? [manual, ...members.filter((id) => id !== manual)] : members;

  const candidates = [...knownRuntimes];
  try {
    const def = existingRuntime(providerDir('workbuddy-native'));
    if (def && !knownRuntimes.has(def)) candidates.push(def);
  } catch { /* Test harness without CORTICO_HOME */ }

  // Prefer runtimes whose members overlap the entry's pool, checking most recently registered first.
  const sorted = candidates.slice().reverse().sort((a, b) => {
    const aMatch = orderedIds.some((id) => a.catalogs.has(id)) ? 0 : 1;
    const bMatch = orderedIds.some((id) => b.catalogs.has(id)) ? 0 : 1;
    return aMatch - bMatch;
  });

  for (const runtime of sorted) {
    for (const id of orderedIds) {
      const found = runtime.catalogs.get(id)?.models?.find((row) => row.id === modelId);
      if (found) return found;
    }
    for (const catalog of runtime.catalogs.values()) {
      const found = catalog.models?.find((row) => row.id === modelId);
      if (found) return found;
    }
  }
  return null;
}

export function normalizeEntry(entry) {
  const normalized = structuredClone(entry);
  delete normalized.secret;
  normalized.baseUrl = endpoints(normalized).chat;
  normalized.multimodal = normalized.multimodal === true;
  if (Array.isArray(normalized.options?.fallbackModels)) {
    const primary = typeof normalized.spec?.model === 'string' ? normalized.spec.model.trim() : '';
    const cleaned = [];
    const seen = new Set();
    for (const item of normalized.options.fallbackModels) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || trimmed === primary || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
    normalized.options.fallbackModels = cleaned;
  }
  return normalized;
}
export function validateModel(_entry, spec) {
  if (typeof spec.thinking !== 'boolean') throw new Error('thinking must be boolean');
  if (spec.reasoningEffort !== undefined && (typeof spec.reasoningEffort !== 'string' || !spec.reasoningEffort.trim() || spec.reasoningEffort.length > 40)) throw new Error('Invalid reasoning effort');
  if (spec.temperature !== undefined && (!Number.isFinite(spec.temperature) || spec.temperature < 0 || spec.temperature > 2)) throw new Error('temperature must be between 0 and 2');
  for (const key of ['maxTokens', 'contextWindow']) if (spec[key] !== undefined && (!Number.isInteger(spec[key]) || spec[key] <= 0)) throw new Error(key + ' must be a positive integer');
  if (spec.maxTokens !== undefined && spec.contextWindow !== undefined && spec.contextWindow <= spec.maxTokens) throw new Error('contextWindow must exceed maxTokens');
}
function validateEntry(entry) {
  endpoints(entry);
  if (entry.multimodal !== undefined && typeof entry.multimodal !== 'boolean') throw new Error('multimodal must be boolean');
  if (entry.spec) validateModel(entry, entry.spec);
  const pool = entry.options?.pool;
  if (pool) {
    if (!['auto', 'manual'].includes(pool.mode) || !Array.isArray(pool.memberAccountIds) ||
        pool.memberAccountIds.length > 64 || new Set(pool.memberAccountIds).size !== pool.memberAccountIds.length || pool.memberAccountIds.some((id) => !isAccountId(id)) ||
        (pool.manualAccountId != null && !pool.memberAccountIds.includes(pool.manualAccountId))) {
      throw new Error('Pool requires unique explicit local account members and a valid manual selection');
    }
    for (const [id, priority] of Object.entries(pool.priority ?? {})) if (!pool.memberAccountIds.includes(id) || !Number.isInteger(priority) || Math.abs(priority) > 1_000_000) throw new Error('Invalid account priority');
    for (const [key, action] of Object.entries(pool.manualFailure ?? {})) if (!Object.hasOwn(MANUAL_FAILURE, key) ||
      !(key === 'modelBusy' ? ['stop', 'wait'] : ['stop', 'auto']).includes(action)) throw new Error('Invalid manual failure policy');
  }
  const wire = entry.options?.wire;
  if (wire && ((wire.profile && !['balanced', 'conservative'].includes(wire.profile)) ||
      (wire.deviceTier && wire.deviceTier !== 'virtual') || wire.deviceToken || wire.deviceReal)) {
    throw new Error('This native slice cannot use real-device workers or externally supplied device tokens');
  }
  const timeout = entry.options?.requestTimeoutMs;
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1000 || timeout > 600_000)) {
    throw new Error('requestTimeoutMs must be between 1000 and 600000');
  }
  const jobs = entry.options?.jobs;
  if (jobs && (typeof jobs !== 'object' || Array.isArray(jobs) || Object.entries(jobs).some(([key, value]) =>
    !ALLOWED_JOB_KEYS.has(key) || typeof value !== 'boolean'))) throw new Error('Invalid jobs settings');
  const fallbackModels = entry.options?.fallbackModels;
  if (fallbackModels !== undefined) {
    if (!Array.isArray(fallbackModels) || fallbackModels.length > 16) {
      throw new Error('Invalid fallbackModels list');
    }
    const seen = new Set();
    for (const item of fallbackModels) {
      if (typeof item !== 'string') throw new Error('Invalid fallbackModels list');
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) throw new Error('Invalid fallbackModels list');
      seen.add(trimmed);
    }
  }
}

// PLAN-v3 §1.3: the World manifest never registers this module; the host must do so explicitly.
export const WORKBUDDY_PROVIDER = {
  id: 'workbuddy-native',
  title: PROVIDER_META.title,
  description: PROVIDER_META.description,
  describe: PROVIDER_DESCRIBE,
  defaultBaseUrl: DEFAULT_CHAT_BASE,
  baseUrlSuggestions: [DEFAULT_CHAT_BASE],
  reasoningTiers: [], effortSuggestions: ['low', 'medium', 'high', 'xhigh', 'max'], serviceTiers: [],
  normalize: normalizeEntry, validateEntry, validateModel,
  config: (name) => [{ id: 'llm.workbuddy-native.' + name + '.native', owner: 'provider:workbuddy-native',
    schema: { type: 'object', title: 'WorkBuddy 原生连接选项', properties: {
      ['providers.' + name + '.options.region']: { type: 'string', enum: ['cn', 'global'], title: '地域', 'x-hot': true },
      ['providers.' + name + '.options.billingBaseUrl']: { type: 'string', title: 'Billing HTTPS 地址（可选）', 'x-hot': true },
      ['providers.' + name + '.options.requestTimeoutMs']: { type: 'integer', minimum: 1000, maximum: 600000, title: '请求超时（毫秒）', 'x-hot': true },
      // Cortico's config-schema reserves `array` for [number, number] pairs; options.fallbackModels (like options.pool and options.wire) is validated via normalizeEntry/validateEntry.
      ...Object.fromEntries([...JOB_KEYS, 'autoDailyClaims'].map((key) => ['providers.' + name + '.options.jobs.' + key,
        { type: 'boolean', title: key, 'x-hot': true }])),
    } } }],
  accepts: (entry, spec, mime) => {
    if (typeof mime !== 'string' || !mime.startsWith('image/') || entry?.multimodal === false) return false;
    const model = findCatalogModel(entry, spec?.model);
    return model ? model.inputImages !== false : true;
  },
  availability: (name, entry) => {
    const runtime = runtimeFor(providerDir(name));
    knownRuntimes.add(runtime);
    return runtime.availability(entry);
  },
  webUi: (host) => ({
    panels: [
      { id: 'endpoint', builtin: 'connection-endpoint', title: '连接' },
      { id: 'status', title: 'WorkBuddy 原生 · 账号池', getMethods: ['snapshot', 'doctor'] },
      { id: 'pricing', builtin: 'connection-pricing', title: '计价' },
      { id: 'protocol', builtin: 'connection-protocol', title: '协议' },
    ],
    invoke: async (panel, method, args) => {
      const [name, ...rest] = args;
      if (panel !== 'status' || typeof name !== 'string' || !host.entries().some((row) => row.name === name)) {
        throw new Error('Unknown WorkBuddy native endpoint');
      }
      if (host.editing && !['snapshot', 'doctor'].includes(method)) throw new Error('Save this endpoint before using native actions');
      const control = host.instance(name).control;
      if (typeof control?.ensureStarted === 'function') await control.ensureStarted();
      if (method === 'snapshot') {
        const status = await invokeRuntime(control, method, rest, name);
        const draft = host.entries().find((row) => row.name === name)?.entry;
        return { ...status, editor: { editing: host.editing === true, values: {
          kind: 'workbuddy-native', baseUrl: draft?.baseUrl, spec: structuredClone(draft?.spec ?? {}),
          options: { region: draft?.options?.region ?? 'cn', billingBaseUrl: draft?.options?.billingBaseUrl,
            requestTimeoutMs: draft?.options?.requestTimeoutMs, pool: structuredClone(draft?.options?.pool),
            fallbackModels: Array.isArray(draft?.options?.fallbackModels) ? [...draft.options.fallbackModels] : [],
            jobs: Object.fromEntries(JOB_KEYS.map((key) => [key, key === 'growthRedeem'
              ? (draft?.options?.jobs?.growthRedeem ?? draft?.options?.jobs?.autoDailyClaims) === true
              : draft?.options?.jobs?.[key] === true])) },
        } } };
      }
      return invokeRuntime(control, method, rest, name);
    },
  }),
  create(name, entry, host) {
    const normalized = normalizeEntry(entry);
    validateEntry(normalized);
    const runtime = runtimeFor(host.stateDir);
    knownRuntimes.add(runtime);
    // A Registry preview gets the same stateDir. Its getter is never authoritative for the World.
    return {
      client: new WorkBuddyClient(name, normalized, host, runtime),
      control: runtime,
      start: () => runtime.start(),
      stop: () => runtime.stop(),
      handlesRefusedAttachments: true,
      compatibilityKey: () => ['workbuddy-native', name],
      contextWindow: (model) => [...runtime.catalogs.values()].flatMap((catalog) => catalog.models)
        .find((row) => row.id === model)?.contextWindow,
      listModels: async () => {
        const requested = host.currentEntry?.() ?? normalized;
        const saved = resolveEndpoint(runtime).entry;
        const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
        const publish = saved && canonical(normalizeEntry(saved)) === canonical(normalizeEntry(requested));
        return (await runtime.refreshModels(requested, { publish: Boolean(publish) })).models
          .map(({ id, displayName, contextWindow, maxOutputTokens, inputImages }) =>
            ({ id, displayName, contextWindow, maxOutputTokens, inputImages }));
      },
    };
  },
};
export default WORKBUDDY_PROVIDER;
