// 墨忆 MCP 工具层（T5.4）：纯函数（注入 store + vector），stdio 壳在 mcp/server.ts。
// 检索语义与 main IPC 同款：向量召回 → 归档/标量过滤 → 衰减重排（T5.3）→ 命中计数。
// 差异：MCP 是外部 agent 入口——命中计数同样生效（衰减策略对全入口一致）。

import type { MemoryStore } from '../core/store.ts';
import { rerankHits } from '../core/forget.ts';

/** 最小向量接口（结构化类型：main 传真 VectorIndex，测试传伪实现）。 */
export interface SearchableVector {
  search(query: string, topk: number): Promise<Array<{ id: string; score: number }>>;
}

export interface MomemoToolContext {
  store: MemoryStore;
  vector: SearchableVector;
}

export interface MemorySearchResult {
  query: string;
  count: number;
  results: Array<{
    id: string;
    score: number;
    project: string;
    project_label: string | null;
    software: string;
    time: string;
    confidence: string;
    content: string;
    source_path: string;
  }>;
}

function clampTopk(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, 50) : fallback;
}

export async function memorySearchTool(
  ctx: MomemoToolContext,
  query: string,
  opts: { topk?: number; project?: string; software?: string; includeArchived?: boolean } = {},
): Promise<MemorySearchResult> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('query 必填');
  const topk = clampTopk(opts.topk, 10);
  const hits = await ctx.vector.search(trimmed, topk);
  const entries = ctx.store.getEntries(hits.map(h => h.id));
  const byId = new Map(entries.map(e => [e.id, e]));
  const filtered = hits.flatMap(h => {
    const e = byId.get(h.id);
    if (!e) return [];
    if (!opts.includeArchived && e.archived) return [];
    if (opts.project && e.project !== opts.project) return [];
    if (opts.software && e.software !== opts.software) return [];
    return [{ id: e.id, score: h.score, entry: e }];
  });
  // 衰减重排（T5.3）：score = similarity × recency × frequency
  const meta = ctx.store.hitsOf(filtered.map(f => f.id));
  const reranked = rerankHits(filtered, id => {
    const m = meta[id];
    const entry = byId.get(id);
    if (!m || !entry) return undefined;
    return { time: entry.time, hits: m.hits, lastHitAt: m.lastHitAt };
  });
  // P0-1（2026-11-28 审查实锤）：MCP 是独立进程，sql.js 内存快照 + 全量 atomicWrite
  // 的持久化模型没有跨进程合并——MCP 落一次命中计数会把主进程其后新增/更新的条目
  // 整体回滚掉。MCP 侧一律只读；命中计数改由主进程检索链路（incrementHits）记账。
  return {
    query: trimmed,
    count: reranked.length,
    results: reranked.map(r => ({
      id: r.id,
      score: Number(r.score.toFixed(4)),
      project: r.entry.project,
      project_label: r.entry.project_label ?? null,
      software: r.entry.software,
      time: r.entry.time,
      confidence: r.entry.confidence,
      content: r.entry.content.slice(0, 300),
      source_path: r.entry.source_path,
    })),
  };
}

export function memoryStatsTool(ctx: MomemoToolContext): {
  total: number;
  bySoftware: Record<string, number>;
  byProject: Record<string, number>;
  pendingIndex: number;
  pendingConflicts: number;
} {
  return {
    ...ctx.store.stats(),
    pendingIndex: ctx.store.pendingCount(),
    pendingConflicts: ctx.store.pendingConflictsCount(),
  };
}
