// 向量索引：zvec collection 的建表与读写封装（momemo M1→M2 核心层）。
// 建表参数（"建表脚本"）：collection=memories，向量字段 embedding（FP32/HNSW/COSINE），
// 标量字段 software/project/owner/confidence/time——与 SQLite entries 表一一对应。
// 墨坊教训（collection-manager.ts #11）：**磁盘是唯一真相源**——存在性判定看磁盘目录，
// 内存缓存重启即清空；ZVecOpen 与磁盘状态无关恒成立，仅磁盘不存在才 ZVecCreateAndOpen 新建。

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { MemoryEntry } from '@mofamily/kernel';

type ZVecModule = typeof import('@zvec/zvec');

let zvecModulePromise: Promise<ZVecModule> | null = null;

/**
 * 原生模块只在真正建表/打开集合时加载，避免 ABI 不兼容或二进制缺失在 main 顶层
 * 导入时裸崩。加载失败不缓存 rejected promise，修复依赖后可在同进程重试。
 */
function loadZvec(): Promise<ZVecModule> {
  zvecModulePromise ??= import('@zvec/zvec').catch(error => {
    zvecModulePromise = null;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      '@zvec/zvec 原生模块加载失败（模块缺失或 Node/Electron ABI 不兼容），向量索引不可用；' +
      '请运行 npm install；若依赖已安装，请为当前 Electron 版本执行 Electron 原生模块重建' +
      '（npm rebuild @zvec/zvec）后重启应用。' +
      `原始错误：${detail}`,
      { cause: error },
    );
  });
  return zvecModulePromise;
}

/** 集合名（目录带 schema 版本：建表参数变更加版本号，旧集合保留不删）。
 * s3：维度 1024（伪向量）→ 512（E1 定案 bge-small-zh-v1.5）。 */
export const MEMORY_COLLECTION = 'memories-s3';
/** 建表参数文档化：任何维度/度量/字段调整都是接口变更，须同步 SQLite 与采集器。 */
export const MEMORY_COLLECTION_DDL = [
  'collection: memories-s3',
  'vector:  embedding  VECTOR_FP32  HNSW / COSINE  dimension=512（E1 定案：bge-small-zh-v1.5 q8 + CLS 池化 + L2 归一化）',
  'scalar:  software STRING · project STRING · owner STRING · confidence STRING · time INT64 · src_id STRING',
  'doc id:  sha1(真源 id) 截 32 hex——zvec 对 id 有长度/字符限制（md: 路径 hex 后仍 Invalid doc），真源 id 存 src_id 随行',
].join('\n');

/** @zvec/zvec v0.4 的稳定标量枚举值；仅类型/文档常量，不触发原生模块加载。
 * 字段契约测试会与已安装 zvec 的运行时枚举逐项核对。 */
const FIELD_DATA_TYPE = { STRING: 2, INT64: 5 } as const;

/** 建表用的标量字段定义（与上表一一对应）。src_id 存真源 id 原文——查询结果借此映射回真源。 */
export const MEMORY_FIELDS = [
  { name: 'software', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'project', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'owner', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'confidence', dataType: FIELD_DATA_TYPE.STRING },
  { name: 'time', dataType: FIELD_DATA_TYPE.INT64 },
  { name: 'src_id', dataType: FIELD_DATA_TYPE.STRING },
];

/** 真源 id → zvec 文档 id：sha1 截 32 hex（64 字符内、全 hex 安全）。 */
function toDocId(id: string): string {
  return createHash('sha1').update(id, 'utf8').digest('hex').slice(0, 32);
}

/** 文本 → 向量（可注入，同步/异步均兼容）。E1 定案后默认接入真模型 embedText（异步）；
 * 测试注入 pseudoEmbedding（同步确定性）。 */
export type EmbedFn = (text: string) => number[] | Promise<number[]>;

export function pseudoEmbedding(text: string, dimension: number): number[] {
  // FNV-1a 播种 + 确定性伪随机——同文本恒同向量，不同文本大概率不同。
  const vec = new Array<number>(dimension).fill(0);
  let seed = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 0x01000193) >>> 0;
    vec[i % dimension] += ((seed >>> ((i % 4) * 8)) & 0xff) / 255;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

export interface VectorHit {
  id: string;
  score: number;
  fields: Record<string, string | number>;
}

/**
 * 向量索引：entries 表的语义检索副本（双写：SQLite 真源先写，这里后写；
 * 本层失败不影响真源——上层记"待索引态"重试）。
 */
