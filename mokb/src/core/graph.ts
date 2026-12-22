// 图查询封装（T4.2）：`graphQuery(pattern)` 单入口——隔离层防 DuckPGQ API 演进。
// 主路径：DuckDB 内存实例 + 插入 nodes/edges → 属性图 → GRAPH_TABLE 两跳（V2 结论：锁 1.5.6）。
// 降级预案：DuckPGQ 任何失败 → JS 邻接表 BFS（功能等价）——返回 engine 标记，UI 如实展示。
// 设计取舍：数据经 API 插入而非 attach kb.db 文件——sql.js atomicWrite（rename）与
// DuckDB 长持文件锁在 Windows 上互斥，attach 会锁死落盘。

import fs from 'node:fs';
import path from 'node:path';
import type { KbStore } from './kb-store.ts';

export interface GraphSubgraph {
  center: string;
  hops: number;
  nodes: Array<{ id: string; kind: string; title: string; path: string; depth: number }>;
  edges: Array<{ from_id: string; to_id: string; kind: string }>;
  engine: 'duckpgq' | 'js-bfs';
}

/** 全局图谱（V17 主视图）：全库节点/边直出 + 枢纽文档（按度数 top）。
 * 个人规模（数百节点）无需 DuckDB——store 读全量直出；下钻邻域仍走 graphQuery。 */
export function graphAll(store: KbStore, hubLimit = 8): {
  nodes: Array<{ id: string; kind: string; title: string; path: string }>;
  edges: Array<{ from_id: string; to_id: string; kind: string }>;
  hubs: Array<{ id: string; title: string; degree: number }>;
} {
  const nodes = store.graphNodes();
  const edges = store.graphEdges();
  // 枢纽度数只算语义边（references/supersedes/evolved-to）——belongs 是目录结构
  //（每文档恒 1 条），计入会把"被链最多"稀释成"文档数排行"（V18 整改）。
  const degree = new Map<string, number>();
  for (const e of edges) {
    if (e.kind === 'belongs') continue;
    degree.set(e.from_id, (degree.get(e.from_id) ?? 0) + 1);
    degree.set(e.to_id, (degree.get(e.to_id) ?? 0) + 1);
  }
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const hubs = [...degree.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, hubLimit)
    .map(([id, d]) => ({ id, title: nodeMap.get(id)?.title ?? id, degree: d }));
  return { nodes, edges, hubs };
}

/** BFS 两跳邻域（降级路径 + 一致性对照基线）。 */
export function bfsTwoHops(store: KbStore, center: string, hops: 1 | 2 = 2): GraphSubgraph {
  const nodes = store.graphNodes();
  const edges = store.graphEdges();
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const adjacency = new Map<string, Array<{ to: string; kind: string }>>();
  for (const e of edges) {
    if (!adjacency.has(e.from_id)) adjacency.set(e.from_id, []);
    adjacency.get(e.from_id)!.push({ to: e.to_id, kind: e.kind });
  }
  const depthMap = new Map<string, number>([[center, 0]]);
  let frontier = [center];
  for (let d = 1; d <= hops; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of adjacency.get(id) ?? []) {
        if (!depthMap.has(edge.to)) {
          depthMap.set(edge.to, d);
          next.push(edge.to);
        }
      }
    }
    frontier = next;
  }
  return {
    center,
    hops,
    nodes: [...depthMap.entries()].map(([id, depth]) => ({
      ...nodeMap.get(id)!,
      depth,
    })).filter(n => n.id),
    edges: edges.filter(e => depthMap.has(e.from_id) && depthMap.has(e.to_id)).map(e => ({ from_id: e.from_id, to_id: e.to_id, kind: e.kind })),
    engine: 'js-bfs',
  };
}

export async function loadDuckpgq(conn: { run(sql: string): Promise<unknown> }): Promise<void> {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const extension = [
    process.env.MOKB_DUCKPGQ_EXTENSION,
    resourcesPath ? path.join(resourcesPath, 'duckpgq', 'duckpgq.duckdb_extension') : '',
    path.resolve('build', 'duckpgq', 'duckpgq.duckdb_extension'),
  ].find(candidate => candidate && fs.existsSync(candidate));
  await conn.run(extension ? `LOAD '${extension.replace(/'/g, "''")}'` : 'LOAD duckpgq');
}

