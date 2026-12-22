// zvec 建表脚本（独立可执行）：
//   node --experimental-strip-types scripts/init-vector-collection.ts
// 幂等：磁盘已有集合直接打开（保留历史），不存在按 MEMORY_COLLECTION_DDL 新建。
// 用途：部署时预建向量集合 / 排障时确认集合状态。

import { VectorIndex, MEMORY_COLLECTION_DDL } from '../src/core/vector.ts';
import { productDir } from '@mofamily/kernel';

const dimension = Number(process.env.MOMEMO_VECTOR_DIM || 1024);
const basePath = productDir('momemo');

console.log('=== 墨忆向量集合建表 ===');
console.log(`集合目录: ${basePath}\\memories`);
console.log('建表参数:');
console.log(MEMORY_COLLECTION_DDL.split('\n').map(l => `  ${l}`).join('\n'));
console.log(`维度: ${dimension}（可用 MOMEMO_VECTOR_DIM 覆盖；与 embedding 模型一致）`);

const index = new VectorIndex(basePath, dimension, () => new Array(dimension).fill(0));
await index.ensureCollection();
const count = await index.count();
console.log(`=== 建表完成（幂等）· 集合内文档数: ${count} ===`);
