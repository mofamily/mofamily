// 混合检索（V22）——zvec 跨源向量 + zg 关键词/BM25 → RRF 合并。
//
// 为什么是混合而不是二选一：
//   · zg（关键词/BM25 + 向量）**每源一个索引**，跨源靠"逐源查询再按 rank 拼"——源一多，
//     全局排序失真、跨源同义内容互相稀释；且它按源目录建索引，无法给"全局 topK"。
//   · zvec 统一集合给的是**跨源全局 topK**，但纯向量对"精确关键词/文件名/代码符号"召回弱。
//   · 两路分数不可比（余弦相似度 vs zg 的排名）→ 用 **RRF**（Reciprocal Rank Fusion）
//     只看名次不看分数：score = Σ 1/(k + rank)，k=60（标准取值）。
//
// 降级纪律：向量路不可用（原生模块缺失/ABI 不兼容/模型缺失）→ **只用 zg**，
//           并如实标注 degraded + 原因——不假装是混合检索，不静默降级。

import type { KbStore } from './kb-store.ts';
import { zgQueryAll, type ZgHit, type ZgSourceLike } from './zg.ts';
import type { ChunkVectorIndex } from './vector-index.ts';

export type HybridSource = 'vector' | 'keyword';

export interface HybridHit extends ZgHit {
  /** 命中来自哪几路。 */
  sources: HybridSource[];
  /** RRF 融合分（仅用于排序，不对外当相似度解读）。 */
  rrf: number;
}

export interface HybridSearchOptions {
  query: string;
  topk?: number;
  /** zg 源清单（逐源关键词检索）。 */
  sources: ZgSourceLike[];
  /** 跨源统一向量索引（缺省/不可用 → 降级为纯关键词）。 */
  index?: ChunkVectorIndex | null;
  store: KbStore;
  /** 源过滤（prefix）。 */
  prefixes?: string[];
}

export interface HybridSearchResult {
  hits: HybridHit[];
  /** 是否降级（true = 只有关键词路）。 */
  degraded: boolean;
  /** 如实说明（降级原因 / 两路命中数）。 */
  note: string;
  vectorHits: number;
  keywordHits: number;
}

const RRF_K = 60;

/** 向量命中 → ZgHit 形状（回查真源拿 doc_path/行号/预览）。 */
function vectorHitsToZg(store: KbStore, hits: Array<{ id: string; score: number; fields: Record<string, string | number> }>): ZgHit[] {
  const rows = store.chunksByIds(hits.map(h => h.id));
  const rowById = new Map(rows.map(r => [r.id, r]));
  const out: ZgHit[] = [];
  hits.forEach((hit, index) => {
    const row = rowById.get(hit.id);
    if (!row) return; // 向量库里有、SQLite 里没有（已删文档的残留索引）——跳过
    out.push({
      rank: index + 1,
      doc_path: row.doc_path,
      line_start: row.line_start,
      line_end: row.line_end,
      heading: row.section ?? '',
      heading_level: 0,
      scope: '',
      preview: row.content.slice(0, 160),
    });
  });
  return out;
}

/** 混合检索：向量（跨源全局）+ 关键词（逐源）→ RRF 合并。 */
export async function hybridSearch(opts: HybridSearchOptions): Promise<HybridSearchResult> {
  const topk = opts.topk ?? 7;
  const pool = Math.max(topk * 3, 15);

  // ① 关键词路（zg）：逐源并行，单源失败不阻塞其它源
  let keyword: ZgHit[] = [];
  try {
    keyword = await zgQueryAll(opts.sources, opts.query, pool);
  } catch (error) {
    keyword = [];
    if (!opts.index) {
      return {
        hits: [], degraded: true, note: `关键词检索也失败：${(error as Error).message}`,
        vectorHits: 0, keywordHits: 0,
      };
    }
  }

  // ② 向量路（zvec 统一集合）：一次查询跨全部源
  let vector: ZgHit[] = [];
  let degraded = false;
  let note = '';
  if (opts.index) {
    try {
      const raw = await opts.index.search(opts.query, pool, { prefixes: opts.prefixes });
      vector = vectorHitsToZg(opts.store, raw);
    } catch (error) {
      degraded = true;
      note = `向量路不可用（${(error as Error).message}）——已降级为纯关键词检索`;
    }
  } else {
    degraded = true;
    note = '未启用向量索引（原生模块/模型不可用）——已降级为纯关键词检索';
  }

  // ③ RRF 合并（只看名次，不看分数）
  const merged = new Map<string, HybridHit>();
  const add = (hit: ZgHit, source: HybridSource, rank: number): void => {
    const key = `${hit.doc_path}:${hit.line_start}`;
    const existing = merged.get(key);
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source);
      existing.rrf += 1 / (RRF_K + rank);
      return;
    }
    merged.set(key, { ...hit, rank, sources: [source], rrf: 1 / (RRF_K + rank) });
  };
  keyword.forEach((hit, index) => add(hit, 'keyword', index + 1));
  vector.forEach((hit, index) => add(hit, 'vector', index + 1));

  const hits = [...merged.values()]
    .sort((a, b) => b.rrf - a.rrf || a.doc_path.localeCompare(b.doc_path) || a.line_start - b.line_start)
    .slice(0, topk)
    .map((hit, index) => ({ ...hit, rank: index + 1 }));

  const both = hits.filter(h => h.sources.length > 1).length;
  if (!degraded) {
    note = `混合检索：向量 ${vector.length} 命中 + 关键词 ${keyword.length} 命中 → 合并 ${hits.length} 条（两路同时命中 ${both} 条）`;
  }
  return { hits, degraded, note, vectorHits: vector.length, keywordHits: keyword.length };
}
