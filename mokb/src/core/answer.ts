// 答案组装器（T2.1）：zg 命中 → 四段式答案（场景 S1 一次返回）。
//   ① 最新内容：zg 命中行所在分片的完整内容（kb.db 对齐——zg 管检索、墨库管关系）
//   ② 时间线：命中文档的变更事件（快照/git 归因）
//   ③ 关联文档：同项目文档（v1 目录即项目；M4 边抽取后升级为真关系边）
//   ④ 路径直达：命中分片精确路径+行号（打开文件用）
// V20 追加：副本信息（同一内容实体在别的目录还有副本）与按内容实体去重（同一份内容只出一段）。

import type { KbStore } from './kb-store.ts';
import type { ZgHit } from './zg.ts';

export interface AnswerChunk {
  doc_path: string;
  heading: string;
  section: string | null;
  content: string;
  line_start: number;
  line_end: number;
  project: string;
  score_rank: number;
}

export interface AssembledAnswer {
  query: string;
  latest: AnswerChunk[];
  timeline: Array<{ chunk_id: string; event: string; time: string; source: string; summary: string; doc_path: string }>;
  related: Array<{ doc_path: string; project: string; chunks: number }>;
  /** V18：逐命中文档的同项目关联（检索分屏按所选文档展示对应关联段）。 */
  relatedByDoc: Record<string, Array<{ doc_path: string; project: string; chunks: number }>>;
  paths: Array<{ doc_path: string; line_start: number; line_end: number }>;
  /** V20：副本信息——同一内容实体还出现在哪些文档（跨目录同一份东西）。 */
  copies: Array<{ entity_id: string; kind: string; canonical_path: string; docs: string[]; doc_path: string }>;
  /** V20：因内容去重被折叠的命中（用户可展开看"这份内容还有几个副本"）。 */
  mergedHits: Array<{ doc_path: string; entity_id: string; merged_docs: string[] }>;
}

/** T2.3 过滤器：文档类型 + 内容变更时间范围（作用于"最新内容"与"路径直达"两段）。
 *  时间口径 = 文档的**内容最近变更时间**（timeline 里 created/updated 的最新一条），
 *  没有变更史的文档回落到入库时间——如实说明，不猜。 */
export interface AnswerFilter {
  docType?: string | null;
  since?: string | null;
  until?: string | null;
}

export function applyAnswerFilter(store: KbStore, answer: AssembledAnswer, filter: AnswerFilter): AssembledAnswer {
  const docType = (filter.docType ?? '').trim();
  const since = (filter.since ?? '').trim();
  const until = (filter.until ?? '').trim();
  if (!docType && !since && !until) return answer;
  const meta = new Map(store.docsList().map(d => [d.doc_path, d]));
  const keep = (docPath: string): boolean => {
    const doc = meta.get(docPath);
    if (!doc) return false; // 文档已删（向量/索引残留）——过滤掉，不给幽灵结果
    if (docType && doc.doc_type !== docType) return false;
    const time = doc.last_change || doc.updated_at;
    if (since && time && time < since) return false;
    if (until && time && time > until) return false;
    return true;
  };
  return {
    ...answer,
    latest: answer.latest.filter(c => keep(c.doc_path)),
    paths: answer.paths.filter(p => keep(p.doc_path)),
  };
}

