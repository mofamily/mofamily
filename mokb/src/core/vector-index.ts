// 跨源统一向量索引（V22）——一个 zvec 集合装下**所有源**的分片向量。
//
// 为什么要统一（与 zg 的差别）：
//   · zg = **每个源一个索引**（以源目录为工作区根），跨源检索靠"逐源查询再按 rank 合并"——
//     源一多就退化成"每个源各拿 topN 再拼"，全局排序失真、跨源同义内容互相稀释。
//   · zvec 统一集合 = **一份全局向量索引**，一次查询跨全部源，返回全局 topK；
//     源过滤变成标量字段过滤（prefix），语义不再被源切碎。
//
// 建表参数（任何调整都是接口变更，须同步 kb-store 与采集器）：
//   collection: kb-chunks-v1        （目录带 schema 版本：改维度/度量/字段就换版本号，旧集合保留）
//   vector:  embedding VECTOR_FP32 HNSW / COSINE dimension=512
//   scalar:  prefix STRING · doc_path STRING · project STRING · section STRING
//            · time INT64 · src_id STRING（真源 chunk id）· content_hash STRING
//
// 纪律：
//   · 原生模块**动态加载 + 优雅降级**：模块缺失/ABI 不兼容 → 上层降级到 zg 检索并如实标注 degraded，
//     不静默假装向量检索可用（墨忆同款教训）。
//   · 集合带 LOCK 文件：同进程对同一目录重复 ZVecOpen 会报 internal error → 句柄必须复用。
//   · **磁盘是唯一真相源**：存在性判定看磁盘目录，内存缓存重启即清空。

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EMBED_DIMENSION } from './embedding.ts';

type ZVecModule = typeof import('@zvec/zvec');

/** 集合名（带 schema 版本）。 */
export const KB_CHUNK_COLLECTION = 'kb-chunks-v1';
/** 建表参数文档化。 */
export const KB_CHUNK_COLLECTION_DDL = [
  'collection: kb-chunks-v1',
  'vector:  embedding  VECTOR_FP32  HNSW / COSINE  dimension=512（bge-small-zh-v1.5 q8 + CLS 池化 + L2 归一化）',
  'scalar:  prefix STRING · doc_path STRING · project STRING · section STRING · time INT64 · src_id STRING · content_hash STRING',
  'doc id:  sha1(真源 chunk id) 截 32 hex（zvec 对 id 有长度/字符限制），真源 id 存 src_id 随行',
].join('\n');

/** zvec v0.4 稳定标量枚举值（仅常量，不触发原生模块加载）。 */
const FIELD_DATA_TYPE = { STRING: 2, INT64: 5 } as const;

export const KB_CHUNK_FIELDS = [
  { name: 'prefix', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'doc_path', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'project', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'section', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'time', dataType: FIELD_DATA_TYPE.INT64 },
  { name: 'src_id', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'content_hash', dataType: FIELD_DATA_TYPE.STRING },
];

let zvecModulePromise: Promise<ZVecModule> | null = null;

/** 原生模块懒加载：失败不缓存 rejected promise（修好依赖后可同进程重试）。 */
export function loadZvec(): Promise<ZVecModule> {
  zvecModulePromise ??= import('@zvec/zvec').catch(error => {
    zvecModulePromise = null;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      '@zvec/zvec 原生模块加载失败（模块缺失或 Node/Electron ABI 不兼容），跨源向量检索不可用；' +
      '请运行 npm install；若依赖已安装，请为当前运行时执行原生模块重建（npm rebuild @zvec/zvec）后重启应用。' +
      `原始错误：${detail}`,
      { cause: error },
    );
  });
  return zvecModulePromise;
}

/** 真源 id → zvec 文档 id：sha1 截 32 hex。 */
export function toDocId(id: string): string {
  return createHash('sha1').update(id, 'utf8').digest('hex').slice(0, 32);
}

export interface VectorHit {
  /** 真源 chunk id（fields.src_id）。 */
  id: string;
  /** 相似度（1 - zvec 距离，0~1，越大越相关）。 */
  score: number;
  fields: Record<string, string | number>;
}

export interface IndexableChunk {
  id: string;
  doc_path: string;
  prefix: string;
  project: string;
  section: string | null;
  content: string;
  content_hash: string;
  time?: number;
}

