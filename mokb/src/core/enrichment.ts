// 扫描后富化（V21）——两类"跨文件 / 跨目录"的知识，各归各的轨道。
//
// ① 内容实体（content-entity.ts）：同一份内容出现在多个目录 → 一个实体 + 多条副本。
//    解决的问题：分片按 doc_path 落库 + zg 按源各自建索引 ⇒ 同一份内容在两个目录
//    就是两条分片、两个互不相识的图节点、检索命中两次。实体 + 副本把"这是同一份东西"
//    变成可查询的事实。
//
// ② git 版本历史（git-history.ts）：**独立轨道**——写进 git_commits 表，**不写 timeline**。
//    墨库变更史（timeline）是扫描 diff 归因（知识库自身轨迹）；git 版本历史是 git 的事。
//    两者混流 = 拿 git 冒充墨库轨迹（2026-12-08 用户纠正）。
//
// 纪律：
//   · git 是加速器不是硬依赖——非 git 目录 / 空仓库 / 未跟踪文件 → 如实回报原因，
//     快照模式继续生效（两条归因并存，互不覆盖）。
//   · 行区间以"该提交当时的版本"为准，与当前分片行区间求交是近似（分片行号会随编辑漂移）——
//     归属表达"这次提交大概率触及了这一片"，用于变更史线索，不作为精确证据。
//   · 增量：每文件记一个游标（path → 最后处理的 sha），下次只归因新提交。
//   · git 全程只读——不改任何仓库状态、不 commit（提交由受管目录的入库批次负责，core/managed-repo.ts）。

import path from 'node:path';
import { OWNER } from '@mofamily/kernel';
import type { KbStore } from './kb-store.ts';
import { buildContentEntities, groupDuplicates, chunkContentHash } from './content-entity.ts';
import { collectGitHistory, sourceOfDoc, type GitHistorySource } from './git-history.ts';
import { gitTopLevel, hasCommits } from './gitlog.ts';
import { detectNearDuplicates, type NearDuplicateCandidate } from './near-duplicate.ts';
import type { ChunkVectorIndex } from './vector-index.ts';

export interface EnrichSource {
  root: string;
  prefix: string;
}

export interface EnrichOptions {
  sources: EnrichSource[];
  /** 本次扫描有变更的文档（库内 doc_path）。用于把 git 采集限定在真正变了的文件上。 */
  changed?: string[];
  persist?: boolean;
  now?: string;
  /** V22：跨源向量索引（缺省 = 不做向量富化）。 */
  vector?: VectorEnrichOptions | null;
}

/** V22：向量富化配置。 */
export interface VectorEnrichOptions {
  index: ChunkVectorIndex;
  embed: (text: string) => number[] | Promise<number[]>;
  /** 只索引这些文档（缺省 = 全量）。 */
  docPaths?: string[];
  /** 是否检测近似重复（默认开）。 */
  detectNear?: boolean;
  /** 近似重复阈值（默认 0.92）。 */
  threshold?: number;
}

export interface EnrichResult {
  content: { entities: number; copies: number; duplicateGroups: number };
  git: {
    files: number;
    commits: number;
    versions: number;
    /** 如实说明哪些文件/源没能采集 git 版本、为什么。 */
    skipped: Array<{ path: string; reason: string }>;
  };
  /** V22：向量富化结果（未启用时为空）。 */
  vector: {
    enabled: boolean;
    indexed: number;
    nearGroups: number;
    reason?: string;
  };
}

