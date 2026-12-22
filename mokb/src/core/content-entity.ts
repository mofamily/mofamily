// 内容实体与副本（V20）——回答"同一份内容放在多个目录下"的问题。
//
// 现状问题：分片按 doc_path 落库（kb.db chunks 表），zg 按源各自建索引。于是同一份内容
// 被复制/同步到另一个目录时——库里有两条分片（两个 doc_path）、图谱里是两个互不相识的
// 文档节点、检索会命中两次而用户只想要一个答案。git 也帮不上忙：git 按路径记历史，
// 同一份内容在两个目录 = 两条互不相干的历史线。
//
// 方案：内容指纹（content hash）→ 内容实体（content entity）+ 副本清单（copies）。
//   · 文件级实体：文件内容 sha1（scanner.contentHash 已有）→ 整份文件被复制到别处
//   · 分片级实体：归一化后分片内容 sha1 → 同一段落在多个文件里重复出现
// 实体 + 副本让"这是同一份东西"成为可查询的事实：检索可去重、图谱可连副本边、
// UI 可列出副本位置。
//
// 纪律：确定性（同样的内容永远同一个 hash）、零幻觉（不猜"相似"——近似重复需向量层，
// 本模块只认精确指纹）；owner 标记 + 原子写沿用家族纪律（写盘口在 kb-store）。

import { createHash } from 'node:crypto';
import type { ChunkRow } from './kb-store.ts';

export type ContentKind = 'file' | 'chunk';

export interface ContentEntity {
  id: string;            // content:file:<sha1> | content:chunk:<sha1>
  kind: ContentKind;
  hash: string;
  canonical_path: string; // 首个出现的文档路径（按 doc_path 升序取，结果稳定可复现）
  created_at: string;
  owner: string;
}

export interface ContentCopy {
  entity_id: string;
  doc_path: string;
  section: string | null;
  line_start: number;
  line_end: number;
  updated_at: string;
}

/** 归一化后再算指纹：统一换行、去行尾空白、折叠行内连续空白、压缩空行。
 * 目的——同一段内容在不同文件里因缩进/换行风格不同也应判为同一份。 */
export function normalizeForHash(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 分片内容的归一化指纹（同一段落跨文件可对齐）。 */
export function chunkContentHash(content: string): string {
  return createHash('sha1').update(normalizeForHash(content)).digest('hex');
}

/** 内容实体 id（可寻址）。 */
export function contentEntityId(kind: ContentKind, hash: string): string {
  return `content:${kind}:${hash}`;
}

/** 从分片行构建内容实体与副本清单。
 *  文件级：chunks.hash 即文件内容 sha1（scanner.contentHash）——同一文件多处副本 = 同一实体。
 *  分片级：归一化内容 sha1——同一段落出现在多个文件 = 同一实体。
 * 排序稳定：doc_path 升序 + 行号升序 → canonical_path 与副本顺序可复现（截图/测试可断言）。 */
export function buildContentEntities(
  rows: ChunkRow[],
  owner: string,
  now = new Date().toISOString(),
): { entities: ContentEntity[]; copies: ContentCopy[] } {
  const entities = new Map<string, ContentEntity>();
  const copies = new Map<string, ContentCopy>();

  const fileHashes = new Map<string, string>();
  for (const row of rows) {
    if (!fileHashes.has(row.doc_path)) fileHashes.set(row.doc_path, row.hash);
  }
  for (const docPath of [...fileHashes.keys()].sort((a, b) => a.localeCompare(b))) {
    const hash = fileHashes.get(docPath);
    if (!hash) continue;
    const id = contentEntityId('file', hash);
    if (!entities.has(id)) {
      entities.set(id, { id, kind: 'file', hash, canonical_path: docPath, created_at: now, owner });
    }
    copies.set(`${id}|${docPath}|`, {
      entity_id: id, doc_path: docPath, section: null, line_start: 0, line_end: 0, updated_at: now,
    });
  }

  const sorted = [...rows].sort((a, b) => a.doc_path.localeCompare(b.doc_path) || a.line_start - b.line_start);
  for (const row of sorted) {
    const hash = chunkContentHash(row.content);
    const id = contentEntityId('chunk', hash);
    if (!entities.has(id)) {
      entities.set(id, { id, kind: 'chunk', hash, canonical_path: row.doc_path, created_at: now, owner });
    }
    const key = `${id}|${row.doc_path}|${row.section ?? ''}`;
    if (!copies.has(key)) {
      copies.set(key, {
        entity_id: id, doc_path: row.doc_path, section: row.section,
        line_start: row.line_start, line_end: row.line_end, updated_at: now,
      });
    }
  }

  return { entities: [...entities.values()], copies: [...copies.values()] };
}

/** 副本分组：同一实体出现在 ≥2 个文档 → 重复内容组（按文档数降序）。 */
export function groupDuplicates(
  entities: ContentEntity[],
  copies: ContentCopy[],
): Array<{ entity_id: string; kind: ContentKind; hash: string; canonical_path: string; docs: string[] }> {
  const byEntity = new Map<string, string[]>();
  for (const copy of copies) {
    const docs = byEntity.get(copy.entity_id) ?? [];
    if (!docs.includes(copy.doc_path)) docs.push(copy.doc_path);
    byEntity.set(copy.entity_id, docs);
  }
  const groups: Array<{ entity_id: string; kind: ContentKind; hash: string; canonical_path: string; docs: string[] }> = [];
  for (const [entityId, docs] of byEntity) {
    if (docs.length < 2) continue;
    const entity = entities.find(e => e.id === entityId);
    if (!entity) continue;
    groups.push({
      entity_id: entityId, kind: entity.kind, hash: entity.hash,
      canonical_path: entity.canonical_path, docs: [...docs].sort((a, b) => a.localeCompare(b)),
    });
  }
  return groups.sort((a, b) => b.docs.length - a.docs.length || a.entity_id.localeCompare(b.entity_id));
}

/** 检索去重：同内容实体只留首条命中（rank 最靠前），其余副本并入 copies 供 UI 展示。
 * 命中按 zg 的相关性顺序进来——首个即最优，故保留首个。 */
export function dedupeHitsByContent<T extends { doc_path: string }>(
  hits: T[],
  entityOfDoc: (docPath: string) => string | null,
): { hits: T[]; merged: Array<{ hit: T; entity_id: string; merged_docs: string[] }> } {
  const kept: T[] = [];
  const merged: Array<{ hit: T; entity_id: string; merged_docs: string[] }> = [];
  const seen = new Map<string, number>(); // entity_id → kept 下标
  for (const hit of hits) {
    const entityId = entityOfDoc(hit.doc_path);
    if (!entityId) {
      kept.push(hit);
      continue;
    }
    const at = seen.get(entityId);
    if (at === undefined) {
      seen.set(entityId, kept.length);
      kept.push(hit);
      merged.push({ hit, entity_id: entityId, merged_docs: [] });
    } else {
      merged[at].merged_docs.push(hit.doc_path);
    }
  }
  return { hits: kept, merged };
}
