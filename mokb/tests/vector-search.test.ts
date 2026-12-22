// V22 跨源向量索引 / 近似重复识别 / 混合检索 单测。
//
// 分两层验证：
//   · 结构性（索引、标量字段、RRF 合并、降级）用确定性伪向量——快、稳、不依赖模型。
//   · 语义性（近似重复识别）用**真模型**（本地 bge-small-zh-v1.5，模型已在 %APPDATA% 就位）——
//     伪向量没有语义，"差一行"测不出近似，必须真向量才算证据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { ChunkVectorIndex, toDocId, probeVectorRuntime } from '../src/core/vector-index.ts';
import { detectNearDuplicates, groupIdOf, UnionFind } from '../src/core/near-duplicate.ts';
import { hybridSearch } from '../src/core/hybrid-search.ts';
import { pseudoEmbedding, embedText, cosineSimilarity, poolClsNormalized } from '../src/core/embedding.ts';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function chunk(id: string, doc_path: string, content: string): { id: string; doc_path: string; prefix: string; project: string; section: string | null; content: string; content_hash: string; time: number } {
  return {
    id, doc_path,
    prefix: doc_path.includes('/') ? doc_path.split('/')[0] : '',
    project: doc_path.split('/')[0] ?? '(root)',
    section: null, content, content_hash: `h-${id}`, time: Date.now(),
  };
}

test('ABI 探针：当前运行时能加载 zvec 并建集合', async () => {
  const probe = await probeVectorRuntime();
  assert.equal(probe.available, true, `向量运行时不可用：${probe.reason ?? ''}`);
  assert.ok(probe.modulesAbi, '报告 modules ABI');
});

test('跨源统一索引：两个源的分片进同一个集合，一次查询跨源命中', async () => {
  const dir = tmpDir('mokb-vec-');
  const index = new ChunkVectorIndex(dir, (text: string) => pseudoEmbedding(text));
  await index.upsertChunk(chunk('c1', 'srcA/a.md', 'alpha 内容'));
  await index.upsertChunk(chunk('c2', 'srcB/b.md', 'beta 内容'));
  await index.upsertChunk(chunk('c3', 'srcB/c.md', 'gamma 内容'));

  assert.equal(await index.count(), 3, '一个集合装下两个源的分片');

  const hits = await index.search('alpha 内容', 10);
  assert.ok(hits.length > 0, '有命中');
  assert.equal(hits[0].id, 'c1', '最相似的是 alpha');
  const prefixes = new Set(hits.map(h => String(h.fields?.prefix ?? '')));
  assert.ok(prefixes.size >= 1, '命中带源前缀标量字段');
  assert.equal(String(hits[0].fields?.doc_path), 'srcA/a.md', 'doc_path 标量字段正确');
  assert.equal(String(hits[0].fields?.src_id), 'c1', 'src_id 回指真源 chunk id');
});

test('标量过滤：按源前缀过滤（只返回该源的命中）', async () => {
  const dir = tmpDir('mokb-vec-filter-');
  const index = new ChunkVectorIndex(dir, (text: string) => pseudoEmbedding(text));
  await index.upsertChunk(chunk('f1', 'srcA/a.md', '共享关键词 内容'));
  await index.upsertChunk(chunk('f2', 'srcB/b.md', '共享关键词 内容'));
  const hits = await index.search('共享关键词 内容', 10, { prefixes: ['srcB'] });
  assert.ok(hits.length >= 1, '有命中');
  assert.ok(hits.every(h => String(h.fields?.prefix) === 'srcB'), '只返回指定源的命中');
});

test('doc id 映射：真源 id → 32 hex（zvec id 约束），稳定可重现', () => {
  const a = toDocId('chunk-abc');
  assert.equal(a.length, 32);
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(toDocId('chunk-abc'), a, '同 id 恒同映射');
  assert.notEqual(toDocId('chunk-abd'), a);
});

