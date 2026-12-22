// MCP 工具层测试（T5.4）：memory_search（过滤/衰减重排/归档默认排除/MCP 只读）+ memory_stats。
// 伪向量（确定性表）+ 真内存库——与 main 传真 VectorIndex 的结构化类型兼容。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/core/store.ts';
import { memorySearchTool, memoryStatsTool } from '../src/mcp/tools.ts';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return normalizeMemoryEntry({
    id: 'e1#v1', software: 'workbuddy', project: 'demo',
    content: '授权模式配置已验证', time: '2026-11-20T10:00:00.000Z',
    collected_at: new Date().toISOString(), confidence: 'high',
    tags: [], source_path: 'MEMORY.md', owner: 'momemo', ...overrides,
  });
}

async function fixture(): Promise<MemoryStore> {
  const store = await MemoryStore.open();
  await store.upsertMany([
    entry({ id: 'a#v1' }),
    entry({ id: 'b#v1', content: 'B 主题内容', time: '2026-11-21T00:00:00.000Z' }),
    entry({ id: 'archived#v1' }),
    entry({ id: 'other#v1', project: 'other' }),
  ]);
  // upsertMany 不带 archived 语义（归档走独立入口）——显式归档一条
  await store.archiveEntry('archived#v1');
  return store;
}

const vector = {
  async search(_q: string, topk: number) {
    void topk;
    return [
      { id: 'a#v1', score: 0.9 },
      { id: 'b#v1', score: 0.8 },
      { id: 'archived#v1', score: 0.99 },
      { id: 'other#v1', score: 0.7 },
    ];
  },
};

test('memory_search：归档默认排除 + project 过滤 + 衰减重排 + MCP 只读不计数', async () => {
  const store = await fixture();
  const result = await memorySearchTool(
    { store, vector },
    '授权模式',
    { topk: 10, project: 'demo' },
  );
  assert.equal(result.count, 2, 'demo 项目两条（a/b）；other 被项目过滤、archived 被默认排除');
  assert.deepEqual(result.results.map(r => r.id).sort(), ['a#v1', 'b#v1']);
  assert.ok(result.results.every(r => r.score <= 1), '衰减重排后分数有界');
  // P0-1（2026-11-28 审查实锤）：MCP 进程对 memory.db 只读——命中计数不再在 MCP 侧落盘，
  // 否则独立进程的整库覆盖写会回滚主进程其后新增的条目。计数由主进程检索链路记账。
  assert.equal((await store.hitsOf(['a#v1', 'b#v1']))['a#v1'].hits, 0, 'MCP 检索不写命中计数（只读进程）');
  await store.close();
});

test('memory_search：includeArchived 放行归档条目；空 query 抛明确错误', async () => {
  const store = await fixture();
  const withArchived = await memorySearchTool({ store, vector }, '任意', { topk: 10, includeArchived: true });
  assert.ok(withArchived.results.some(r => r.id === 'archived#v1'));
  await assert.rejects(() => memorySearchTool({ store, vector }, '   '), /query 必填/);
  await store.close();
});

test('memory_stats：聚合 + 待索引/待仲裁计数', async () => {
  const store = await fixture();
  const stats = memoryStatsTool({ store, vector });
  assert.equal(stats.total, 4);
  assert.equal(stats.pendingIndex, 0);
  assert.equal(stats.pendingConflicts, 0);
  await store.close();
});
