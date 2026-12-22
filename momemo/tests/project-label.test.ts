// project_label（项目可读名）落库 + 单条 upsert 与 upsertMany 同纪律（保留 archived）。
// 背景：WorkBuddy 工作区记忆以 uuid 命名、与工作区路径无映射，project 用 uuid 前缀，
// 可读名单独记在 project_label；采集时拿不到就留空，展示回退 project（不猜数）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/core/store.ts';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return normalizeMemoryEntry({
    id: 'e1#v1', software: 'workbuddy', project: 'a1b2c3d4',
    content: '部署步骤已验证', time: '2026-12-01T10:00:00.000Z',
    collected_at: new Date().toISOString(), confidence: 'high',
    tags: [], source_path: 'MEMORY.md', owner: 'momemo', ...overrides,
  });
}

test('project_label：随条目落库/读回；未提供时为 null；再次 upsert 不带标签不会抹掉已有标签', async () => {
  const store = await MemoryStore.open();
  try {
    await store.upsertMany([
      entry({ id: 'with-label#v1', project_label: '定时任务' }),
      entry({ id: 'no-label#v1' }),
    ]);
    const withLabel = store.getEntries(['with-label#v1'])[0];
    const noLabel = store.getEntries(['no-label#v1'])[0];
    assert.equal(withLabel.project_label, '定时任务');
    assert.equal(withLabel.project, 'a1b2c3d4', '分组键仍是 project，不被可读名替换');
    assert.equal(noLabel.project_label, null, '拿不到映射就留空，不猜数');

    // 再次采集（同 id、内容更新）但这次没有标签：保留上次的标签
    await store.upsertMany([entry({ id: 'with-label#v1', content: '部署步骤已验证（更新）' })]);
    assert.equal(store.getEntries(['with-label#v1'])[0].project_label, '定时任务', 'COALESCE 保留已有标签');

    // list() 也带 project_label（界面分组展示用）
    assert.equal(store.list({ project: 'a1b2c3d4' }).find(e => e.id === 'with-label#v1')?.project_label, '定时任务');
  } finally {
    await store.close();
  }
});

test('单条 upsert 与 upsertMany 同纪律：已归档条目再次 upsert 不复活，hits/last_hit_at 不清零', async () => {
  const store = await MemoryStore.open();
  try {
    await store.upsertMany([entry({ id: 'keep#v1' })]);
    await store.archiveEntry('keep#v1');
    await store.incrementHits(['keep#v1'], '2026-12-02T00:00:00.000Z');

    await store.upsert(entry({ id: 'keep#v1', content: '内容更新' }));
    const after = store.getEntries(['keep#v1'])[0];
    assert.equal(after.archived, true, '冲突仲裁归档的条目不被单条 upsert 复活');
    assert.equal(after.content, '内容更新', '内容字段正常更新');
    assert.deepEqual(store.hitsOf(['keep#v1'])['keep#v1'], { hits: 1, lastHitAt: '2026-12-02T00:00:00.000Z' }, '命中元数据保留');
  } finally {
    await store.close();
  }
});