test('近似重复（真模型）：差一行的两份文档被认成同一族', async (t) => {
  // 本用例**硬依赖本地 embedding 模型**（模型不在 %APPDATA%\MoFamily\models\embed 时跳过并说明原因，
  // 不能让没有模型的机器整套 npm test 直接红）。
  try {
    await embedText('探针');
  } catch (error) {
    t.skip(`本地 embedding 模型不可用，跳过真模型近似重复用例：${(error as Error).message}`);
    return;
  }
  const dir = tmpDir('mokb-near-real-');
  const index = new ChunkVectorIndex(dir, embedText);
  const base = '# 墨库设计\n\n墨库负责文档分片、语义检索与关联图谱，是家族的知识沉淀层。\n第二行正文保持一致。';
  const near = '# 墨库设计\n\n墨库负责文档分片、语义检索与关联图谱，是家族的知识沉淀层。\n第二行正文保持一致！'; // 只差一个标点
  const other = '# 无关文档\n\n这段内容讲的是完全不同的东西，比如烘焙温度与面团发酵时间。';

  const va = await embedText(base);
  const vb = await embedText(near);
  const vo = await embedText(other);
  assert.ok(cosineSimilarity(va, vb) > 0.9, `近似两份相似度应很高（实得 ${cosineSimilarity(va, vb).toFixed(4)}）`);
  assert.ok(cosineSimilarity(va, vo) < 0.8, `无关两份相似度应低（实得 ${cosineSimilarity(va, vo).toFixed(4)}）`);

  await index.upsertChunk(chunk('n1', 'dirA/doc.md', base), va);
  await index.upsertChunk(chunk('n2', 'dirB/copy.md', near), vb);
  await index.upsertChunk(chunk('n3', 'dirC/other.md', other), vo);

  const { groups, pairs } = await detectNearDuplicates(index, [
    { id: 'n1', doc_path: 'dirA/doc.md', vector: va },
    { id: 'n2', doc_path: 'dirB/copy.md', vector: vb },
    { id: 'n3', doc_path: 'dirC/other.md', vector: vo },
  ], { threshold: 0.9 });

  assert.ok(pairs.length >= 1, '找到近似对');
  assert.ok(groups.length >= 1, '聚成近似族');
  const group = groups.find(g => g.docs.includes('dirA/doc.md'));
  assert.ok(group, '族含原始文档');
  assert.ok(group!.docs.includes('dirB/copy.md'), '族含差一行的副本');
  assert.ok(!group!.docs.includes('dirC/other.md'), '无关文档不进族');
  assert.ok(group!.similarity > 0.9, `族相似度如实（实得 ${group!.similarity}）`);
});

test('近似重复：同文档内的相似片段不算重复（只跨文档）', async () => {
  const dir = tmpDir('mokb-near-samedoc-');
  const index = new ChunkVectorIndex(dir, (text: string) => pseudoEmbedding(text));
  const v = pseudoEmbedding('同样的内容');
  await index.upsertChunk(chunk('s1', 'doc/a.md', '同样的内容'), v);
  await index.upsertChunk(chunk('s2', 'doc/b.md', '同样的内容'), v);
  const { groups } = await detectNearDuplicates(index, [
    { id: 's1', doc_path: 'doc/a.md', vector: v },
    { id: 's2', doc_path: 'doc/b.md', vector: v },
  ], { threshold: 0.5 });
  assert.equal(groups.length, 1, '跨文档的一族');
  assert.deepEqual(groups[0].docs, ['doc/a.md', 'doc/b.md']);
});

test('并查集与族 id：稳定可重现', () => {
  const uf = new UnionFind();
  uf.union('b', 'a');
  uf.union('c', 'a');
  const groups = [...uf.groups().values()].map(g => g.sort());
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0], ['a', 'b', 'c']);
  assert.equal(groupIdOf(['b', 'a', 'c']), groupIdOf(['a', 'b', 'c']), '族 id 与顺序无关');
});

