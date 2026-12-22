// 受管目录与版本提交（V21）——回答"每个受管目录 git init 之后，什么时候做一次版本提交"。
//
// 背景（2026-12-08 用户定案后的设计缺口）：
//   · 统一配置目录（落库目录）已是既定设计——外部（墨渠/用户）把文件**复制进**受管目录，
//     墨库索引该目录；目录类数据源直接绑定该目录本身，不复制。
//   · 既然受管目录是墨库（或墨渠）自己的"家"，就可以对它 `git init` → 版本天然由 git 记录。
//   · **但提交时机此前没有任何定案**——本模块把它定死并实现。
//
// 提交时机定案：
//   ① **入库批次提交（默认开）**：一次入库/扫描批次结束、受管目录有内容变更 → 一个提交。
//      粒度 = 一批次一提交（不按文件拆——按文件拆会让版本历史碎成几十条噪音）。
//   ② **手动打标提交**：用户可随时手动提交一次（UI 按钮），用于"我想给现在这个状态留个版"。
//   ③ 提交失败**不阻塞入库**（入库的事实已成立），如实回报错误并留痕在操作流水。
//   ④ 无变更不提交（git 会拒绝空提交——不为凑数制造空版本）。
//
// 纪律（红线）：
//   · **只有受管目录**才 git init / 提交；用户指派的外部目录一律**只读**——
//     不写文件、不 init、不提交（墨库需求的"只读安全：扫描永不修改源文档"）。
//   · 本地仓库，**不配 remote**（家族红线：永不上云 + git init 后永不配置 remote）。
//   · 只 `git add` 具体路径，**禁 `git add .`**（家族 P-01）。
//   · 提交身份用仓库内本地配置（不依赖用户全局 git config，也不污染它）。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GIT_TIMEOUT_MS = 30_000;
// 受管目录里必须排除的**墨库自身产物**（不是用户内容）：
// zvec 索引目录 + 墨库自己的 kb.db 及备份（若数据目录恰好在受管目录内，不能把库文件提交进去）。
const GIT_IGNORE = ['.zvec-grep/', 'node_modules/', '.tmp-verify/', 'kb.db', 'kb.db.*', 'kb.db-*'];

export interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

function runGit(cwd: string, args: string[]): Promise<GitRunResult> {
  return new Promise(resolve => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0,
        });
      });
  });
}

/** 该路径是否在某个受管目录内（受管目录 = 墨库自己管的落库目录）。 */
export function isManagedDir(dir: string, managedDirs: string[]): boolean {
  const target = path.resolve(dir).toLowerCase();
  return managedDirs.some(d => {
    const managed = path.resolve(d).toLowerCase();
    return target === managed || target.startsWith(`${managed}${path.sep}`);
  });
}

/** 受管目录状态（UI 用）。 */
export interface ManagedRepoStatus {
  dir: string;
  managed: boolean;
  isRepo: boolean;
  dirty: boolean;
  pending: string[];
  headSha: string | null;
  lastCommit: { sha: string; short: string; time: string; subject: string } | null;
}

/** 目录状态探测（只读）。 */
export async function repoStatus(dir: string, managedDirs: string[]): Promise<ManagedRepoStatus> {
  const managed = isManagedDir(dir, managedDirs);
  const base: ManagedRepoStatus = {
    dir, managed, isRepo: false, dirty: false, pending: [], headSha: null, lastCommit: null,
  };
  if (!fs.existsSync(path.join(dir, '.git'))) return base;
  const head = await runGit(dir, ['rev-parse', 'HEAD']);
  const isRepo = head.ok;
  if (!isRepo) return base;
  const headSha = head.stdout.trim();
  const status = await runGit(dir, ['status', '--porcelain']);
  const pending = parsePorcelain(status.stdout);
  const log = await runGit(dir, ['log', '-1', '--format=%H%x1f%h%x1f%aI%x1f%s']);
  const [sha, short, time, subject] = log.stdout.trim().split('\u001f');
  return {
    dir, managed, isRepo: true, dirty: pending.length > 0, pending,
    headSha,
    lastCommit: sha ? { sha, short: short ?? sha.slice(0, 7), time: time ?? '', subject: subject ?? '' } : null,
  };
}

/** 解析 `git status --porcelain` → 待处理路径（改名取新路径）。 */
export function parsePorcelain(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rest = line.slice(3).trim();
    if (rest.includes(' -> ')) rest = rest.split(' -> ')[1].trim();
    rest = rest.replace(/^"|"$/g, '');
    if (!rest) continue;
    if (!out.includes(rest)) out.push(rest);
  }
  return out;
}

/** 受管目录首次使用时建立本地仓库（本地、绝不配 remote；提交身份写仓库内本地配置）。
 * 已存在仓库则不动（不碰用户已有仓库的任何配置）。 */
export async function ensureRepo(dir: string): Promise<{ created: boolean; reason?: string }> {
  if (!fs.existsSync(dir)) return { created: false, reason: `目录不存在：${dir}` };
  if (fs.existsSync(path.join(dir, '.git'))) return { created: false };
  const init = await runGit(dir, ['init']);
  if (!init.ok) return { created: false, reason: init.stderr.trim() || `git init 失败（码 ${init.code}）` };
  await runGit(dir, ['config', 'user.name', '墨库 MoKB']);
  await runGit(dir, ['config', 'user.email', 'mokb@local']);
  await runGit(dir, ['config', 'commit.gpgsign', 'false']);
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) {
    try { fs.writeFileSync(ignore, `${GIT_IGNORE.join('\n')}\n`, 'utf8'); } catch { /* 写不了就跳过——不影响 git */ }
  }
  return { created: true };
}

export interface CommitResult {
  ok: boolean;
  /** 实际产生的提交（无变更时为 null）。 */
  sha: string | null;
  short: string | null;
  /** 本次提交纳入的文件数。 */
  committed: number;
  /** 如实说明为什么没提交 / 提交失败。 */
  reason?: string;
}

/** 批次提交：只 add 具体路径（禁 add .），无变更不提交，失败如实回报。 */
export async function commitBatch(dir: string, message: string): Promise<CommitResult> {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    return { ok: false, sha: null, short: null, committed: 0, reason: '该目录不是 git 仓库（受管目录才由墨库建仓）' };
  }
  const status = await runGit(dir, ['status', '--porcelain']);
  if (!status.ok) {
    return { ok: false, sha: null, short: null, committed: 0, reason: status.stderr.trim() || `git status 失败（码 ${status.code}）` };
  }
  const paths = parsePorcelain(status.stdout);
  if (!paths.length) {
    return { ok: true, sha: null, short: null, committed: 0, reason: '无内容变更——不产生空版本' };
  }
  const add = await runGit(dir, ['add', '--', ...paths]);
  if (!add.ok) {
    return { ok: false, sha: null, short: null, committed: 0, reason: add.stderr.trim() || `git add 失败（码 ${add.code}）` };
  }
  const commit = await runGit(dir, ['commit', '-m', message]);
  if (!commit.ok) {
    return { ok: false, sha: null, short: null, committed: 0, reason: commit.stderr.trim() || `git commit 失败（码 ${commit.code}）` };
  }
  const head = await runGit(dir, ['rev-parse', 'HEAD']);
  const sha = head.ok ? head.stdout.trim() : '';
  return { ok: true, sha: sha || null, short: sha ? sha.slice(0, 7) : null, committed: paths.length };
}