/** 组装四段式答案：zg 命中（检索）+ kb.db（关系/时间线）一次返回。 */
export function assembleAnswer(store: KbStore, query: string, hits: ZgHit[]): AssembledAnswer {
  const latest: AnswerChunk[] = [];
  const paths: AssembledAnswer['paths'] = [];
  const timeline: AssembledAnswer['timeline'] = [];
  const relatedByDoc: AssembledAnswer['relatedByDoc'] = {};
  const copies: AssembledAnswer['copies'] = [];
  const seenDocs = new Set<string>();
  const keyword = !/\s/.test(query.trim()) && [...query.trim()].length >= 2 && [...query.trim()].length <= 4 ? query.trim().toLocaleLowerCase() : null;

  for (const hit of hits) {
    const rows = store.chunksOfDoc(hit.doc_path);
    if (!rows.length) continue; // zg 命中可能来自已删文档的旧索引，不生成路径或空时间线
    // 命中行所在分片（行区间覆盖命中起点）——最新内容段
    const matched = rows.find(r => hit.line_start >= r.line_start && hit.line_start <= r.line_end);
    // 短关键字只接受字面命中，避免语义相似结果被误认为已删内容仍存在；问句继续走语义检索。
    if (keyword && !rows.some(r => r.content.toLocaleLowerCase().includes(keyword))) continue;
    if (matched && !latest.some(c => c.doc_path === matched.doc_path && c.section === matched.section)) {
      latest.push({
        doc_path: matched.doc_path,
        heading: hit.heading || matched.section || '',
        section: matched.section,
        content: matched.content,
        line_start: matched.line_start,
        line_end: matched.line_end,
        project: matched.project,
        score_rank: hit.rank,
      });
    }
    // 路径直达段（去重）
    const pathKey = `${hit.doc_path}:${hit.line_start}`;
    if (!paths.some(p => `${p.doc_path}:${p.line_start}` === pathKey)) {
      paths.push({ doc_path: hit.doc_path, line_start: hit.line_start, line_end: hit.line_end });
    }
    // 时间线段（每命中文档取最近 5 条；V18 带 doc_path——分屏按所选文档过滤）
    if (!seenDocs.has(hit.doc_path)) {
      seenDocs.add(hit.doc_path);
      for (const e of store.timelineOfDoc(hit.doc_path, 5)) {
        timeline.push({ chunk_id: e.chunk_id, event: e.event, time: e.time, source: e.source, summary: e.summary, doc_path: hit.doc_path });
      }
      relatedByDoc[hit.doc_path] = store.relatedDocs(hit.doc_path, projectOfPath(hit.doc_path));
      // V20：副本信息——同一内容实体还出现在哪些文档（同一份内容被放在多个目录）
      const byEntity = new Map<string, { kind: string; canonical_path: string; docs: string[] }>();
      for (const copy of store.copiesOfDoc(hit.doc_path)) {
        const entry = byEntity.get(copy.entity_id) ?? { kind: copy.kind, canonical_path: copy.canonical_path, docs: [] };
        for (const doc of copy.docs) if (!entry.docs.includes(doc)) entry.docs.push(doc);
        byEntity.set(copy.entity_id, entry);
      }
      for (const [entityId, entry] of byEntity) {
        if (entry.docs.length < 2) continue;
        copies.push({ entity_id: entityId, kind: entry.kind, canonical_path: entry.canonical_path, docs: entry.docs.sort(), doc_path: hit.doc_path });
      }
    }
  }

  // 关联文档段（首个命中文档的同项目邻居——v1 目录即项目；兼容保留）
  const first = hits[0];
  const related = first ? relatedByDoc[first.doc_path] ?? store.relatedDocs(first.doc_path, projectOfPath(first.doc_path)) : [];

  // V20：按内容实体去重（同一份内容在多个目录 → 只出一段，其余折进 mergedHits）
  const mergedHits: AssembledAnswer['mergedHits'] = [];
  const seenEntity = new Map<string, string>();
  const dedupedLatest: AnswerChunk[] = [];
  for (const chunk of latest) {
    const entityId = store.contentEntityOfDoc(chunk.doc_path);
    if (!entityId) { dedupedLatest.push(chunk); continue; }
    const firstDoc = seenEntity.get(entityId);
    if (firstDoc === undefined) {
      seenEntity.set(entityId, chunk.doc_path);
      dedupedLatest.push(chunk);
    } else {
      const folded = mergedHits.find(m => m.entity_id === entityId);
      if (folded) folded.merged_docs.push(chunk.doc_path);
      else mergedHits.push({ doc_path: chunk.doc_path, entity_id: entityId, merged_docs: [chunk.doc_path] });
    }
  }

  return { query, latest: dedupedLatest, timeline, related, relatedByDoc, paths, copies, mergedHits };
}

function projectOfPath(docPath: string): string {
  const segments = docPath.replace(/\\/g, '/').split('/');
  return segments.length > 1 ? segments[0] : '(root)';
}
