import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMemoryEntry } from '@mofamily/kernel';
import { createScheduler } from '../src/core/scheduler.ts';

const entry = normalizeMemoryEntry({
  id: 'm1', software: 'workbuddy', project: 'demo', content: 'memory',
  time: '2026-11-29T00:00:00.000Z', collected_at: '2026-11-29T00:00:00.000Z',
  confidence: 'high', tags: [], source_path: 'MEMORY.md', owner: 'momemo',
});

test('采集可硬中断，索引标记批量落盘且重复调用复用同一轮', async () => {
  let vectorStarted!: () => void;
  const started = new Promise<void>(resolve => { vectorStarted = resolve; });
  const batches: string[][] = [];
  const store = {
    upsertMany: async () => ({ added: 1, updated: 0 }),
    markIndexedBatch: async (ids: string[]) => { batches.push(ids); },
    pendingEntries: () => [], pendingCount: () => 0,
  };
  const scheduler = createScheduler({
    store: store as never,
    vector: { upsert: async () => { vectorStarted(); await new Promise(resolve => setTimeout(resolve, 30)); } } as never,
    collectors: () => [{ id: 'workbuddy', probe: async () => true, collect: async () => [entry] }],
  });
  const first = scheduler.run();
  assert.equal(scheduler.active(), true);
  assert.equal(scheduler.run(), first);
  await started;
  scheduler.cancel();
  const result = await first;
  assert.equal(result.canceled, true);
  assert.equal(scheduler.active(), false);
  assert.deepEqual(batches, []);
});

test('采集索引成功时按批次标记，不产生空批次写盘', async () => {
  const batches: string[][] = [];
  const store = {
    upsertMany: async () => ({ added: 2, updated: 0 }),
    markIndexedBatch: async (ids: string[]) => { batches.push(ids); },
    pendingEntries: () => [], pendingCount: () => 0,
  };
  const second = { ...entry, id: 'm2' };
  const scheduler = createScheduler({
    store: store as never,
    vector: { upsert: async () => {} } as never,
    collectors: () => [{ id: 'workbuddy', probe: async () => true, collect: async () => [entry, second] }],
  });
  const result = await scheduler.run();
  assert.equal(result.indexed, 2);
  assert.deepEqual(batches, [['m1', 'm2']]);
});