/**
 * 跨源统一向量索引（所有源共用一个集合）。
 * 嵌入函数可注入（生产用真模型 embedText；单测用 pseudoEmbedding）。
 */
export class ChunkVectorIndex {
  private readonly basePath: string;
  private readonly dimension: number;
  private readonly embed: (text: string) => number[] | Promise<number[]>;
  private collection: any | null = null;
  private opened = false;

  /** 同进程句柄缓存：zvec 集合带 LOCK，重复打开会 internal error。 */
  private static handles = new Map<string, any>();

  constructor(basePath: string, embed: (text: string) => number[] | Promise<number[]>, dimension = EMBED_DIMENSION) {
    this.basePath = basePath;
    this.embed = embed;
    this.dimension = dimension;
  }

  get dir(): string {
    return path.join(this.basePath, KB_CHUNK_COLLECTION);
  }

  /** 幂等建表：同进程已有句柄 → 复用；磁盘有集合 → 打开保留历史；否则按 DDL 新建。 */
  async ensureCollection(): Promise<void> {
    if (this.opened && this.collection) return;
    if (ChunkVectorIndex.handles.has(this.dir)) {
      this.collection = ChunkVectorIndex.handles.get(this.dir);
      this.opened = true;
      return;
    }
    if (existsSync(this.dir)) {
      const { ZVecOpen } = await loadZvec();
      this.collection = ZVecOpen(this.dir);
    } else {
      const { ZVecCollectionSchema, ZVecCreateAndOpen, ZVecDataType, ZVecMetricType, ZVecIndexType } = await loadZvec();
      await fs.mkdir(path.dirname(this.dir), { recursive: true });
      const schema = new ZVecCollectionSchema({
        name: KB_CHUNK_COLLECTION,
        vectors: {
          name: 'embedding',
          dataType: ZVecDataType.VECTOR_FP32,
          dimension: this.dimension,
          indexParams: {
            metricType: ZVecMetricType.COSINE,
            indexType: ZVecIndexType.HNSW,
          },
        } as never,
        fields: KB_CHUNK_FIELDS.map(f => ({ name: f.name, dataType: f.dataType })) as never,
      } as never);
      this.collection = ZVecCreateAndOpen(this.dir, schema);
    }
    ChunkVectorIndex.handles.set(this.dir, this.collection);
    this.opened = true;
  }

  /** 写入/更新一条分片向量（幂等：先删同 id 再插入）。
   * vector 可传入预计算向量（避免调用方重复 embed）。 */
  async upsertChunk(chunk: IndexableChunk, precomputed?: number[]): Promise<void> {
    await this.ensureCollection();
    const docId = toDocId(chunk.id);
    const vector = precomputed ?? await this.embed(chunk.content);
    try { this.collection?.deleteSync?.([docId]); } catch { /* 无删除 API 或 id 不存在——插入覆盖 */ }
    this.collection.insertSync([{
      id: docId,
      vectors: { embedding: vector },
      fields: {
        prefix: chunk.prefix,
        doc_path: chunk.doc_path,
        project: chunk.project,
        section: chunk.section ?? '',
        time: chunk.time ?? Date.now(),
        src_id: chunk.id,
        content_hash: chunk.content_hash,
      },
    }]);
  }

  /** 批量写入（逐条写入，避免一次大批量把原生层打爆；失败逐条如实抛出）。 */
  async upsertChunks(chunks: IndexableChunk[]): Promise<number> {
    for (const chunk of chunks) await this.upsertChunk(chunk);
    return chunks.length;
  }

  /** 摘除某文档的全部分片向量。 */
  async removeDoc(docPath: string): Promise<void> {
    await this.ensureCollection();
    const entries = await this.listEntries(100000);
    const ids = entries.filter(e => String(e.fields?.doc_path ?? '') === docPath).map(e => String(e.id));
    if (!ids.length) return;
    try { this.collection?.deleteSync?.(ids); } catch { /* API 不可用或 id 不存在 */ }
  }

