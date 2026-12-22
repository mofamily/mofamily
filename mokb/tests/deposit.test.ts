// V23 家族沉淀通道单测：把家族产品产物（文件）交进墨库的沉淀层。
// 语义：幂等（同产品同内容不重复沉淀）、同名不同内容加序号、跨产品隔离、非文本不入库、沉淀后可检索。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { depositFiles, libraryDirFor } from '../src/core/deposit.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 临时**文件型** store：dataDir 落在临时目录——沉淀会写盘，内存 store 的 dataDir 会落到
 * 生产 %APPDATA%，测试必须用临时库（否则污染真实沉淀库）。 */
async function openTempStore(): Promise<KbStore> {
  const dir = tmpDir('mokb-dep-db-');
  return KbStore.open(path.join(dir, 'kb.db'));
}
function writeFile(dir: string, name: string, content: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

test('沉淀：文件复制进 <library>/<product>/ 并记账（墨忆→墨库就是这样接）', async () => {
  const store = await openTempStore();
  const srcDir = tmpDir('mokb-dep-src-');
  const src = writeFile(srcDir, '记忆.md', '# 我的记忆\n\n今天把墨库的沉淀通道打通了。\n');

  const result = await depositFiles(store, { product: 'momemo', files: [src] });
  assert.equal(result.errors.length, 0, '无错误');
  assert.equal(result.deposited.length, 1, '沉淀 1 件');
  assert.equal(result.skipped.length, 0);

  const stored = result.deposited[0].stored_path;
  assert.ok(stored.includes(path.join('library', 'momemo')), '落在 <library>/momemo/ 下');
  assert.ok(fs.existsSync(stored), '文件确实落盘');
  assert.equal(fs.readFileSync(stored, 'utf8'), '# 我的记忆\n\n今天把墨库的沉淀通道打通了。\n', '内容原样');

  const ledger = store.listDeposits();
  assert.equal(ledger.length, 1, '沉淀账本 1 条');
  assert.equal(ledger[0].product, 'momemo');
  assert.equal(ledger[0].source_path, src, '记着来源路径（可回溯）');
  store.close();
});

test('沉淀幂等：同产品同内容再来一次 → 跳过，不制造副本', async () => {
  const store = await openTempStore();
  const srcDir = tmpDir('mokb-dep-idem-');
  const src = writeFile(srcDir, '记忆.md', '同样的内容');

  const first = await depositFiles(store, { product: 'momemo', files: [src] });
  assert.equal(first.deposited.length, 1);

  const second = await depositFiles(store, { product: 'momemo', files: [src] });
  assert.equal(second.deposited.length, 0, '第二次不重复沉淀');
  assert.equal(second.skipped.length, 1);
  assert.ok(second.skipped[0].reason.includes('幂等'), '如实说明跳过原因');
  assert.equal(store.listDeposits().length, 1, '账本仍 1 条');
  store.close();
});

test('沉淀：同产品同名但内容不同 → 文件名加序号，不覆盖', async () => {
  const store = await openTempStore();
  const srcDir = tmpDir('mokb-dep-same-');
  // 两个不同目录下的同名文件（内容不同）——同名不同内容不能互相覆盖
  const dirA = path.join(srcDir, 'a');
  const dirB = path.join(srcDir, 'b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const a = writeFile(dirA, 'note.md', '第一版');
  const b = writeFile(dirB, 'note.md', '第二版（不同内容）');

  const result = await depositFiles(store, { product: 'momemo', files: [a, b] });
  assert.equal(result.deposited.length, 2, '两件都沉淀');
  const paths = result.deposited.map(d => d.stored_path);
  assert.notEqual(paths[0], paths[1], '落库路径不同');
  assert.notEqual(path.basename(paths[0]), path.basename(paths[1]), '文件名不同（一个带序号）');
  const contents = paths.map(p => fs.readFileSync(p, 'utf8'));
  assert.ok(contents.some(c => c.includes('第一版')), '第一版内容在');
  assert.ok(contents.some(c => c.includes('第二版')), '第二版内容在');
  store.close();
});

test('沉淀：跨产品隔离（墨忆与墨镜各沉淀各的，同内容不互斥）', async () => {
  const store = await openTempStore();
  const srcDir = tmpDir('mokb-dep-prod-');
  const src = writeFile(srcDir, 'same.md', '两家的共同内容');
  const momemo = await depositFiles(store, { product: 'momemo', files: [src] });
  const molens = await depositFiles(store, { product: 'molens', files: [src] });
  assert.equal(momemo.deposited.length, 1, '墨忆沉淀成功');
  assert.equal(molens.deposited.length, 1, '墨镜也沉淀成功（按产品分家，不跨产品去重）');
  assert.ok(momemo.deposited[0].stored_path.includes('momemo'));
  assert.ok(molens.deposited[0].stored_path.includes('molens'));
  store.close();
});

test('沉淀：非文本格式不入库（如实跳过）', async () => {
  const store = await openTempStore();
  const srcDir = tmpDir('mokb-dep-bin-');
  const bin = path.join(srcDir, 'a.exe');
  fs.writeFileSync(bin, Buffer.from([0, 1, 2, 3]));
  const result = await depositFiles(store, { product: 'molens', files: [bin] });
  assert.equal(result.deposited.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.ok(result.skipped[0].reason.includes('非可沉淀文本格式'));
  store.close();
});

test('沉淀：非法 product 被拒（如实报错，不猜）', async () => {
  const store = await openTempStore();
  const bad = await depositFiles(store, { product: '../evil', files: [] });
  assert.equal(bad.deposited.length, 0);
  assert.ok(bad.errors.length >= 1, '有明确错误');
  const empty = await depositFiles(store, { product: '', files: [] });
  assert.ok(empty.errors.length >= 1, '空 product 报错');
  store.close();
});

test('沉淀库目录：落在墨库数据目录下的 library/（不在源码树）', async () => {
  const store = await openTempStore();
  const dir = libraryDirFor(store.dataDir());
  assert.ok(dir.endsWith(path.join('mokb', 'library')) || dir.endsWith('library'), `实际 ${dir}`);
  assert.equal(path.dirname(dir), store.dataDir(), '沉淀库在数据目录下（可随库备份）');
  store.close();
});