test('混合检索：向量 + 关键词两路合并（RRF），并标记命中来源', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('srcA/a.md', [{
    id: 'k1', doc_path: 'srcA/a.md', section: '标题', content: '墨库的向量检索走 zvec 统一集合', line_start: 1, line_end: 2,
  }], 'h1');
  const dir = tmpDir('mokb-hybrid-');
  const index = new ChunkVectorIndex(dir, (text: string) => pseudoEmbedding(text));
  await index.upsertChunk(chunk('k1', 'srcA/a.md', '墨库的向量检索走 zvec 统一集合'));

  const result = await hybridSearch({
    query: '墨库的向量检索走 zvec 统一集合',
    topk: 5,
    sources: [],                       // 关键词路无源 → 只有向量路
    index,
    store,
  });
  assert.equal(result.degraded, false, '未降级');
  assert.ok(result.vectorHits >= 1, '向量路有命中');
  assert.ok(result.hits.length >= 1, '有合并结果');
  assert.ok(result.hits[0].sources.includes('vector'), '标记命中来源');
  store.close();
});

test('混合检索：向量路不可用 → 如实降级为纯关键词（不假装混合）', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('srcA/a.md', [{
    id: 'k2', doc_path: 'srcA/a.md', section: '标题', content: '关键词检索内容', line_start: 1, line_end: 2,
  }], 'h1');
  const broken = {
    // 模拟向量路不可用（原生模块缺失/ABI 不兼容）
    search: async () => { throw new Error('模拟：@zvec/zvec 原生模块加载失败'); },
  } as unknown as ChunkVectorIndex;
  const result = await hybridSearch({
    query: '关键词检索内容',
    topk: 5,
    sources: [],
    index: broken,
    store,
  });
  assert.equal(result.degraded, true, '标记降级');
  assert.ok(result.note.includes('向量路不可用'), '如实说明原因');
  store.close();
});

test('embedding 池化：CLS 取首 token + L2 归一化（纯函数，无需模型）', () => {
  const dim = 512;
  const data = new Float32Array(dim);
  data[0] = 3; data[1] = 4; data[2] = 99; // 第三个 token 不该被取（只取 CLS）
  const vec = poolClsNormalized(data, [1, 3, dim]);
  assert.equal(vec.length, dim);
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, 'L2 归一化（整维）');
  assert.ok(Math.abs(vec[0] / vec[1] - 3 / 4) < 1e-6, '首 token 的维度取值正确');
  assert.ok(vec[2] > vec[0], '只取首 token 的 512 维（不是第二个 token 的）');
});

test('近似重复族增量维护（回归）：后一次扫描不清空前一次的族', async () => {
  const store = await KbStore.open();
  const g1 = { id: 'near:aaa', members: [{ chunk_id: 'c1', doc_path: 'a/x.md' }], docs: ['a/x.md', 'a/y.md'], similarity: 0.97, created_at: '2026-12-09T00:00:00.000Z' };
  const g2 = { id: 'near:bbb', members: [{ chunk_id: 'c2', doc_path: 'b/z.md' }], docs: ['b/z.md', 'b/w.md'], similarity: 0.95, created_at: '2026-12-09T01:00:00.000Z' };

  await store.mergeNearGroups([g1]);
  assert.equal(store.nearGroups().length, 1, '首个族入库');

  await store.mergeNearGroups([g2]);
  const merged = store.nearGroups();
  assert.equal(merged.length, 2, '后一次合并**不清空**前一次的族（回归点）');
  assert.ok(merged.some(g => g.id === 'near:aaa'), '旧族还在');

  // 文档变了 → 它的旧族结论可能已不成立 → 摘掉重算；其它文档的族必须保留
  await store.purgeNearGroupsForDocs(['a/x.md']);
  const rest = store.nearGroups();
  assert.equal(rest.length, 1, '只摘掉受影响文档的族');
  assert.equal(rest[0].id, 'near:bbb', '无关族保留');
  store.close();
});
