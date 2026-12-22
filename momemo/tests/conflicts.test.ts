// 冲突仲裁测试（T5.2）：入队幂等 / 裁决语义 / 检测器（同 project 阈值 / 跨项目不报 / 向量挂不阻塞）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/core/store.ts';
import { detectConflicts, CONFLICT_THRESHOLD } from '../src/core/conflicts.ts';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return normalizeMemoryEntry({
    id: 'e1#v1', software: 'workbuddy', project: 'demo',
    content: '授权模式配置已验证', time: '2026-11-20T10:00:00.000Z',
    collected_at: new Date().toISOString(), confidence: 'high',
    tags: [], source_path: 'MEMORY.md', owner: 'momemo', ...overrides,
  });
}

/** 伪向量：固定相似度表（id 对 → score），未登记 0。 */
function fakeVector(scores: Record<string, number>) {
  return {
    async search(_query: string, topk: number) {
      void topk;
      return Object.entries(scores).map(([id, score]) => ({ id, score }));
    },
  };
}

async function seeded(): Promise<MemoryStore> {
  const store = await MemoryStore.open();
  await store.upsertMany([
    entry({ id: 'old#v1', time: '2026-11-01T00:00:00.000Z', content: '旧版本授权配置说明' }),
    entry({ id: 'new#v1', time: '2026-11-20T00:00:00.000Z', content: '新版本授权配置说明' }),
    entry({ id: 'cross#v1', project: 'other', content: '另一个项目的内容' }),
  ]);
  return store;
}

test('detectConflicts：同 project ≥ 阈值入队（keep=时间新者）；跨项目不报', async () => {
  const store = await seeded();
  const detected = await detectConflicts({
    store,
    vector: fakeVector({ 'old#v1': CONFLICT_THRESHOLD + 0.01, 'cross#v1': 0.99 }),
    entries: [entry({ id: 'new#v1', time: '2026-11-20T00:00:00.000Z', content: '新版本授权配置说明' })],
  });
  assert.equal(detected, 1, '只有同 project 的 old 入队，跨项目相似不报');
  const conflicts = store.listConflicts('pending');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].keep?.id, 'new#v1', '时间新者优先预选');
  assert.equal(conflicts[0].dup?.id, 'old#v1');
  await store.close();
});

test('detectConflicts：重复检测幂等（pending 时 score 更高才刷新）；已裁决不重开；向量挂掉整批跳过不抛', async () => {
  const store = await seeded();
  const newEntry = entry({ id: 'new#v1', time: '2026-11-20T00:00:00.000Z', content: '新版本授权配置说明' });
  const v = fakeVector({ 'old#v1': CONFLICT_THRESHOLD + 0.01 });
  assert.equal(await detectConflicts({ store, vector: v, entries: [newEntry] }), 1);
  assert.equal(await detectConflicts({ store, vector: v, entries: [newEntry] }), 0, '同对不入队两次');
  // pending 时更高分 → 只刷新分数
  await detectConflicts({ store, vector: fakeVector({ 'old#v1': 0.99 }), entries: [newEntry] });
  const pending = store.listConflicts('pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].score, 0.99, 'pending 项 score 更高 → 刷新分数');
  // 用户裁决后是终态：更高分也不重开（用户决策留痕，不覆盖 resolved_at/分数）
  await store.resolveConflict(pending[0].id, 'discarded');
  assert.equal(await detectConflicts({
    store, vector: fakeVector({ 'old#v1': 0.999 }), entries: [newEntry],
  }), 0, '记录已存在仅刷新分数不计新增');
  assert.equal(store.listConflicts('pending').length, 0, '已裁决的冲突不重开');
  const resolved = store.listConflicts('discarded');
  assert.equal(resolved.length, 1, '裁决记录保留（留痕）');
  assert.equal(resolved[0].score, 0.99, '已裁决项分数不被改写');
  // 向量炸：返回 0 且不抛
  assert.equal(await detectConflicts({
    store,
    vector: { async search() { throw new Error('embedding down'); } },
    entries: [newEntry],
  }), 0);
  await store.close();
});

test('resolveConflict：merged 归档重复方；discarded 双双保留；重复裁决 false；已裁决不重开', async () => {
  const store = await seeded();
  await store.recordConflict({ project: 'demo', keepId: 'new#v1', dupId: 'old#v1', score: 0.93 });
  const id = store.listConflicts('pending')[0].id;

  assert.deepEqual(await store.resolveConflict(id, 'discarded'), true);
  assert.equal((await store.getEntries(['old#v1']))[0].archived, false, 'discarded 不归档');
  // discarded 是终态：更高分也不重开，裁决记录原样保留（用户决策留痕）
  assert.equal(await store.recordConflict({ project: 'demo', keepId: 'new#v1', dupId: 'old#v1', score: 0.95 }), false);
  assert.equal(store.listConflicts('pending').length, 0, '已裁决不重开');
  assert.equal(store.listConflicts('all')[0].status, 'discarded');
  assert.equal(store.listConflicts('all')[0].score, 0.93, '已裁决项分数不被改写');
  // 另一对冲突走 merged：归档重复方
  await store.recordConflict({ project: 'demo', keepId: 'new#v1', dupId: 'cross#v1', score: 0.96 });
  const second = store.listConflicts('pending')[0].id;
  assert.deepEqual(await store.resolveConflict(second, 'merged'), true);
  assert.equal((await store.getEntries(['cross#v1']))[0].archived, true, 'merged 归档重复方');
  assert.equal((await store.getEntries(['new#v1']))[0].archived, false);
  assert.deepEqual(await store.resolveConflict(second, 'merged'), false, '已裁决项不可重复裁决');
  assert.equal(store.listConflicts('pending').length, 0);
  await store.close();
});