  /** 语义查询：一次查询跨全部源（全局 topK）。
   * score 语义：zvec COSINE 返回的是"距离"（0=完全一致）→ 换算成相似度 1-distance。 */
  async search(query: string, topk = 10, opts: { prefixes?: string[] } = {}): Promise<VectorHit[]> {
    await this.ensureCollection();
    const vector = await this.embed(query);
    const results = this.collection.querySync({
      fieldName: 'embedding',
      vector,
      topk: opts.prefixes?.length ? topk * 4 : topk,
    });
    const hits: VectorHit[] = (results ?? []).map((r: { id: unknown; score: unknown; fields?: Record<string, string | number> }) => ({
      id: String(r.fields?.src_id ?? r.id),
      score: Math.max(0, Math.min(1, 1 - Number(r.score))),
      fields: r.fields ?? {},
    }));
    // 源过滤（prefix 标量字段）——标量过滤在 JS 侧做（zvec 版本间 filter 语法有差异，宁可少依赖）
    const filtered = opts.prefixes?.length
      ? hits.filter(h => opts.prefixes!.includes(String(h.fields?.prefix ?? '')))
      : hits;
    return filtered.slice(0, topk);
  }

  /** 向量查询（给定向量，供近似重复检测用；不经过 embed）。 */
  async searchByVector(vector: number[], topk = 16): Promise<Array<{ id: string; score: number; fields: Record<string, string | number> }>> {
    await this.ensureCollection();
    const results = this.collection.querySync({ fieldName: 'embedding', vector, topk });
    return (results ?? []).map((r: { id: unknown; score: unknown; fields?: Record<string, string | number> }) => ({
      id: String(r.fields?.src_id ?? r.id),
      score: Math.max(0, Math.min(1, 1 - Number(r.score))),
      fields: r.fields ?? {},
    }));
  }

  /** 集合内条目（id + 字段）。优先 listSync；不可用时零向量 query 兜底（墨忆同款）。 */
  async listEntries(limit = 10000): Promise<Array<{ id: string; fields: Record<string, string | number> }>> {
    await this.ensureCollection();
    if (typeof this.collection?.listSync === 'function') {
      return this.collection.listSync().slice(0, limit).map((e: { id: unknown; fields?: Record<string, string | number> }) => ({
        id: String(e.id), fields: e.fields ?? {},
      }));
    }
    const zero = new Array(this.dimension).fill(0);
    const results = this.collection.querySync({ fieldName: 'embedding', vector: zero, topk: limit });
    return (results ?? []).map((r: { id: unknown; fields?: Record<string, string | number> }) => ({
      id: String(r.id), fields: r.fields ?? {},
    }));
  }

  /** 集合内文档数（listSync 精确；不可用时零向量 query 兜底计数）。 */
  async count(): Promise<number> {
    await this.ensureCollection();
    if (typeof this.collection?.listSync === 'function') return this.collection.listSync().length;
    const zero = new Array(this.dimension).fill(0);
    const results = this.collection.querySync({ fieldName: 'embedding', vector: zero, topk: 10000 });
    return (results ?? []).length;
  }
}

/**
 * ABI 探针：原生模块能否在**当前运行时**加载并建一个内存级小集合。
 * 用途：启动时如实报告"向量检索可用 / 不可用（原因）"——不猜、不假装。
 */
export async function probeVectorRuntime(): Promise<{ available: boolean; runtime: string; modulesAbi: string | null; reason?: string }> {
  const runtime = process.versions.electron ? `electron ${process.versions.electron} / node ${process.versions.node}` : `node ${process.versions.node}`;
  try {
    const { ZVecCollectionSchema, ZVecCreateAndOpen, ZVecDataType, ZVecMetricType, ZVecIndexType } = await loadZvec();
    const dir = path.join(await fs.mkdtemp(path.join(process.env.TEMP ?? '.', 'mokb-zvec-probe-')), 'probe');
    const schema = new ZVecCollectionSchema({
      name: 'probe',
      vectors: {
        name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 4,
        indexParams: { metricType: ZVecMetricType.COSINE, indexType: ZVecIndexType.HNSW },
      } as never,
      fields: [{ name: 'src_id', dataType: FIELD_DATA_TYPE.STRING }] as never,
    } as never);
    const collection = ZVecCreateAndOpen(dir, schema);
    collection.insertSync([{ id: 'a'.repeat(32), vectors: { embedding: [1, 0, 0, 0] }, fields: { src_id: 'probe' } }]);
    const hits = collection.querySync({ fieldName: 'embedding', vector: [1, 0, 0, 0], topk: 1 });
    if (!hits || !hits.length) throw new Error('探针查询无返回');
    return { available: true, runtime, modulesAbi: process.versions.modules ?? null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { available: false, runtime, modulesAbi: process.versions.modules ?? null, reason: detail };
  }
}