/** DuckPGQ 主路径：内存实例插数据 → 属性图 → 两跳。失败自动降级 BFS（engine 标记真实路径）。 */
export async function graphQuery(store: KbStore, center: string, hops: 1 | 2 = 2): Promise<GraphSubgraph> {
  try {
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const db = await DuckDBInstance.create(':memory:');
    const conn = await db.connect();
    await loadDuckpgq(conn);

    const nodes = store.graphNodes();
    const edges = store.graphEdges();
    await conn.run('CREATE TABLE nodes (id TEXT, kind TEXT, title TEXT, path TEXT)');
    await conn.run('CREATE TABLE edges (from_id TEXT, to_id TEXT, kind TEXT)');
    // 批量插入：多行 VALUES 分块（每块 ≤ 1000 个参数）——保持参数化（标题/路径不用手工转义），
    // 同时把 N 次 await 往返降到 N/块 次；万级节点从数百 ms 级降到数十 ms 级。
    const insertChunks = async (table: string, width: number, rows: string[][]): Promise<void> => {
      const size = Math.max(1, Math.floor(1000 / width));
      const placeholder = `(${Array(width).fill('?').join(', ')})`;
      for (let i = 0; i < rows.length; i += size) {
        const chunk = rows.slice(i, i + size);
        await conn.run(`INSERT INTO ${table} VALUES ${chunk.map(() => placeholder).join(', ')}`, chunk.flat());
      }
    };
    await insertChunks('nodes', 4, nodes.map(n => [n.id, n.kind, n.title, n.path]));
    await insertChunks('edges', 3, edges.map(e => [e.from_id, e.to_id, e.kind]));

    await conn.run(`
      CREATE PROPERTY GRAPH kb_graph
        VERTEX TABLES (nodes)
        EDGE TABLES (edges
          SOURCE KEY (from_id) REFERENCES nodes (id)
          DESTINATION KEY (to_id) REFERENCES nodes (id)
          LABEL ref);
    `);

    // 两跳 + 一跳两条查询合并（纯一跳邻居如 belongs 的 project 节点不在任何两跳链上，单独取）
    // 别名沿用 V2 验证过的形态（COLUMNS 别名避开变量名前缀——踩过 "Referenced table b not found" 解析坑）
    const oneHop = await conn.runAndReadAll(`
      SELECT dst FROM GRAPH_TABLE(kb_graph
        MATCH (a:nodes) -[e:ref]-> (b:nodes)
        WHERE a.id = '${center.replace(/'/g, "''")}'
        COLUMNS (b.id AS dst)
      )
    `);
    const twoHop = await conn.runAndReadAll(`
      SELECT mid, "end" FROM GRAPH_TABLE(kb_graph
        MATCH (a:nodes) -[e1:ref]-> (b:nodes) -[e2:ref]-> (c:nodes)
        WHERE a.id = '${center.replace(/'/g, "''")}'
        COLUMNS (b.id AS mid, c.id AS "end")
      )
    `);

    // 合并 → 子图节点集（中心 depth0 / 一跳 depth1 / 二跳 depth2，取最小深度）
    const depthMap = new Map<string, number>([[center, 0]]);
    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    for (const row of oneHop.getRowObjects() as Array<Record<string, unknown>>) {
      const id = String(row.dst);
      if (id !== center && !depthMap.has(id)) depthMap.set(id, 1);
    }
    for (const row of twoHop.getRowObjects() as Array<Record<string, unknown>>) {
      const b = String(row.mid);
      const c = String(row.end);
      if (b !== center && (!depthMap.has(b) || depthMap.get(b)! > 1)) depthMap.set(b, 1);
      if (c !== center && !depthMap.has(c)) depthMap.set(c, 2);
    }
    // 一跳边也在子图内（depth=1 节点之间的边补充：从全量边里过滤两端都在子图的）
    const subEdges = edges
      .filter(e => depthMap.has(e.from_id) && depthMap.has(e.to_id))
      .map(e => ({ from_id: e.from_id, to_id: e.to_id, kind: e.kind }));

    return {
      center,
      hops,
      nodes: [...depthMap.entries()].map(([id, depth]) => ({ ...nodeMap.get(id)!, depth })).filter(n => n.id),
      edges: subEdges,
      engine: 'duckpgq',
    };
  } catch (error) {
    // 降级（引擎标记如实）：DuckPGQ 扩展/语法/任何异常——降级原因打 stderr（诊断可见）
    console.error('[mokb] DuckPGQ 查询降级 js-bfs:', (error as Error).message.slice(0, 300));
    return bfsTwoHops(store, center, hops);
  }
}
