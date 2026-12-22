// M5 测试：MCP 工具层回环 + 墨忆桥（fixture 库）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { splitMarkdownIntoChunks } from '../src/core/chunks.ts';
import { KbStore } from '../src/core/kb-store.ts';
import { extractGraph } from '../src/core/edges.ts';
import { kbSearchTool, kbGraphTool, kbTimelineTool, kbStatsTool } from '../src/core/mcp-tools.ts';
import { memoSearch } from '../src/core/memo-bridge.ts';

async function fixtureCtx(): Promise<{ ctx: Awaited<ReturnType<typeof fixtureStore>>['ctx']; tmp: string }> {
  const tmp = path.join(os.tmpdir(), `mokb-m5-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const store = await KbStore.open(path.join(tmp, 'kb.db'));
  await store.replaceDocChunks('momemo/dev/开发文档.md',
    splitMarkdownIntoChunks('momemo/dev/开发文档.md', '# 开发\n\n- [x] T3.1 记忆包导出：勾选条目落盘'), 'h1');
  // 图数据（nodes/edges）——graph/stats 工具依赖
  // extractGraph 已异步化（要读原文判需求节点）——必须 await
  const graph = await extractGraph(store, [{ root: 'G:\\15_mofamily\\docs', prefix: '' }]);
  await store.replaceGraph(graph.nodes, graph.edges);
  // V17 多源：MCP 工具 ctx 用 sources（默认源 prefix='' 与旧版 doc_path 一致）
  const ctx = { store, sources: [{ name: 'docs', root: 'G:\\15_mofamily\\docs', ignores: [], enabled: true, prefix: '' }] };
  return { ctx, tmp };
}

test('MCP 工具：kb_search 返回四段式 JSON（可序列化）', async () => {
  const { ctx } = await fixtureCtx();
  // zg 真实查询（依赖已建索引——CI 无 zg 时此工具直接抛错也符合契约；本机有 zg）
  try {
    const result = await kbSearchTool(ctx, '记忆包导出', 3) as { query: string; latest: unknown[]; paths: unknown[] };
    assert.equal(result.query, '记忆包导出');
    assert.ok(Array.isArray(result.latest));
    JSON.stringify(result); // 必须可序列化（MCP content 传输）
  } catch (e) {
    assert.ok(String((e as Error).message).includes('zg'), '失败必须与 zg 相关（工具层无逻辑错误）');
  }
});

test('MCP 工具：kb_timeline / kb_stats 纯本地（无 zg 依赖）', async () => {
  const { ctx } = await fixtureCtx();
  const timeline = kbTimelineTool(ctx, 'momemo/dev/开发文档.md') as unknown[];
  assert.ok(Array.isArray(timeline));
  const stats = kbStatsTool(ctx) as { kb: { chunks: number }; graph: { nodes: number } };
  assert.ok(stats.kb.chunks >= 1);
  assert.ok(stats.graph.nodes >= 1);
  JSON.stringify(stats);
});

test('MCP 工具：kb_graph 两跳子图（engine 如实）', async () => {
  const { ctx } = await fixtureCtx();
  const graph = await kbGraphTool(ctx, 'momemo/dev/开发文档.md', 2) as { engine: string; nodes: unknown[] };
  assert.ok(graph.engine === 'duckpgq' || graph.engine === 'js-bfs');
  assert.ok(graph.nodes.length >= 1);
  JSON.stringify(graph);
});

test('MCP 工具：空 query 拒绝（明确错误）', async () => {
  const { ctx } = await fixtureCtx();
  await assert.rejects(() => kbSearchTool(ctx, '  '), /query 必填/);
});

/** 墨忆 fixture：entries 表结构与 momemo DDL 一致。 */
async function fixtureMemoDb(file: string): Promise<void> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.exec(`CREATE TABLE entries (
    id TEXT PRIMARY KEY, software TEXT NOT NULL, project TEXT NOT NULL, content TEXT NOT NULL,
    time TEXT NOT NULL, collected_at TEXT NOT NULL, confidence TEXT NOT NULL, tags TEXT NOT NULL,
    source_path TEXT NOT NULL, owner TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    pending_index INTEGER NOT NULL DEFAULT 0)`);
  db.run(`INSERT INTO entries VALUES ('m1','workbuddy','jzWorkBuddy','授权模式支持 approval_mode 配置化','2026-11-20T10:00:00Z','2026-11-20T10:00:00Z','high','[]','md:x','momemo',0,0)`);
  db.run(`INSERT INTO entries VALUES ('m2','workbuddy','jzWorkBuddy','归档条目不应命中','2026-11-20T09:00:00Z','2026-11-20T09:00:00Z','high','[]','md:y','momemo',1,0)`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, Buffer.from(db.export()));
  db.close();
}

test('墨忆桥：关键词命中 + 归档排除 + LIKE 转义字面量', async () => {
  const tmp = path.join(os.tmpdir(), `mokb-m5-memo-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const dbFile = path.join(tmp, 'memory.db');
  await fixtureMemoDb(dbFile);
  // 命中未归档条目
  const hits = await memoSearch('授权模式', 5, dbFile);
  assert.equal(hits.length, 1, '归档条目不命中');
  assert.equal(hits[0].id, 'm1');
  assert.equal(hits[0].software, 'workbuddy');
  // LIKE 转义字面量（% 不当通配符）
  await fs.writeFile(path.join(tmp, 'probe'), '');
  const literal = await memoSearch('100%', 5, dbFile);
  assert.equal(literal.length, 0, '% 按字面量匹配（不误命中）');
  // 项目名命中
  const byProject = await memoSearch('jzWorkBuddy', 5, dbFile);
  assert.equal(byProject.length, 1);
  // Windows 路径结尾反斜杠：不得产生非法 LIKE 转义序列
  const pathQuery = await memoSearch('C:\\', 5, dbFile);
  assert.deepEqual(pathQuery, []);
});

test('墨忆桥：库不存在返回空数组（墨忆未安装降级）', async () => {
  const missing = path.join(os.tmpdir(), `mokb-m5-none-${process.pid}`, 'memory.db');
  assert.deepEqual(await memoSearch('任意', 5, missing), []);
});

test('墨忆桥：空关键词返回空数组（不查库）', async () => {
  assert.deepEqual(await memoSearch('  '), []);
});