export class VectorIndex {
  private readonly basePath: string;
  private readonly dimension: number;
  private readonly embed: EmbedFn;
  private collection: any | null = null;
  private opened = false;

  /**
   * 同进程句柄缓存：dir → collection。
   * zvec 集合带 LOCK 文件——同进程对同一目录重复 ZVecOpen 会 ZVEC_INTERNAL_ERROR
   * （"Can't lock read-write collection"），因此跨实例必须复用句柄。
   * （跨进程由 zvec 自身的锁机制管理：进程退出自动释放。）
   */
  private static handles = new Map<string, any>();

  constructor(basePath: string, dimension: number, embed: EmbedFn) {
    this.basePath = basePath;
    this.dimension = dimension;
    this.embed = embed;
  }

  /** 集合磁盘路径。 */
  private get dir(): string {
    return path.join(this.basePath, MEMORY_COLLECTION);
  }

  /**
   * 幂等建表（ensureCollection）：同进程已有句柄 → 复用；
   * 磁盘已有集合 → ZVecOpen 打开保留历史；
   * 不存在 → ZVecCreateAndOpen 按 MEMORY_COLLECTION_DDL 建表。
   */
  async ensureCollection(): Promise<void> {
    if (this.opened && this.collection) return;
    if (VectorIndex.handles.has(this.dir)) {
      this.collection = VectorIndex.handles.get(this.dir);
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
        name: MEMORY_COLLECTION,
        vectors: {
          name: 'embedding',
          dataType: ZVecDataType.VECTOR_FP32,
          dimension: this.dimension,
          indexParams: {
            metricType: ZVecMetricType.COSINE,
            indexType: ZVecIndexType.HNSW,
          },
        } as never,
        fields: MEMORY_FIELDS.map(f => ({ name: f.name, dataType: f.dataType })) as never,
      } as never);
      this.collection = ZVecCreateAndOpen(this.dir, schema);
    }
    VectorIndex.handles.set(this.dir, this.collection);
    this.opened = true;
  }

  /** 写入/更新一条记忆的向量（幂等：先删同 id 再插入）。 */
  async upsert(entry: MemoryEntry): Promise<void> {
    await this.ensureCollection();
    const docId = toDocId(entry.id);
    const vector = await this.embed(entry.content);
    try { this.collection?.deleteSync?.([docId]); } catch { /* 无删除 API 或 id 不存在——插入覆盖 */ }
    this.collection.insertSync([{
      id: docId,
      vectors: { embedding: vector },
      fields: {
        software: entry.software,
        project: entry.project,
        owner: entry.owner,
        confidence: entry.confidence,
        time: new Date(entry.time).getTime(),
        src_id: entry.id,
      },
    }]);
  }

  /** 语义查询：query 文本 → 向量 → topK 命中（id = fields.src_id 真源 id）。
   * score 语义：zvec COSINE 原始返回的是「距离」（0=完全一致，实测确认）——
   * 本层统一换算为「相似度」（1-距离，越大越相关），与 E1 probe 纯 JS 余弦一致
   * （实测：改写句 zvec 换算 0.9054 = probe 0.9054）。 */
  async search(query: string, topk = 10): Promise<VectorHit[]> {
    await this.ensureCollection();
    const results = this.collection.querySync({
      fieldName: 'embedding',
      vector: await this.embed(query),
      topk,
    });
    return (results ?? []).map((r: { id: unknown; score: unknown; fields?: Record<string, string | number> }) => ({
      id: String(r.fields?.src_id ?? r.id),
      score: Math.max(0, Math.min(1, 1 - Number(r.score))),
      fields: r.fields ?? {},
    }));
  }

  /** 摘除一条（条目归档/删除时调用）。 */
  async remove(id: string): Promise<void> {
    await this.ensureCollection();
    try { this.collection?.deleteSync?.([toDocId(id)]); } catch { /* API 不可用或 id 不存在 */ }
  }

  /** 集合内文档数（listSync 可用时精确；不可用时零向量 query 兜底——墨坊 collection-manager 同款）。 */
  async count(): Promise<number> {
    await this.ensureCollection();
    if (typeof this.collection?.listSync === 'function') return this.collection.listSync().length;
    // ZVecOpen 打开的集合可能无 listSync——零向量 query 兜底（返回前 10000 条）
    const zero = new Array(this.dimension).fill(0);
    const results = this.collection.querySync({ fieldName: 'embedding', vector: zero, topk: 10000 });
    return (results ?? []).length;
  }
}
