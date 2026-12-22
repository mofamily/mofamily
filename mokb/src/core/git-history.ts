// git 版本历史轨道（V21）——**与墨库变更史分开的两条线**。
//
// 纠正（2026-12-08 用户指出）：git 的提交历史是 **git 的事**，不是墨库的历史轨迹。
//   · 墨库变更史 = 扫描 diff 归因（知识库自身轨迹）→ kb-store.timeline 表。
//   · git 版本历史 = 那个仓库自己发生了什么（谁提交、改了哪几行）→ **独立表 git_commits**。
// 两者对象不同、语义不同、可信度不同——混在一张表里展示等于拿 git 冒充墨库轨迹。
//
// 取数方式：扫描时把 git 提交读进 git_commits 表（游标增量，避免每次开页面都 spawn git），
// 查询走缓存表；git 本身仍是真源，表只是索引（可随时用 collectGitHistory 重算）。
//
// 纪律：全程只读 git（log/diff/rev-parse），不改任何仓库状态、不 commit。

import path from 'node:path';
import type { KbStore } from './kb-store.ts';
import { gitLogFile, gitTopLevel, hasCommits, chunksTouchedBy } from './gitlog.ts';

export interface GitVersionEntry {
  sha: string;
  short: string;
  time: string;
  author: string;
  subject: string;
  repo: string;
  doc_path: string;
  chunk_ids: string[];
  ranges: Array<{ start: number; end: number }>;
}

export interface GitHistoryView {
  doc_path: string;
  /** 如实说明为什么没有 git 版本历史（非仓库 / 空仓库 / 未跟踪 / 尚未采集）。 */
  reason?: string;
  versions: GitVersionEntry[];
}

export interface GitHistorySource {
  root: string;
  prefix: string;
}

/** 找出文档属于哪个源（长前缀优先，防源名互为前缀）。 */
export function sourceOfDoc(docPath: string, sources: GitHistorySource[]): GitHistorySource | null {
  const sorted = [...sources].sort((a, b) => b.prefix.length - a.prefix.length);
  for (const s of sorted) {
    if (s.prefix === '') return s;
    if (docPath.startsWith(`${s.prefix}/`)) return s;
  }
  return null;
}

/** 实时采集某文档的 git 版本（只读；结果供写入 git_commits 表）。
 * since = 上次处理到的 sha → 只取其后的新提交（增量采集，避免每次重拉全部历史）。
 * 不在仓库内 / 空仓库 / 未跟踪 → 如实给出 reason，不返回版本。 */
export async function collectGitHistory(
  store: KbStore,
  docPath: string,
  source: GitHistorySource,
  opts: { since?: string } = {},
): Promise<{ versions: GitVersionEntry[]; reason?: string; repo: string | null }> {
  const rel = docPath.slice(source.prefix ? source.prefix.length + 1 : 0);
  const repoRoot = await gitTopLevel(source.root);
  if (!repoRoot) {
    return { versions: [], reason: '该源不在 git 仓库内——没有 git 版本历史', repo: null };
  }
  if (!(await hasCommits(repoRoot))) {
    return { versions: [], reason: '仓库暂无提交历史——没有 git 版本历史', repo: repoRoot };
  }
  const repoRel = path.relative(repoRoot, path.resolve(source.root, rel)).replace(/\\/g, '/');
  if (repoRel.startsWith('..') || path.isAbsolute(repoRel)) {
    return { versions: [], reason: '该文档不在仓库内——没有 git 版本历史', repo: repoRoot };
  }
  const { commits, reason } = await gitLogFile(repoRoot, repoRel, { since: opts.since });
  if (reason) {
    return { versions: [], reason, repo: repoRoot };
  }
  const chunks = store.chunksOfDoc(docPath);
  const versions: GitVersionEntry[] = commits.map(commit => ({
    sha: commit.sha,
    short: commit.short,
    time: commit.time,
    author: commit.author,
    subject: commit.subject,
    repo: repoRoot,
    doc_path: docPath,
    chunk_ids: chunksTouchedBy(commit.ranges ?? [], chunks),
    ranges: (commit.ranges ?? []).map(r => ({ start: r.start, end: r.end })),
  }));
  return { versions, repo: repoRoot };
}

/** 某文档的 git 版本历史（读缓存表；未采集过则如实说明）。 */
export function gitHistoryOfDoc(store: KbStore, docPath: string, limit = 50): GitHistoryView {
  const versions = store.gitCommitsOfDoc(docPath, limit);
  if (!versions.length) {
    return { doc_path: docPath, reason: '尚未采集该文档的 git 版本历史（扫描一次即可）', versions: [] };
  }
  return { doc_path: docPath, versions };
}
