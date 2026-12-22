// zvec ABI 探针（纯 JS，可在任意 Node/Electron 运行时下执行——Electron 33 的 Node 20 不支持 --experimental-strip-types）。
//
// 用途：确认 @zvec/zvec 的原生绑定在**当前运行时**可用（建集合 → 写入 → 查询）。
//   · service 的运行时 = Electron 以 ELECTRON_RUN_AS_NODE fork（Electron 自带 Node）
//   · 独立运行时     = system node（墨忆 fork 墨库 service 时用它）
// 用法：
//   node scripts/zvec-abi-probe.cjs
//   set ELECTRON_RUN_AS_NODE=1 && node_modules\.bin\electron scripts/zvec-abi-probe.cjs
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-abi-'));
const dir = path.join(tmp, 'probe');

(async () => {
  const runtime = process.versions.electron ? `electron ${process.versions.electron}` : `node ${process.versions.node}`;
  try {
    const z = await import('@zvec/zvec');
    const schema = new z.ZVecCollectionSchema({
      name: 'probe',
      vectors: {
        name: 'embedding',
        dataType: z.ZVecDataType.VECTOR_FP32,
        dimension: 4,
        indexParams: { metricType: z.ZVecMetricType.COSINE, indexType: z.ZVecIndexType.HNSW },
      },
      fields: [{ name: 'src_id', dataType: 2 }],
    });
    const collection = z.ZVecCreateAndOpen(dir, schema);
    collection.insertSync([{ id: 'a'.repeat(32), vectors: { embedding: [1, 0, 0, 0] }, fields: { src_id: 'probe-1' } }]);
    const hits = collection.querySync({ fieldName: 'embedding', vector: [1, 0, 0, 0], topk: 1 });
    const ok = Array.isArray(hits) && hits.length === 1;
    console.log(JSON.stringify({
      runtime, node: process.versions.node, modulesAbi: process.versions.modules,
      zvecLoad: 'ok', insert: 'ok', query: ok ? 'ok' : 'no-hit',
      rebuildNeeded: 'no（N-API 绑定，跨 Node/Electron ABI 通用）',
    }, null, 2));
    process.exit(ok ? 0 : 2);
  } catch (error) {
    console.log(JSON.stringify({ runtime, node: process.versions.node, modulesAbi: process.versions.modules, error: String((error && error.message) || error) }, null, 2));
    process.exit(1);
  }
})();
