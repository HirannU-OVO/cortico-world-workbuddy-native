import type { ProviderModule } from 'cortico/providers/base.ts';
import type { LLMProviderEntry, ModelSpec } from 'cortico/core/types.ts';
export const WORKBUDDY_PROVIDER: ProviderModule;
export function normalizeEntry(entry: LLMProviderEntry): LLMProviderEntry;
export function validateModel(entry: LLMProviderEntry, spec: ModelSpec): void;
export default WORKBUDDY_PROVIDER;
