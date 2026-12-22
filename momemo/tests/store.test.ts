// MemoryStore 测试：幂等 upsert / 持久化恢复 / 过滤查询 / 统计 / 损坏降级。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/core/store.ts';
import { normalizeMemoryEntry } from '@mofamily/kernel';

function tmpFile(name: string): string {
  return path.join(os.tmpdir(), `momemo-store-${process.pid}-${name}.sqlite`);
}

function entry(id: string, overrides: Record<string, unknown> = {}) {
  return normalizeMemoryEntry({ id, software: 'workbuddy', project: 'proj-a', content: `内容-${id}`, ...overrides });
}

test('store：新建空库 + upsert 后可查询', async () => {
  const store = await MemoryStore.open();
  assert.equal((await store.upsert(entry('m1'))), true, '首次写入 = 新增');
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].content, '内容-m1');
  store.close();
});

test('store：同 id 重复 upsert = 更新（幂等）', async () => {
  const store = await MemoryStore.open();
  assert.equal(await store.upsert(entry('m1', { content: 'v1' })), true);
  assert.equal(await store.upsert(entry('m1', { content: 'v2' })), false, '二次写入 = 更新');
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].content, 'v2');
  store.close();
});

test('store：persist 后重开恢复（真源落盘）', async () => {
  const file = tmpFile('persist');
  const store = await MemoryStore.open(file);
  await store.upsert(entry('m1'));
  await store.upsert(entry('m2', { project: 'proj-b' }));
  store.close();
  const reopened = await MemoryStore.open(file);
  assert.equal(reopened.list().length, 2);
  assert.equal(reopened.list({ project: 'proj-b' }).length, 1);
  reopened.close();
});

test('store：损坏的真源文件按空库起步（降级不阻塞）', async () => {
  const file = tmpFile('corrupt');
  await fs.writeFile(file, Buffer.from('not a sqlite file at all'));
  const store = await MemoryStore.open(file);
  assert.equal(store.list().length, 0);
  store.close();
});

test('store：过滤查询（软件/项目/归档）', async () => {
  const store = await MemoryStore.open();
  await store.upsert(entry('a1', { software: 'workbuddy', project: 'p1' }));
  await store.upsert(entry('a2', { software: 'mofang', project: 'p1' }));
  await store.upsert(entry('a3', { software: 'workbuddy', project: 'p2' }), { archived: true });
  assert.equal(store.list({ software: 'workbuddy' }).length, 1, '按软件过滤（归档默认排除）');
  assert.equal(store.list({ project: 'p1' }).length, 2, '按项目过滤');
  assert.equal(store.list({ includeArchived: true }).length, 3, '含归档');
  assert.equal(store.list({ includeArchived: true, software: 'workbuddy' }).length, 2, '组合过滤');
  store.close();
});

test('store：按时间倒序（时间新的在前）', async () => {
  const store = await MemoryStore.open();
  await store.upsert(entry('old', { time: '2026-01-01T00:00:00Z' }));
  await store.upsert(entry('new', { time: '2026-11-19T00:00:00Z' }));
  const list = store.list();
  assert.equal(list[0].id, 'new');
  assert.equal(list[1].id, 'old');
  store.close();
});

test('store：统计（总览页）', async () => {
  const store = await MemoryStore.open();
  await store.upsert(entry('s1', { software: 'workbuddy', project: 'p1' }));
  await store.upsert(entry('s2', { software: 'workbuddy', project: 'p2' }));
  await store.upsert(entry('s3', { software: 'mofang', project: 'p1' }));
  const stats = store.stats();
  assert.equal(stats.total, 3);
  assert.equal(stats.bySoftware.workbuddy, 2);
  assert.equal(stats.byProject.p1, 2);
  store.close();
});

test('store：upsertMany 批量幂等', async () => {
  const store = await MemoryStore.open();
  await store.upsert(entry('e1'));
  const result = await store.upsertMany([entry('e1', { content: '更新' }), entry('e2')]);
  assert.deepEqual(result, { added: 1, updated: 1 });
  store.close();
});

test('store：内存库（无文件）不落盘也不报错', async () => {
  const store = await MemoryStore.open();
  await store.upsert(entry('mem-only'));
  await store.persist(); // file=null 时是 no-op
  assert.equal(store.list().length, 1);
  store.close();
});
