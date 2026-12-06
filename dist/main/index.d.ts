import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import type { ProviderModule } from 'cortico/providers/base.ts';
import type { LLMProviderEntry } from 'cortico/core/types.ts';
export interface NativeWorkBuddyHost {
  encryptString(value: string): Uint8Array;
  decryptString(value: Uint8Array): string;
  isEncryptionAvailable(): boolean;
  encryptionBackend?(): string;
  openExternal(url: string): Promise<unknown>;
  canOpenExternal?: boolean;
  identity(): { pid: number; type: string };
  /** Only a trusted in-process host or an offline fixture may inject transport. */
  fetchImpl?: typeof fetch;
  /** A trusted saved-entry reader; Provider previews never bind this as shared configuration. */
  currentEntry?(name: string): LLMProviderEntry | undefined;
}
export interface WorkBuddySection extends WorldSection { endpoint: string }
export const WORKBUDDY: WorldDefinition<WorkBuddySection>;
export const WORKBUDDY_PROVIDER: ProviderModule;
export function configureNativeHost(host: NativeWorkBuddyHost): void;
export default WORKBUDDY;
