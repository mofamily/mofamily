// git 归因（V20）——落地 FR-4 的 git 模式，把"git 历史天然是变更事件"真正用起来。
//
// 规划来源（本次审计确认这是既有规划里被搁置的项）：
//   · docs/mokb/requirements/需求文档.md FR-4：git 仓库文档用 git log 逐分片归因；
//     非 git 目录用文件快照自建变更史——git 是加速器不是硬依赖。
//   · docs/mokb/dev/开发文档.md T1.0 / T3.1：自 2026-11-19 起标注"暂缓"，原因是
//     仓库无提交历史（当时用户要求开发期不做 git 提交）。实现指南第三节第 3 条已给出设计：
//     "按文件粒度缓存（path → 最后处理 sha），增量扫描只归因新变文件"。
//
// 纪律：
//   · 新侧坐标：行区间一律取 diff 的 "+" 侧（新版本行号），分片行区间与之求交才算被触及。
//   · 根提交用 --root；改名跟随 --follow（并按 name-status 还原该提交时的真实路径）。
//   · 合并提交：diff-tree 默认不展开，回落"与第一父提交比"。
//   · 二进制 / 未跟踪 / 无提交历史的文件：如实给出原因，回落快照模式——绝不猜。
//   · 只读：全部 git 子命令均为只读（log/diff/diff-tree/rev-parse），不改仓库。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface GitRange {
  start: number;   // 新侧起始行（1-based）
  end: number;     // 新侧结束行（1-based，闭区间）
  count: number;   // 新侧行数（0 = 纯删除——新侧无该内容，只记插入点）
}

export interface GitCommit {
  sha: string;
  short: string;
  time: string;      // ISO 8601（%aI）
  author: string;
  parents: string[];
  subject: string;
  /** 该提交时文件的真实路径（跟随改名；未改名=原路径）。 */
  path_at_commit?: string;
  /** 该提交改动的新侧行区间（空 = 合并提交/二进制/无实质差异）。 */
  ranges?: GitRange[];
}

export interface GitLogResult {
  commits: GitCommit[];
  /** 如实说明为什么没有归因（非 git 仓库 / 无提交历史 / git 不可用 等）。 */
  reason?: string;
}

const GIT_TIMEOUT_MS = 30_000;
const FIELD = '\u001f';
const RECORD = '\u001e';

interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

/** 只读执行 git（超时 30s；不用 shell，避免路径注入）。 */
function runGit(cwd: string, args: string[]): Promise<GitRunResult> {
  return new Promise(resolve => {
    execFile(
      'git',
      args,
      { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0,
        });
      },
    );
  });
}

/** 仓库顶层目录（source root 在仓库内子目录时也能定位到真正的仓库根）；非仓库返回 null。 */
export async function gitTopLevel(root: string): Promise<string | null> {
  const r = await runGit(root, ['rev-parse', '--show-toplevel']);
  if (!r.ok) return null;
  const top = r.stdout.trim();
  return top ? path.resolve(top) : null;
}

/** 仓库是否至少有一个提交（空仓库 → git 模式不可用，如实回落快照）。 */
export async function hasCommits(repoRoot: string): Promise<boolean> {
  const r = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  return r.ok && r.stdout.trim().length > 0;
}

/** 解析 git log 的自定义格式输出（\u001e 分记录、\u001f 分字段）。 */
export function parseGitLog(raw: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of raw.split(RECORD)) {
    const text = record.trim();
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const parts = lines[0].split(FIELD);
    if (parts.length < 6) continue;
    const [sha, short, time, author, parentsRaw, subject] = parts;
    if (!sha) continue;
    const commit: GitCommit = {
      sha,
      short: short || sha.slice(0, 7),
      time,
      author,
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      subject,
    };
    // name-status 行（只在 -- <path> 过滤后才有意义）：还原该提交时的文件路径
    for (const line of lines.slice(1)) {
      const m = /^([A-Z])\d*\s+(.+)$/.exec(line.trim());
      if (!m) continue;
      const status = m[1];
      const paths = m[2].split('\t');
      if (status === 'R' && paths.length >= 2) commit.path_at_commit = paths[1];
      else if (status !== 'D' && paths.length >= 1) commit.path_at_commit = paths[0];
    }
    commits.push(commit);
  }
  return commits;
}

/** 解析 diff 的 hunk 头 → 新侧行区间。@@ -a,b +c,d @@ → {start: c, end: c+d-1}。
 * 纯删除（d=0）在新侧不存在对应行 → 记为插入点（start=end=c），不参与分片触及判定。 */
export function parseDiffRanges(diff: string): GitRange[] {
  const out: GitRange[] = [];
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(diff)) !== null) {
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    const end = newCount === 0 ? newStart : newStart + newCount - 1;
    out.push({ start: newStart, end, count: newCount });
  }
  return out;
}

