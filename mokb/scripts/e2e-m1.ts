// M1 真实冒烟：docs 站点全量扫描 → 分片落库 kb.db → zg 真实查询 → 关联对齐。
// 运行：node --experimental-strip-types scripts/e2e-m1.ts
// 前置：zg --index 已在 docs 根建过索引（V1）；kb.db 落 productDir('mokb')。

import path from 'node:path';
import { productDir } from '@mofamily/kernel';
import { listFiles } from '../src/core/scanner.ts';
import { splitMarkdownIntoChunks } from '../src/core/chunks.ts';
import { KbStore } from '../src/core/kb-store.ts';
import { zgQuery } from '../src/core/zg.ts';

const DOCS_ROOT = 'G:\\15_mofamily\\docs';
const t0 = Date.now();

// ① 全量扫描（真实 docs 站点）
const files = await listFiles(DOCS_ROOT);
console.log(`[m1] 扫描 ${files.length} 个文件（${Date.now() - t0}ms）`);

// ② 分节 + 落库（只处理 .md）
const store = await KbStore.open(path.join(productDir('mokb'), 'kb.db'));
let chunkTotal = 0;
let docCount = 0;
for (const file of files) {
  if (!file.path.endsWith('.md')) continue;
  const abs = path.join(DOCS_ROOT, file.path);
  const content = await (await import('node:fs/promises')).readFile(abs, 'utf8').catch(() => null);
  if (content === null) continue;
  const drafts = splitMarkdownIntoChunks(file.path, content);
  await store.replaceDocChunks(file.path, drafts, file.hash);
  chunkTotal += drafts.length;
  docCount++;
}
const stats = store.stats();
console.log(`[m1] 分片落库: ${docCount} 文档 → ${chunkTotal} 分片（库内 ${stats.chunks}，项目分布 ${JSON.stringify(stats.byProject)}）`);

// ③ zg 真实查询（语义检索——zg 管检索）
const qStart = Date.now();
const hits = await zgQuery(DOCS_ROOT, '记忆包 导出 结构', 5);
console.log(`[m1] zg 查询「记忆包 导出 结构」: ${hits.length} 命中（${Date.now() - qStart}ms）`);

// ④ 关联对齐：zg 命中的文档路径在 kb.db 中有分片（职责分离的连接点）
let aligned = 0;
for (const hit of hits) {
  const rows = store.chunksOfDoc(hit.doc_path);
  const inRange = rows.some(r => hit.line_start >= r.line_start && hit.line_start <= r.line_end);
  if (rows.length) aligned++;
  console.log(`  #${hit.rank} ${hit.doc_path}:${hit.line_start}-${hit.line_end} 「${hit.heading}」— kb 分片 ${rows.length}，命中行所在分片: ${inRange ? '对齐' : '未对齐'}`);
}
console.log(`[m1] 关联对齐: ${aligned}/${hits.length} 命中文档在 kb.db 有分片元数据`);
console.log(`[m1] 总耗时 ${Date.now() - t0}ms`);
store.close();
