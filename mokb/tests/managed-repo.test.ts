// V21 受管目录与版本提交单测：提交时机定案的落地行为。
//   ① 入库批次结束即提交（有变更才提交，一批次一提交）
//   ② 用户可手动打标提交
//   ③ 提交失败不阻塞入库（如实回报）
//   ④ 外部目录只读——墨库不 init、不 commit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitBatch, ensureRepo, isManagedDir, repoStatus, parsePorcelain } from '../src/core/managed-repo.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('受管目录判定：只有清单内的目录受管（外部目录只读）', () => {
  const managed = ['C:\\data\\library'];
  assert.equal(isManagedDir('C:\\data\\library', managed), true, '受管目录本身');
  assert.equal(isManagedDir('C:\\data\\library\\sub', managed), true, '受管目录的子目录');
  assert.equal(isManagedDir('C:\\data\\other', managed), false, '外部目录不受管');
  assert.equal(isManagedDir('C:\\data', managed), false, '父目录不受管（避免误伤）');
});

test('ensureRepo：受管目录首次建仓（本地、不配 remote、有本地提交身份）', async () => {
  const dir = tmpDir('mokb-managed-init-');
  const ensured = await ensureRepo(dir);
  assert.equal(ensured.created, true, '建仓成功');
  assert.ok(fs.existsSync(path.join(dir, '.git')), '.git 存在');
  const remotes = git(dir, 'remote', '-v').trim();
  assert.equal(remotes, '', '不配 remote（永不上云红线）');
  const name = git(dir, 'config', 'user.name').trim();
  assert.equal(name, '墨库 MoKB', '提交身份写在仓库内（不污染全局配置）');
  assert.ok(fs.existsSync(path.join(dir, '.gitignore')), '写 .gitignore（排除 zvec 索引等）');
});

test('批次提交：有变更则产生一个提交，且只 add 具体路径（禁 add .）', async () => {
  const dir = tmpDir('mokb-managed-commit-');
  await ensureRepo(dir);
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n\n内容\n');
  const result = await commitBatch(dir, '墨库入库：1 文档 / 1 分片（批次 abc12345）');
  assert.equal(result.ok, true, '提交成功');
  assert.ok(result.sha, '有提交 sha');
  assert.equal(result.committed, 2, '纳入 2 个文件（.gitignore + a.md）');
  const subject = git(dir, 'log', '-1', '--format=%s').trim();
  assert.ok(subject.includes('墨库入库'), '提交信息是中文动词开头 + 统计');
  assert.ok(subject.includes('abc12345'), '提交信息带批次 id');
  const files = git(dir, 'show', '--name-only', '--format=').trim().split(/\r?\n/).filter(Boolean);
  assert.ok(files.includes('a.md'), '提交了目标文件');
  assert.ok(!files.some(f => f.includes('..')), '只 add 具体路径（没有越界路径）');
});

test('批次提交：无变更不产生空版本（如实说明）', async () => {
  const dir = tmpDir('mokb-managed-nochange-');
  await ensureRepo(dir);
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n');
  await commitBatch(dir, '首次');
  const second = await commitBatch(dir, '第二次');
  assert.equal(second.ok, true, '不是失败');
  assert.equal(second.sha, null, '没有新提交');
  assert.equal(second.committed, 0, '没有纳入文件');
  assert.ok(second.reason?.includes('无内容变更'), '如实说明原因');
});

test('批次提交：非仓库目录如实回报失败，不静默', async () => {
  const dir = tmpDir('mokb-managed-norepo-');
  const result = await commitBatch(dir, '测试');
  assert.equal(result.ok, false, '明确失败');
  assert.equal(result.sha, null, '没有提交');
  assert.ok(result.reason && result.reason.includes('不是 git 仓库'), '如实说明原因');
});

test('目录状态：受管目录的脏状态与最近提交可查', async () => {
  const dir = tmpDir('mokb-managed-status-');
  await ensureRepo(dir);
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n');
  await commitBatch(dir, '首次提交');
  const clean = await repoStatus(dir, [dir]);
  assert.equal(clean.isRepo, true, '是仓库');
  assert.equal(clean.dirty, false, '刚提交完是干净的');
  assert.ok(clean.lastCommit, '有最近提交');
  assert.ok(clean.headSha, '有 HEAD');

  fs.writeFileSync(path.join(dir, 'b.md'), '# B\n');
  const dirty = await repoStatus(dir, [dir]);
  assert.equal(dirty.dirty, true, '有未提交变更');
  assert.equal(dirty.pending.length, 1, '待处理 1 个文件');
});

test('porcelain 解析：普通修改 / 新增 / 删除 / 改名', () => {
  const text = [
    ' M a.md',
    '?? new.md',
    ' D gone.md',
    'R  old.md -> new2.md',
  ].join('\n');
  const paths = parsePorcelain(text);
  assert.ok(paths.includes('a.md'));
  assert.ok(paths.includes('new.md'));
  assert.ok(paths.includes('gone.md'));
  assert.ok(paths.includes('new2.md'), '改名取新路径');
  assert.ok(!paths.includes('old.md'), '旧路径不重复');
});
