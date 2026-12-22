// 向量运行时（V22）——统一索引实例 + 嵌入函数 + 状态探测（可被 service 与 Electron 壳共用）。
//
// 纪律：
//   · 索引落在**数据目录**（%APPDATA%\MoFamily\mokb\vectors），不在源码树里；
//   · 嵌入函数可注入（生产用真模型；单测用 pseudoEmbedding）；
//   · 状态如实：原生模块/模型不可用 → enabled=false + reason，**不假装可用**。

import path from 'node:path';
import type { KbStore } from './kb-store.ts';
import { ChunkVectorIndex, KB_CHUNK_COLLECTION, probeVectorRuntime } from './vector-index.ts';
import { embedText } from './embedding.ts';

export type EmbedFn = (text: string) => number[] | Promise<number[]>;

let embed: EmbedFn = embedText;
let index: ChunkVectorIndex | null = null;
let indexDir = '';

/** 注入嵌入函数（单测用；生产不调用）。 */
export function setVectorEmbedding(fn: EmbedFn): void {
  embed = fn;
  index = null;
  indexDir = '';
}

/** 统一索引实例（按数据目录缓存——zvec 集合带 LOCK，同进程必须复用句柄）。
 *  ⚠ 护栏：内存库（无文件）没有自己的数据目录——此时若建索引会写进**生产目录**
 *  （%APPDATA%\MoFamily\mokb\vectors）。这种情况直接拒绝（明确报错），不做静默写入。 */
export function getVectorIndex(store: KbStore): ChunkVectorIndex {
  if (!store.hasFile()) {
    throw new Error('向量索引需要一个持久化库（内存库没有数据目录，写索引会污染生产数据目录）——请用 KbStore.open(<file>)');
  }
  const dir = path.join(store.dataDir(), 'vectors');
  if (!index || indexDir !== dir) {
    index = new ChunkVectorIndex(dir, embed);
    indexDir = dir;
  }
  return index;
}

export interface VectorRuntimeStatus {
  /** 向量检索是否可用（原生模块 + 模型就绪）。 */
  enabled: boolean;
  /** 集合内向量条数（不可用时 null）。 */
  indexed: number | null;
  collection: string;
  runtime: string;
  modulesAbi: string | null;
  /** 不可用原因（如实）。 */
  reason?: string;
  /** 嵌入模型与维度（口径说明）。 */
  embedding: { model: string; dimension: number; local: true };
}

/** 状态探测：原生模块能否在当前运行时加载 + 集合规模。 */
export async function vectorStatus(store: KbStore): Promise<VectorRuntimeStatus> {
  const probe = await probeVectorRuntime();
  const base: VectorRuntimeStatus = {
    enabled: probe.available,
    indexed: null,
    collection: KB_CHUNK_COLLECTION,
    runtime: probe.runtime,
    modulesAbi: probe.modulesAbi,
    embedding: { model: 'onnx-community/bge-small-zh-v1.5-ONNX', dimension: 512, local: true },
  };
  if (!probe.available) {
    return { ...base, reason: probe.reason ?? '向量运行时不可用' };
  }
  try {
    const count = await getVectorIndex(store).count();
    return { ...base, indexed: count };
  } catch (error) {
    return { ...base, enabled: false, reason: (error as Error).message };
  }
}
