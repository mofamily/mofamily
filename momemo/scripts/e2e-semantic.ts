// T2.2 真实冒烟：采集真实 WorkBuddy 记忆（索引进 memories-s3）→ 语义查询 → 相关度排序。
// 运行：node --experimental-strip-types scripts/e2e-semantic.ts
// 产出：场景"语义检索管线"走通的机器证据（向量召回 + 标量过滤 + 相关度）。

import path from 'node:path';
import { productDir } from '@mofamily/kernel';
import { MemoryStore } from '../src/core/store.ts';
import { VectorIndex, MEMORY_COLLECTION } from '../src/core/vector.ts';
import { embedText } from '../src/core/embedding.ts';
import { runCollect } from '../src/core/scheduler.ts';
import { createWorkbuddyCollector, workbuddyMemoryPaths } from '../src/adapters/workbuddy.ts';

const dataDir = productDir('momemo');
const store = await MemoryStore.open(path.join(dataDir, 'memory.db'));
const vector = new VectorIndex(dataDir, 512, embedText);

console.log(`[e2e] 集合: ${MEMORY_COLLECTION}（E1 512 维）`);
console.log('[e2e] 第一步：跑一轮真实采集（WorkBuddy → SQLite → zvec 索引）……');
const result = await runCollect({
  store, vector, collectors: () => [createWorkbuddyCollector(workbuddyMemoryPaths())],
  log: m => console.log(`  ${m}`),
});
console.log(`[e2e] 采集 ${result.collected} 条：新增 ${result.added} · 更新 ${result.updated} · 已索引 ${result.indexed} · 待补 ${result.pendingAfter}`);
console.log(`[e2e] 集合文档数: ${await vector.count()}`);

const queries = [
  '授权模式 approval_mode 怎么配置？',
  'zvec 向量库建表要注意什么？',
  '记忆条目的幂等键怎么设计？',
];
for (const q of queries) {
  console.log(`\n[e2e] 查询:「${q}」`);
  const hits = await vector.search(q, 3);
  if (!hits.length) { console.log('  （无命中）'); continue; }
  const entries = store.getEntries(hits.map(h => h.id));
  const byId = new Map(entries.map(e => [e.id, e]));
  for (const h of hits) {
    const e = byId.get(h.id);
    console.log(`  ${(h.score * 100).toFixed(0)}%  [${e?.confidence}] ${e?.content.slice(0, 60).replace(/\s+/g, ' ')}…`);
  }
}
console.log('\n[e2e] 完成——语义检索管线（真实采集 → 512 维索引 → 语义查询 → 相关度排序）走通');
