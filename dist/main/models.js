import { WorkBuddyError } from './errors.js';
import { parseMultiplier, parsePriceDocument, resolvePrices } from './prices.js';

const MEDIA_TAGS = new Set(['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video']);
const FREE_LABEL_RE = /(?:限免|免费|\bfree\b)/i;

function resolveModelPricing(row, rawPrice, resPrice) {
  const promos = (rawPrice?.promos ?? []).map((raw, idx) => ({
    ...raw,
    state: resPrice?.promos?.[idx]?.state ?? 'unknown',
  }));
  const discountPromo = resPrice?.promoId ? promos.find((promo) => promo.id === resPrice.promoId) ?? null : null;
  const activePromotion = discountPromo ?? promos.find((promo) => promo.source === 'promotion' && promo.state === 'active') ?? null;
  const baseMultiplier = resPrice?.baseMultiplier ?? (Number.isFinite(row.creditMultiplier) && row.creditMultiplier >= 0
    ? row.creditMultiplier : parseMultiplier(row.credits));
  const effectiveMultiplier = resPrice?.effectiveMultiplier ?? baseMultiplier;
  const isFree = baseMultiplier === 0;
  const hasFreePromo = Boolean(activePromotion && (
    activePromotion.discount?.multiplier === 0 ||
    activePromotion.discount?.factor === 0 ||
    FREE_LABEL_RE.test(activePromotion.label)
  ));
  const isTimedFree = (effectiveMultiplier === 0 && baseMultiplier !== 0) || hasFreePromo;
  const promoLabel = activePromotion?.label ?? null;
  const promoValidUntil = activePromotion?.schedule?.validUntil ?? null;
  const promoDaily = activePromotion?.schedule?.daily ?? null;
  const hasDiscount = Boolean(discountPromo && effectiveMultiplier !== null);
  return {
    baseMultiplier,
    effectiveMultiplier,
    isFree,
    isTimedFree,
    promoLabel,
    promoValidUntil,
    promoDaily,
    hasDiscount,
  };
}

function disambiguateTag(model, duplicateBaseName) {
  if (model.isTimedFree) {
    return model.promoLabel && /(?:限免|免费)/.test(model.promoLabel) ? model.promoLabel : '限时免费';
  }
  if (model.isFree) return '免费';
  if (model.promoLabel && model.hasDiscount) return `${model.promoLabel} x${model.effectiveMultiplier}`;
  if (duplicateBaseName && model.effectiveMultiplier != null) return `x${model.effectiveMultiplier}`;
  return null;
}

// R/src/upstream.ts:5584-5620,5716-5758; native-modality.ts:127-132: dynamic directory, not a model allowlist.
export function parseModelDirectory(data, keepId, { now = Date.now() } = {}) {
  if (!Array.isArray(data?.models)) throw new WorkBuddyError('protocol');
  const priceDoc = parsePriceDocument(data);
  const resolved = resolvePrices({ ...priceDoc, asOf: new Date(now).toISOString(), stale: false }, now);
  const rawPriceById = new Map(priceDoc.models.map((item) => [item.id, item]));
  const resPriceById = new Map(resolved.models.map((item) => [item.id, item]));

  const byId = new Map();
  for (const row of data.models) {
    if (typeof row?.id !== 'string' || !row.id || row.disabled === true ||
      ['auto', 'default-model'].includes(row.id) ||
      row.tags?.some?.((tag) => MEDIA_TAGS.has(tag)) ||
      !Number.isFinite(row.maxInputTokens) || row.maxInputTokens <= 0 ||
      !Number.isFinite(row.maxOutputTokens) || row.maxOutputTokens <= 0) {
      continue;
    }
    const baseName = typeof row.name === 'string' && row.name ? row.name : row.id;
    const pricing = resolveModelPricing(row, rawPriceById.get(row.id), resPriceById.get(row.id));
    const multiplier = pricing.effectiveMultiplier ?? pricing.baseMultiplier;
    byId.set(row.id, {
      id: row.id,
      baseName,
      displayName: baseName,
      contextWindow: row.maxInputTokens,
      maxOutputTokens: row.maxOutputTokens,
      inputImages: Boolean(row.supportsImages && !row.disabledMultimodal),
      supportsToolCall: Boolean(row.supportsToolCall),
      reasoning: Boolean(row.reasoning),
      baseMultiplier: pricing.baseMultiplier,
      effectiveMultiplier: pricing.effectiveMultiplier,
      ...(multiplier !== null && Number.isFinite(multiplier) && multiplier >= 0 ? { creditMultiplier: multiplier } : {}),
      isFree: pricing.isFree,
      isTimedFree: pricing.isTimedFree,
      promoLabel: pricing.promoLabel,
      promoValidUntil: pricing.promoValidUntil,
      promoDaily: pricing.promoDaily,
      _hasDiscount: pricing.hasDiscount,
    });
  }

  const cli = Array.isArray(data.agents) ? data.agents.find((agent) => agent?.name === 'cli' && Array.isArray(agent.models)) : null;
  const ids = cli?.models.length ? cli.models.filter((id) => typeof id === 'string') : [...byId.keys()];
  const kept = keepId && byId.has(keepId) && !ids.includes(keepId) ? [keepId] : [];
  const models = [...new Set([...ids, ...kept])].map((id) => byId.get(id)).filter(Boolean);
  if (!models.length) throw new WorkBuddyError('protocol');

  const baseCounts = new Map();
  for (const model of models) baseCounts.set(model.baseName, (baseCounts.get(model.baseName) ?? 0) + 1);

  for (const model of models) {
    const duplicate = baseCounts.get(model.baseName) > 1;
    const tag = disambiguateTag({ ...model, hasDiscount: model._hasDiscount }, duplicate);
    if ((model.isTimedFree || duplicate) && tag) {
      model.displayName = `${model.baseName}（${tag}）`;
    }
    delete model._hasDiscount;
  }

  const displayCounts = new Map();
  for (const model of models) displayCounts.set(model.displayName, (displayCounts.get(model.displayName) ?? 0) + 1);
  for (const model of models) {
    if (displayCounts.get(model.displayName) > 1) {
      model.displayName = `${model.displayName} · ${model.id}`;
    }
  }

  return models;
}
