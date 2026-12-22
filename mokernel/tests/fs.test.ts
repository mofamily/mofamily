// fs 域测试：原子写、owner 纪律、区块化写回。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, acquireProcessLock } from '../src/fs/atomicWrite.ts';
import { pruneByOwner, readOwnerBlocks, upsertOwnerBlock, ownerBlockBegin, ownerBlockEnd } from '../src/fs/owner.ts';

function tmpFile(name: string): string {
  return path.join(os.tmpdir(), `mokernel-test-${process.pid}-${name}`);
}

test('atomicWrite：写入并可读回', async () => {
  const file = tmpFile('atomic-basic.json');
  await atomicWrite(file, '{"a":1}');
  assert.equal(await fs.readFile(file, 'utf8'), '{"a":1}');
});

test('atomicWrite：覆盖已存在文件（Windows rename 替换语义）', async () => {
  const file = tmpFile('atomic-overwrite.json');
  await atomicWrite(file, 'old');
  await atomicWrite(file, 'new');
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
});

test('atomicWrite：并发写同一文件后内容完整（不截断）', async () => {
  const file = tmpFile('atomic-concurrent.json');
  const payloads = Array.from({ length: 10 }, (_, i) => `payload-${i}-${'x'.repeat(200)}`);
  await Promise.all(payloads.map(p => atomicWrite(file, p)));
  const final = await fs.readFile(file, 'utf8');
  assert.ok(payloads.includes(final), '最终内容必须是某一次完整写入');
});