/** 扫描后富化：内容实体 + git 版本采集（幂等——可重复调用）。 */
export async function enrich(store: KbStore, opts: EnrichOptions): Promise<EnrichResult> {
  const now = opts.now ?? new Date().toISOString();
  const persist = opts.persist ?? true;
  const changed = new Set(opts.changed ?? []);

  // ── ① 内容实体与副本 ──
  const rows = store.allChunks();
  const { entities, copies } = buildContentEntities(rows, OWNER.mokb, now);
  await store.replaceContentEntities(entities, copies, persist);
  const duplicateGroups = groupDuplicates(entities, copies);

  // ── ② git 版本历史（独立轨道：git_commits 表）──
  const git: EnrichResult['git'] = { files: 0, commits: 0, versions: 0, skipped: [] };
  const sources: GitHistorySource[] = opts.sources;
  for (const source of sources) {
    const label = source.prefix || source.root;
    const repoRoot = await gitTopLevel(source.root);
    if (!repoRoot) {
      git.skipped.push({ path: label, reason: '不在 git 仓库内——如实回落快照模式' });
      continue;
    }
    if (!(await hasCommits(repoRoot))) {
      git.skipped.push({ path: label, reason: '仓库暂无提交历史——git 版本不可用，回落快照模式' });
      continue;
    }

    const rels = store.docsList()
      .filter(d => (source.prefix ? d.doc_path.startsWith(`${source.prefix}/`) : true))
      .map(d => ({ docPath: d.doc_path, rel: d.doc_path.slice(source.prefix ? source.prefix.length + 1 : 0) }));

    for (const { docPath, rel } of rels) {
      const repoRel = path.relative(repoRoot, path.resolve(source.root, rel)).replace(/\\/g, '/');
      if (repoRel.startsWith('..') || path.isAbsolute(repoRel)) continue; // 源在仓库外
      const cursorKey = `git:cursor:${source.prefix}:${rel}`;
      const since = store.getSetting(cursorKey) ?? undefined;
      // 已有游标 = 该文件已采集过；本次只关心"有新提交"或"本次扫描有变更"的文件。
      // 无游标 = 首次采集（哪怕文件没变，也要补上历史）。
      if (since && !changed.has(docPath)) continue;

      const collected = await collectGitHistory(store, docPath, source, { since });
      if (collected.reason) {
        // 游标失效自愈：历史被改写（rebase / gc / 分支重置）后，旧 sha 不再存在 →
        // `git log <since>..HEAD` 报 unknown/bad revision。此时清掉游标重采一次，
        // 否则该文件会被永久跳过（游标一直指向不存在的 sha）。
        if (since && /unknown revision|bad revision|not a valid object/i.test(collected.reason)) {
          await store.setSetting(cursorKey, '', false);
          const retry = await collectGitHistory(store, docPath, source);
          if (retry.versions.length) {
            await store.recordGitCommits(retry.versions, false);
            git.versions += retry.versions.length;
            git.commits += retry.versions.length;
            git.files++;
            await store.setSetting(cursorKey, retry.versions[0].sha, false);
            continue;
          }
        }
        git.skipped.push({ path: docPath, reason: collected.reason });
        continue;
      }
      if (!collected.versions.length) continue;
      await store.recordGitCommits(collected.versions, false);
      git.versions += collected.versions.length;
      git.commits += collected.versions.length;
      git.files++;
      // 游标推进到最新提交（git log 按新到旧，首个即最新）
      await store.setSetting(cursorKey, collected.versions[0].sha, false);
    }
  }

  // ── ③ V22：跨源向量索引 + 近似重复识别 ──
  // 失败不阻塞入库：如实回报原因（上层决定是否降级到纯关键词检索）。
  const vector: EnrichResult['vector'] = opts.vector
    ? await enrichVector(store, opts.vector, opts.sources, now)
    : { enabled: false, indexed: 0, nearGroups: 0 };

  if (persist) await store.persist();
  return {
    content: { entities: entities.length, copies: copies.length, duplicateGroups: duplicateGroups.length },
    git,
    vector,
  };
}

/** V22：跨源向量索引 + 近似重复识别（增量：只索引指定文档；缺省全量）。
 * 失败不阻塞入库——如实回报原因，由上层决定降级策略。 */
async function enrichVector(
  store: KbStore,
  opts: VectorEnrichOptions,
  sources: EnrichSource[],
  now: string,
): Promise<EnrichResult['vector']> {
  const empty: EnrichResult['vector'] = { enabled: false, indexed: 0, nearGroups: 0 };
  const targets = opts.docPaths?.length
    ? opts.docPaths.flatMap(p => store.chunksOfDoc(p))
    : store.allChunks();
  if (!targets.length) return { ...empty, enabled: true };

  const prefixOf = (docPath: string): string => {
    const match = [...sources].sort((a, b) => b.prefix.length - a.prefix.length)
      .find(s => (s.prefix ? docPath.startsWith(`${s.prefix}/`) : true));
    return match?.prefix ?? '';
  };

  const candidates: NearDuplicateCandidate[] = [];
  let indexed = 0;
  try {
    for (const row of targets) {
      const vector = await opts.embed(row.content);
      await opts.index.upsertChunk({
        id: row.id,
        doc_path: row.doc_path,
        prefix: prefixOf(row.doc_path),
        project: row.project,
        section: row.section,
        content: row.content,
        content_hash: chunkContentHash(row.content),
        time: Date.parse(row.updated_at) || Date.now(),
      }, vector);
      candidates.push({ id: row.id, doc_path: row.doc_path, vector });
      indexed++;
    }
  } catch (error) {
    return { enabled: false, indexed, nearGroups: 0, reason: (error as Error).message };
  }

  let nearGroups = 0;
  if (opts.detectNear !== false && candidates.length) {
    try {
      // 先把**本次涉及文档**的旧族摘掉（它们的结论可能已变），其余族保留——
      // 增量扫描下若全量重建，历史族会被每次扫描清空（V22 回归实锤）。
      const touchedDocs = [...new Set(candidates.map(c => c.doc_path))];
      await store.purgeNearGroupsForDocs(touchedDocs, false);
      const { groups } = await detectNearDuplicates(opts.index, candidates, { threshold: opts.threshold, now });
      await store.mergeNearGroups(groups, false);
      nearGroups = groups.length;
    } catch (error) {
      return { enabled: true, indexed, nearGroups: 0, reason: `近似重复检测失败：${(error as Error).message}` };
    }
  }
  return { enabled: true, indexed, nearGroups };
}

/** 重新导出（供 core 层复用）：把 doc_path 映射到源。 */
export { sourceOfDoc };
