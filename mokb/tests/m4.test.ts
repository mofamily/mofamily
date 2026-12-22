// M4 测试：边抽取（references/belongs/req 识别/supersedes）+ 图查询（DuckPGQ vs BFS 一致性）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { splitMarkdownIntoChunks } from '../src/core/chunks.ts';
import { KbStore } from '../src/core/kb-store.ts';
import { extractGraph } from '../src/core/edges.ts';
import { graphQuery, bfsTwoHops } from '../src/core/graph.ts';

/** 图 fixture 库：需求文档 → 设计文档 → 开发文档（Markdown 链接相连）+ frontmatter supersedes。 */
async function fixtureGraphStore(root: string): Promise<KbStore> {
  const store = await KbStore.open();
  await store.replaceDocChunks('momemo/requirements/需求文档.md',
    splitMarkdownIntoChunks('momemo/requirements/需求文档.md', '# 需求\n\n详见 [设计](../design/设计文档.md)。'), 'h1');
  await store.replaceDocChunks('momemo/design/设计文档.md',
    splitMarkdownIntoChunks('momemo/design/设计文档.md', '# 设计\n\n实现见 [开发](../dev/开发文档.md)。\n\nsupersedes: ../requirements/旧需求.md'), 'h2');
  await store.replaceDocChunks('momemo/dev/开发文档.md',
    splitMarkdownIntoChunks('momemo/dev/开发文档.md', '# 开发\n\n正文。'), 'h3');
  // 抽边（设计文档引用的旧需求不存在于库内——跳过；默认源仅用于路径解析）
  // extractGraph 已异步化（要读原文判需求节点）——必须 await
  const graph = await extractGraph(store, [{ root: 'G:\\15_mofamily\\docs', prefix: '' }]);
  await store.replaceGraph(graph.nodes, graph.edges);
  return store;
}

test('边抽取：references（相对路径解析）+ belongs + req 识别', async () => {
  const store = await fixtureGraphStore('G:\\15_mofamily\\docs');
  const nodes = store.graphNodes();
  const edges = store.graphEdges();

  const reqNode = nodes.find(n => n.path.includes('需求文档'));
  assert.ok(reqNode, '需求节点存在');
  assert.equal(reqNode.kind, 'req', '文件名含「需求」→ kind=req');

  const devNode = nodes.find(n => n.path.includes('开发文档'));
  assert.equal(devNode.kind, 'doc', '普通文档 kind=doc');

  const refEdge = edges.find(e => e.kind === 'references' && e.to_id.includes('设计文档'));
  assert.ok(refEdge, '需求→设计 references 边存在');
  const devRef = edges.find(e => e.kind === 'references' && e.from_id.includes('设计文档') && e.to_id.includes('开发文档'));
  assert.ok(devRef, '设计→开发 references 边存在');

  const belongs = edges.filter(e => e.kind === 'belongs');
  assert.ok(belongs.length >= 3, '每文档一条 belongs 边');
  assert.ok(nodes.some(n => n.id === 'project:momemo' && n.kind === 'dir'));
});

test('边抽取：supersedes 目标不在库内 → 跳过（不建悬空边）', async () => {
  const store = await fixtureGraphStore('G:\\15_mofamily\\docs');
  const edges = store.graphEdges();
  assert.ok(!edges.some(e => e.kind === 'supersedes'), '旧需求.md 不在库内——悬空边不建');
});

test('图查询：DuckPGQ 两跳 vs BFS 一致性（节点集相同）', async () => {
  const store = await fixtureGraphStore('G:\\15_mofamily\\docs');
  const center = 'doc:momemo/requirements/需求文档.md';
  const duck = await graphQuery(store, center, 2);
  const bfs = bfsTwoHops(store, center, 2);

  assert.equal(duck.engine, 'duckpgq', 'DuckPGQ 主路径可用（V2 结论 1.5.6）');
  const duckNodeIds = new Set(duck.nodes.map(n => n.id));
  const bfsNodeIds = new Set(bfs.nodes.map(n => n.id));
  assert.deepEqual(duckNodeIds, bfsNodeIds, '两跳节点集一致');
  // 两跳链：需求 → 设计 → 开发 全在子图
  assert.ok(duckNodeIds.has('doc:momemo/design/设计文档.md'), '一跳：设计');
  assert.ok(duckNodeIds.has('doc:momemo/dev/开发文档.md'), '二跳：开发');
  assert.ok(duckNodeIds.has('project:momemo'), 'belongs 邻居：项目节点');
});

test('图查询：孤立文档（无边）返回仅中心节点', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('lonely/x.md', splitMarkdownIntoChunks('lonely/x.md', '# 孤立文档'), 'h1');
  const graph = await extractGraph(store, [{ root: 'G:\\fake', prefix: '' }]);
  await store.replaceGraph(graph.nodes, graph.edges);
  const result = await graphQuery(store, 'doc:lonely/x.md', 2);
  assert.deepEqual(result.nodes.map(n => n.id).sort(), ['doc:lonely/x.md', 'project:lonely'], '仅中心 + belongs 项目节点');
});