test('atomicWrite：写入过程中并发读取内容永远完整（ENOENT 窗口允许，半截不允许）', async () => {
  const file = tmpFile('atomic-readers.json');
  await atomicWrite(file, 'seed-0');
  const payloads = Array.from({ length: 20 }, (_, i) => `content-${String(i).padStart(3, '0')}-${'y'.repeat(300)}`);
  // Windows 的 rename 替换有极短的"目标不存在"窗口——读者允许遇 ENOENT（上层容错），
  // 但凡是读到内容的瞬间，必须是某一次完整的写入，绝不半截。
  const reads = payloads.map(async p => {
    await atomicWrite(file, p);
    try {
      const text = await fs.readFile(file, 'utf8');
      assert.match(text, /^(seed-0|content-\d{3}-y+)$/, `读到半截内容: ${text.slice(0, 40)}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      assert.equal(code, 'ENOENT', `非 ENOENT 的读取异常: ${(error as Error).message}`);
    }
  });
  await Promise.all(reads);
  assert.ok((await fs.readFile(file, 'utf8')).startsWith('content-'));
});

test('atomicWrite：压力——10 轮 × 10 并发全部稳定', async () => {
  const file = tmpFile('atomic-stress.json');
  for (let round = 0; round < 10; round++) {
    const payloads = Array.from({ length: 10 }, (_, i) => `r${round}-w${i}-${'z'.repeat(100)}`);
    await Promise.all(payloads.map(p => atomicWrite(file, p)));
    const final = await fs.readFile(file, 'utf8');
    assert.ok(payloads.includes(final), `第 ${round} 轮出现非完整写入`);
  }
});

test('atomicWrite：自动创建不存在的目录', async () => {
  const file = path.join(os.tmpdir(), `mokernel-test-${process.pid}-deep`, 'a', 'b', 'c.json');
  await atomicWrite(file, 'deep');
  assert.equal(await fs.readFile(file, 'utf8'), 'deep');
  await fs.rm(path.dirname(file), { recursive: true, force: true });
});

test('atomicWrite：拒绝非法路径抛错而非静默', async () => {
  const bad = process.platform === 'win32' ? 'Z:\\definitely\\missing\\drive\\x.json' : '/proc/definitely/forbidden/x.json';
  await assert.rejects(() => atomicWrite(bad, 'x'));
});

test('atomicWrite：指定权限时临时文件与目标都从创建起受限', { skip: process.platform === 'win32' }, async () => {
  const file = tmpFile('atomic-mode.json');
  await atomicWrite(file, 'secret', { mode: 0o600 });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.chmod(file, 0o644);
  await atomicWrite(file, 'rotated', { mode: 0o600 });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.rm(file, { force: true });
});

test('acquireProcessLock：同一进程排他，释放后可重入且清理锁文件', async () => {
  const file = tmpFile('process-lock.db');
  const lock = await acquireProcessLock(file);
  try {
    await assert.rejects(() => acquireProcessLock(file), /第二个写入进程/);
    lock.release();
    const again = await acquireProcessLock(file);
    assert.equal(await fs.readFile(`${file}.lock`, 'utf8').then(() => true), true);
    again.release();
    assert.equal(await fs.stat(`${file}.lock`).catch(() => null), null);
  } finally {
    lock.release();
  }
});

test('acquireProcessLock：进程已消亡的锁可自动回收', async () => {
  const file = tmpFile('stale-lock.db');
  await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: 2147483647, token: 'stale', createdAt: new Date().toISOString() }));
  const lock = await acquireProcessLock(file);
  lock.release();
  assert.equal(await fs.stat(`${file}.lock`).catch(() => null), null);
});

test('owner 区块：摘除不压缩区块外的连续空行', () => {
  const block = `${ownerBlockBegin('momemo')}\n记忆\n${ownerBlockEnd('momemo')}`;
  const text = `用户标题\n\n\n${block}\n\n\n用户尾部`;
  assert.equal(upsertOwnerBlock(text, 'momemo', ''), '用户标题\n\n\n\n\n\n用户尾部');
});

test('pruneByOwner：只摘自己的，别人的原样保留', () => {
  const items = [
    { id: 1, owner: 'momemo' },
    { id: 2, owner: 'mohub' },
    { id: 3, owner: 'momemo' },
    { id: 4 },
  ];
  const { kept, removed } = pruneByOwner(items, 'momemo');
  assert.deepEqual(removed.map(i => i.id), [1, 3]);
  assert.deepEqual(kept.map(i => i.id), [2, 4]);
});

test('owner 区块：追加 → 读取 → 替换 → 摘除，区块外内容不动', () => {
  const base = '# WorkBuddy 的记忆\n\n它自己写的内容，墨忆不许动。\n';
  const withBlock = upsertOwnerBlock(base, 'momemo', '墨忆写回的记忆');
  assert.ok(withBlock.includes('mokernel:owner=momemo begin'), 'begin 标记就位（版本号动态，只断言稳定前缀）');
  assert.ok(withBlock.includes(ownerBlockEnd('momemo')));
  const blocks = readOwnerBlocks(withBlock, 'momemo');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].content, '墨忆写回的记忆');
  // 替换
  const replaced = upsertOwnerBlock(withBlock, 'momemo', '更新后的记忆');
  assert.equal(readOwnerBlocks(replaced, 'momemo').length, 1);
  assert.equal(readOwnerBlocks(replaced, 'momemo')[0].content, '更新后的记忆');
  assert.ok(replaced.includes('它自己写的内容'));
  // 摘除
  const removed = upsertOwnerBlock(replaced, 'momemo', '');
  assert.ok(!removed.includes('mokernel:owner'), '摘除后无区块标记');
  assert.ok(removed.includes('它自己写的内容'), '摘除后区块外内容仍在');
});

test('owner 区块：不碰别人的区块', () => {
  const text = [
    '头部内容',
    upsertOwnerBlock('', 'mohub', '墨枢的区块'),
  ].join('\n');
  const after = upsertOwnerBlock(text, 'momemo', '墨忆的区块');
  assert.ok(readOwnerBlocks(after, 'mohub').length === 1, '墨枢区块完好');
  assert.ok(readOwnerBlocks(after, 'momemo').length === 1, '墨忆区块就位');
});

test('owner 区块：损坏的区块（缺 end）不动文件', () => {
  const broken = `头部\n<!-- mokernel:owner=momemo begin v=1 -->\n残块没有结尾`;
  const after = upsertOwnerBlock(broken, 'momemo', '新内容');
  assert.equal(after, broken, '缺 end 的文件保持原样（宁可保守）');
});
