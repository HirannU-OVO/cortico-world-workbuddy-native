import { forceSystemHead, forceNeutralHead, perturbChannelFingerprints } from './vendor/body.js';

/**
 * 4-rung same-account rescue ladder for WorkBuddy gateway channel-gate refusals (11128).
 * Each rung is only emitted if it mutates the body relative to prior attempts.
 */
export function rescueRungs(rawBodyJson) {
  if (typeof rawBodyJson !== 'string' || !rawBodyJson) return [];
  const rungs = [];
  const seen = new Set([rawBodyJson]);

  const forced = forceSystemHead(rawBodyJson);
  if (forced !== undefined && !seen.has(forced)) {
    seen.add(forced);
    rungs.push({ name: 'forceSystemHead', body: forced });
  }

  const base = forced ?? rawBodyJson;
  const sparse = perturbChannelFingerprints(base, false);
  if (sparse !== undefined && !seen.has(sparse)) {
    seen.add(sparse);
    rungs.push({ name: 'sparsePerturb', body: sparse });
  }

  const dense = perturbChannelFingerprints(base, true);
  if (dense !== undefined && !seen.has(dense)) {
    seen.add(dense);
    rungs.push({ name: 'densePerturb', body: dense });
  }

  const neutral = forceNeutralHead(base);
  if (neutral !== undefined && !seen.has(neutral)) {
    seen.add(neutral);
    rungs.push({ name: 'forceNeutralHead', body: neutral });
  }

  return rungs;
}
