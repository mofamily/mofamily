// V20 git 归因单测：在临时真实 git 仓库上验证提交解析、新侧行区间与分片触及判定。
// 只读纪律：本测试只在自己的临时目录里建仓与提交，不碰任何真实仓库。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitLogFile, gitTopLevel, hasCommits, parseDiffRanges, chunksTouchedBy, parseGitLog } from '../src/core/gitlog.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** 建一个带两次提交的临时仓库：首次提交 3 行正文，第二次只改第 3 行。 */
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-git-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'mokb-test@example.com');
  git(dir, 'config', 'user.name', 'mokb-test');
  fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n\n第一行\n第二行\n第三行\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', '首次提交');
  fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n\n第一行\n第二行改了\n第三行\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', '改第二行');
  return dir;
}

test('diff hunk 头解析：取新侧坐标（-a,b +c,d → c..c+d-1）', () => {
  const ranges = parseDiffRanges('@@ -1,4 +1,4 @@\n ctx\n-旧\n+新\n');
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].start, 1);
  assert.equal(ranges[0].end, 4);
  assert.equal(ranges[0].count, 4);
});

test('git log 解析：字段与 name-status 还原提交时的路径', () => {
  const raw = '\u001eabc123\u001fabc123\u001f2026-12-08T10:00:00+08:00\u001f测试者\u001f\u001f标题一\nM\ta.md';
  const commits = parseGitLog(raw);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].sha, 'abc123');
  assert.equal(commits[0].subject, '标题一');
  assert.deepEqual(commits[0].parents, []);
  assert.equal(commits[0].path_at_commit, 'a.md');
});

test('非 git 目录：如实返回 null（不假装能归因）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-nogit-'));
  assert.equal(await gitTopLevel(dir), null);
});

test('空仓库（无提交）：hasCommits=false，git log 如实返回空', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-empty-'));
  git(dir, 'init');
  const top = await gitTopLevel(dir);
  assert.ok(top, '是仓库');
  assert.equal(await hasCommits(top!), false, '没有提交');
  const { commits } = await gitLogFile(top!, 'a.md');
  assert.equal(commits.length, 0);
});

test('git 归因：两次提交 → 提交列表 + 新侧行区间 + 精确命中被改的分片', async () => {
  const dir = makeRepo();
  const top = await gitTopLevel(dir);
  assert.ok(top);
  assert.ok(await hasCommits(top!), '仓库有提交');

  const { commits, reason } = await gitLogFile(top!, 'a.md');
  assert.equal(reason, undefined, '归因无失败原因');
  assert.equal(commits.length, 2, '两次提交都在');
  assert.equal(commits[0].subject, '改第二行', '新到旧排序');
  assert.equal(commits[1].subject, '首次提交');
  assert.ok(commits[0].ranges && commits[0].ranges.length > 0, '有行区间');
  assert.ok(commits[1].ranges && commits[1].ranges.length > 0, '根提交也有行区间');

  // 第二次提交只改了第 3 行 → 触及 line 3-4 的分片，不触及 1-2 的分片
  const touched = chunksTouchedBy(commits[0].ranges!, [
    { id: 'c1', line_start: 1, line_end: 2 },
    { id: 'c2', line_start: 3, line_end: 4 },
  ]);
  assert.deepEqual(touched, ['c2'], '只触及被改的那一片');
});

test('增量归因：since 游标之后只取新提交', async () => {
  const dir = makeRepo();
  const top = (await gitTopLevel(dir))!;
  const first = await gitLogFile(top, 'a.md');
  const newest = first.commits[0].sha;

  // 游标=最新提交 → 无新提交
  const none = await gitLogFile(top, 'a.md', { since: newest });
  assert.equal(none.commits.length, 0, '游标已到最新 → 没有新提交');

  // 再改一次并提交 → 游标之后只有 1 个新提交
  fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n\n第一行\n第二行改了\n第三行又改了\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', '再改一次');
  const after = await gitLogFile(top, 'a.md', { since: newest });
  assert.equal(after.commits.length, 1, '只归因新提交');
  assert.equal(after.commits[0].subject, '再改一次');
});
