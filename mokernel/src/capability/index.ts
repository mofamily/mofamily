// capability 域导出。
export { defineCapability, type CapabilityManifest, type DefineCapabilityInput, type CapabilityMcp } from './defineCapability.ts';
export { register, heartbeat, unregister, list, registryEntriesDir, type RegistryResult } from './registry.ts';
export { FAMILY_CAPABILITIES, type FamilyCapability } from './capabilities.ts';
export { resolveCapability, type CapabilityProvider, type ResolveCapabilityOptions } from './resolveCapability.ts';
