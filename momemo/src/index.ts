// momemo 域导出（M1+T1.3）。
export { MemoryStore, type MemoryQuery, type MemoryStats } from './core/store.ts';
export {
  VectorIndex,
  pseudoEmbedding,
  MEMORY_COLLECTION,
  MEMORY_COLLECTION_DDL,
  MEMORY_FIELDS,
  type EmbedFn,
  type VectorHit,
} from './core/vector.ts';
export { embedText, poolClsNormalized, EMBED_MODEL, EMBED_DIMENSION } from './core/embedding.ts';
export {
  parseRawJsonBlock,
  memoryTextToEntries,
  collectWorkbuddyMemory,
  workbuddyMemoryPaths,
  type WorkbuddyMemoryPaths,
} from './adapters/workbuddy.ts';
export { readDisplayNames } from './read/display-names.ts';