/** 取某提交对某文件的新侧变更行区间。
 * 顺序：diff-tree --root（根提交也能出 diff）→ 合并提交回落"与第一父提交比"。 */
export async function gitChangedRanges(
  repoRoot: string,
  sha: string,
  relPath: string,
  parent?: string,
): Promise<GitRange[]> {
  const tree = await runGit(repoRoot, [
    'diff-tree', '--root', '-p', '--unified=0', '--no-color', '--no-renames', sha, '--', relPath,
  ]);
  const ranges = parseDiffRanges(tree.stdout);
  if (ranges.length) return ranges;
  if (parent) {
    const diff = await runGit(repoRoot, ['diff', '--unified=0', '--no-color', parent, sha, '--', relPath]);
    const fallback = parseDiffRanges(diff.stdout);
    if (fallback.length) return fallback;
  }
  return [];
}

/** 单文件提交史（跟随改名）+ 每个提交的新侧变更行区间。
 *
 * 性能定案（2026-12-08 真实仓库实测）：早期实现是"1 次 log + 每个提交 1 次 diff-tree"，
 * 一个文件 50 次提交就要 51 次 spawn（实测 228ms/文件，首轮回填几百篇就是分钟级）。
 * 改为**一次 `git log -p`** 取全部提交与 diff（输出按提交分段，hunk 头逐段解析），
 * spawn 恒为 1/文件——大仓库首轮回填的量级差别就在这里。
 *
 * since = 上次处理到的 sha → 只取其后的新提交（增量归因）。 */
export async function gitLogFile(
  repoRoot: string,
  relPath: string,
  opts: { since?: string; max?: number } = {},
): Promise<GitLogResult> {
  const args = ['log', '--follow', '-p', '--unified=0', `--format=%x1e%H${FIELD}%h${FIELD}%aI${FIELD}%an${FIELD}%P${FIELD}%s`];
  if (opts.since) args.push(`${opts.since}..HEAD`);
  if (opts.max) args.push('-n', String(opts.max));
  args.push('--', relPath);
  const r = await runGit(repoRoot, args);
  if (!r.ok) {
    const stderr = r.stderr.trim();
    return { commits: [], reason: stderr || `git log 退出码 ${r.code}` };
  }
  const commits = parseGitLogWithDiff(r.stdout);
  for (const commit of commits) {
    if (!commit.ranges) commit.ranges = [];
  }
  return { commits };
}

/** 解析 `git log -p` 输出：每条记录 = 提交头 + 该提交的 diff。
 * 提交头字段以 \u001f 分隔；diff 段里 `diff --git a/<old> b/<new>` 给出该提交时的路径
 * （改名时 old≠new，取 new）；`@@ -a,b +c,d @@` 给出新侧行区间。 */
export function parseGitLogWithDiff(raw: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of raw.split(RECORD)) {
    const text = record.trim();
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const parts = lines[0].split(FIELD);
    if (parts.length < 6 || !parts[0]) continue;
    const [sha, short, time, author, parentsRaw, subject] = parts;
    const commit: GitCommit = {
      sha,
      short: short || sha.slice(0, 7),
      time,
      author,
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      subject,
      ranges: [],
    };
    let ranges: GitRange[] = [];
    for (const line of lines.slice(1)) {
      const diffHeader = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (diffHeader) {
        // 该提交时的文件路径（改名后取新路径）
        commit.path_at_commit = diffHeader[2];
        ranges = [];
        continue;
      }
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        const newStart = Number(hunk[3]);
        const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
        ranges.push({ start: newStart, end: newCount === 0 ? newStart : newStart + newCount - 1, count: newCount });
      }
    }
    commit.ranges = ranges;
    commits.push(commit);
  }
  return commits;
}

/** 行区间与分片求交：被该提交触及的分片 id 列表。
 * 纯删除（count=0）记的是新侧插入点——它落在哪个分片区间内，就说明那个分片被删过内容，
 * 仍算被触及（否则"这次改动删掉了什么"就永远查不到）。 */
export function chunksTouchedBy(
  ranges: GitRange[],
  chunks: Array<{ id: string; line_start: number; line_end: number }>,
): string[] {
  const out: string[] = [];
  for (const chunk of chunks) {
    for (const range of ranges) {
      if (range.start <= chunk.line_end && range.end >= chunk.line_start) {
        out.push(chunk.id);
        break;
      }
    }
  }
  return out;
}

/** 某文件在仓库里是否存在（未跟踪文件 git log 会直接返回空）。 */
export function isTrackedByGit(repoRoot: string, relPath: string): boolean {
  return fs.existsSync(path.join(repoRoot, relPath));
}
