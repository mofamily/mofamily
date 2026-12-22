// 近似重复识别（V22）——向量层面的"同一份东西"。
//
// 精确指纹（content-entity.ts）只认**字节级相同**；现实中大量重复是"差一行"、
// "改了个标点"、"换了空格"——它们在指纹眼里是两回事，在人眼里是同一份东西。
// 这里用向量近邻把这类内容聚成"近似重复族"。
//
// 做法：新分片向量 → 在统一集合里查 topK 近邻 → 相似度 ≥ 阈值 → 并查集聚族。
//
// 纪律：
//   · **只跨文档**：同一文档内的相似片段是分片的正常现象，不算重复。
//   · 阈值可配（默认 0.92；墨忆 E1 实测口径：相似对 0.9054 / 无关对 0.2440）。
//   · 族是"近似"的证据，**不是"同一"的断言**——接口与 UI 都如实标注为"近似重复"。
//   · 增量：新分片才参与检测（老分片已在库里，无需重复算）。

import { createHash } from 'node:crypto';
import type { ChunkVectorIndex } from './vector-index.ts';

export interface NearDuplicateCandidate {
  /** 真源 chunk id。 */
  id: string;
  doc_path: string;
  vector: number[];
}

export interface NearDuplicatePair {
  a: string;
  b: string;
  a_doc: string;
  b_doc: string;
  similarity: number;
}

export interface NearDuplicateGroup {
  id: string;
  members: Array<{ chunk_id: string; doc_path: string }>;
  docs: string[];
  /** 族内最小两两相似度（保守值——族里最不像的那一对）。 */
  similarity: number;
  created_at: string;
}

export const NEAR_DUPLICATE_THRESHOLD = 0.92;
/** 每个候选查多少近邻（16 足够覆盖"同一份内容散在几个目录"）。 */
export const NEAR_DUPLICATE_TOPK = 16;

/** 并查集：把近似的分片聚成族。 */
export class UnionFind {
  private readonly parent = new Map<string, string>();

  find(x: string): string {
    const seen = new Set<string>();
    let cur = x;
    while (this.parent.get(cur) !== undefined && this.parent.get(cur) !== cur) {
      if (seen.has(cur)) break; // 环保护（脏数据）
      seen.add(cur);
      cur = this.parent.get(cur)!;
    }
    if (this.parent.get(x) === undefined) this.parent.set(x, x);
    while (this.parent.get(x) !== x) {
      const next = this.parent.get(x)!;
      this.parent.set(x, cur);
      x = next;
    }
    return cur;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // 稳定合并：字典序小的做根——保证同样的输入得到同样的族 id
    if (ra <= rb) this.parent.set(rb, ra);
    else this.parent.set(ra, rb);
  }

  groups(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const key of this.parent.keys()) {
      const root = this.find(key);
      const list = out.get(root) ?? [];
      list.push(key);
      out.set(root, list);
    }
    return out;
  }
}

/** 族 id：成员 id 排序后取 sha1 前 12 hex（确定性——同样的内容得到同样的族）。 */
export function groupIdOf(members: string[]): string {
  const sorted = [...members].sort();
  return `near:${createHash('sha1').update(sorted.join('|'), 'utf8').digest('hex').slice(0, 12)}`;
}

/** 近似重复检测：候选分片 → 近邻对 → 并查集 → 族。
 * 返回的族只含**跨文档**成员（同一文档内的相似片段被排除）。 */
export async function detectNearDuplicates(
  index: ChunkVectorIndex,
  candidates: NearDuplicateCandidate[],
  opts: { threshold?: number; topk?: number; now?: string } = {},
): Promise<{ pairs: NearDuplicatePair[]; groups: NearDuplicateGroup[] }> {
  const threshold = opts.threshold ?? NEAR_DUPLICATE_THRESHOLD;
  const topk = opts.topk ?? NEAR_DUPLICATE_TOPK;
  const now = opts.now ?? new Date().toISOString();
  const docOf = new Map(candidates.map(c => [c.id, c.doc_path]));

  const pairs: NearDuplicatePair[] = [];
  const uf = new UnionFind();
  for (const candidate of candidates) {
    const neighbors = await index.searchByVector(candidate.vector, topk);
    for (const neighbor of neighbors) {
      if (neighbor.id === candidate.id) continue;
      const neighborDoc = String(neighbor.fields?.doc_path ?? docOf.get(neighbor.id) ?? '');
      // 只跨文档比较
      if (!neighborDoc || neighborDoc === candidate.doc_path) continue;
      if (neighbor.score < threshold) continue;
      pairs.push({
        a: candidate.id, b: neighbor.id,
        a_doc: candidate.doc_path, b_doc: neighborDoc,
        similarity: Number(neighbor.score.toFixed(4)),
      });
      uf.union(candidate.id, neighbor.id);
    }
  }

  const groups: NearDuplicateGroup[] = [];
  for (const [, members] of uf.groups()) {
    if (members.length < 2) continue;
    const docs = [...new Set(members.map(id => docOf.get(id) ?? ''))].filter(Boolean);
    if (docs.length < 2) continue; // 只跨文档才算重复
    // 族内最小相似度（保守值）
    let min = 1;
    for (const pair of pairs) {
      if (members.includes(pair.a) && members.includes(pair.b)) {
        min = Math.min(min, pair.similarity);
      }
    }
    groups.push({
      id: groupIdOf(members),
      members: members.map(id => ({ chunk_id: id, doc_path: docOf.get(id) ?? '' })),
      docs: docs.sort(),
      similarity: min,
      created_at: now,
    });
  }
  groups.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
  return { pairs, groups };
}
