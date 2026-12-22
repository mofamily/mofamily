// V21 富化单测：内容实体 + **git 版本独立轨道**（git_commits 表，**不写 timeline**）。
//
// 口径纠正（2026-12-08 用户指出）：git 的提交历史是 git 的事，不是墨库的历史轨迹。
// 因此断言必须成立：timeline 里**没有** git 事件；git 版本在 git_commits 表里。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { enrich } from '../src/core/enrichment.ts';
import { gitHistoryOfDoc } from '../src/core/git-history.ts';
import type { ChunkDraft } from '../src/core/chunks.ts';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function draft(id: string, doc_path: string, content: string, line_start = 1, line_end = 5): ChunkDraft {
  return { id, doc_path, section: null, content, line_start, line_end };
}

test('富化：git 仓库内的文档 → 版本进 git_commits 表（独立轨道）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-enrich-git-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'mokb-test@example.com');
  git(dir, 'config', 'user.name', 'mokb-test');
  fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n\n第一行\n第二行\n第三行\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', '首次提交');

  const store = await KbStore.open();
  await store.replaceDocChunks('a.md', [draft('a#1', 'a.md', '# 标题\n\n第一行\n第二行\n第三行\n')], 'h1');
  const result = await enrich(store, { sources: [{ root: dir, prefix: '' }], changed: ['a.md'], persist: false });

  assert.ok(result.git.files >= 1, '采集了文件');
  assert.ok(result.git.versions >= 1, '采到版本');

  // 关键断言：git 版本**不在**墨库变更史里
  const timeline = store.timelineOfDoc('a.md');
  assert.equal(timeline.filter(e => e.source.startsWith('git:')).length, 0, 'timeline 里没有 git 事件');
  assert.ok(!store.timelineAll(100).some(e => e.source.startsWith('git:')), '全库 timeline 里没有 git 事件');

  // git 版本在独立轨道里
  const versions = store.gitCommitsOfDoc('a.md');
  assert.equal(versions.length, result.git.versions, '版本数一致');
  assert.ok(versions[0].subject.includes('首次提交'), '版本带提交标题');
  assert.ok(versions[0].chunk_ids.includes('a#1'), '版本触及对应分片');

  const view = gitHistoryOfDoc(store, 'a.md');
  assert.equal(view.versions.length, versions.length, '独立轨道视图可读');
  store.close();
});

test('富化：非 git 目录如实回报原因，不伪造版本', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-enrich-nogit-'));
  const store = await KbStore.open();
  await store.replaceDocChunks('a.md', [draft('a#1', 'a.md', '内容')], 'h1');
  const result = await enrich(store, { sources: [{ root: dir, prefix: '' }], changed: ['a.md'], persist: false });
  assert.equal(result.git.files, 0, '没有采集文件');
  assert.equal(result.git.versions, 0, '没有版本');
  assert.ok(result.git.skipped.length >= 1, '如实说明原因');
  assert.ok(result.git.skipped[0].reason.includes('git 仓库'), '原因指向"不在 git 仓库内"');
  assert.equal(store.gitCommitsOfDoc('a.md').length, 0, '没有伪造版本记录');
  store.close();
});

test('富化：跨目录同一内容 → 内容实体与副本入库，重复分组可查', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-enrich-dup-'));
  fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'b'), { recursive: true });
  const store = await KbStore.open();
  await store.replaceDocChunks('a/doc.md', [draft('a#1', 'a/doc.md', '同一份内容')], 'same-hash');
  await store.replaceDocChunks('b/doc.md', [draft('b#1', 'b/doc.md', '同一份内容')], 'same-hash');

  const result = await enrich(store, { sources: [{ root: dir, prefix: '' }], persist: false });
  assert.ok(result.content.entities >= 1, '建了内容实体');
  assert.ok(result.content.duplicateGroups >= 1, '有重复分组');

  const groups = store.duplicateGroups();
  const fileGroup = groups.find(g => g.kind === 'file');
  assert.ok(fileGroup, '文件级重复组');
  assert.deepEqual(fileGroup!.docs.sort(), ['a/doc.md', 'b/doc.md']);

  const copies = store.copiesOfDoc('b/doc.md');
  const fileCopy = copies.find(c => c.kind === 'file');
  assert.ok(fileCopy, '文件级副本行在');
  assert.deepEqual(fileCopy!.docs, ['a/doc.md', 'b/doc.md'], '副本清单含两个目录的路径');
  store.close();
});

test('富化幂等：同一文档重复富化不重复写版本（游标生效）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-enrich-idem-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'mokb-test@example.com');
  git(dir, 'config', 'user.name', 'mokb-test');
  fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n\n正文\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', '首次提交');

  const store = await KbStore.open();
  await store.replaceDocChunks('a.md', [draft('a#1', 'a.md', '# 标题\n\n正文\n')], 'h1');
  const first = await enrich(store, { sources: [{ root: dir, prefix: '' }], changed: ['a.md'], persist: false });
  assert.ok(first.git.versions > 0, '首次有版本');
  const count = store.gitCommitsOfDoc('a.md').length;

  const second = await enrich(store, { sources: [{ root: dir, prefix: '' }], changed: ['a.md'], persist: false });
  assert.equal(second.git.versions, 0, '第二次没有新版本（游标已到最新提交）');
  assert.equal(store.gitCommitsOfDoc('a.md').length, count, '版本数不变');
  store.close();
});
