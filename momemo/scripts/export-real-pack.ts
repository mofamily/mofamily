// T3.2 真实冒烟（第一步）：从真实 memory.db 导出记忆包到 exports 目录。
// 运行：node --experimental-strip-types scripts/export-real-pack.ts
// 只读存储（getEntries/list），绝不写回 memory.db。

import path from 'node:path';
import { productDir } from '@mofamily/kernel';
import { MemoryStore } from '../src/core/store.ts';
import { exportMemoryPack, listExportPacks } from '../src/core/export-pack.ts';

const dataDir = productDir('momemo');
const store = await MemoryStore.open(path.join(dataDir, 'memory.db'));
const stats = store.stats();
console.log(`[momemo] 真实库统计: 总数 ${stats.total}，项目分布`, stats.byProject);

// 导出条目最多的项目（真实数据演示；空库则报错退出）
const project = Object.entries(stats.byProject).sort((a, b) => b[1] - a[1])[0]?.[0];
if (!project) {
  console.error('[momemo] 真实库为空——先在应用里采集一轮再跑本冒烟');
  process.exit(1);
}
const result = await exportMemoryPack(store, dataDir, { project });
console.log(`[momemo] 已导出真实记忆包: ${result.file}（${result.count} 条 · ${result.project}）`);
const packs = await listExportPacks(dataDir);
console.log(`[momemo] exports 目录现有 ${packs.length} 个包，最新: ${packs[0]?.name}`);
