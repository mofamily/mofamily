// V22 隔离冒烟：跨源向量索引 + 近似重复识别 + 混合检索 的端到端实跑（真模型）。
//
// 场景（真实素材）：
//   · 源 A = 墨库真实文档（从 docs/mokb 复制）
//   · 源 B = 源 A 的一份"差一个标点"的副本 + 一篇无关文档
//   · 扫描 → 统一向量索引（跨源） → 近似重复族 → 混合检索（向量 + 关键词）
//
// 纪律：隔离临时目录；不扫真实 docs 根；不污染生产 registry；mofangProbe 替身离线。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import { dispatchApi } from '../src/service/routes.ts';
import { getVectorIndex, vectorStatus } from '../src/core/vector-runtime.ts';
import { probeVectorRuntime } from '../src/core/vector-index.ts';
import type { KbSource } from '../src/core/kb-settings.ts';

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v22-smoke-'));
const srcA = path.join(root, 'srcA');
const srcB = path.join(root, 'srcB');
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v22-db-'));
console.log(`[v22-smoke] 隔离目录 ${root}`);

// ── 素材：真实文档 + 差一行的副本 + 无关文档 ──
fs.mkdirSync(srcA, { recursive: true });
fs.mkdirSync(srcB, { recursive: true });
const realDocs = ['docs/mokb/requirements/需求文档.md', 'docs/mokb/product/产品文档.md'];
const copied: string[] = [];
for (const rel of realDocs) {
  const src = path.join('G:\\15_mofamily', rel.replace(/\//g, path.sep));
  if (!fs.existsSync(src)) continue;
  const target = path.join(srcA, path.basename(rel));
  fs.copyFileSync(src, target);
  copied.push(target);
  // 副本：源 B 里"差一个标点"的同一份内容 —— 精确指纹认不出，近似重复应该认出
  const text = fs.readFileSync(src, 'utf8');
  fs.writeFileSync(path.join(srcB, path.basename(rel)), text.replace(/\n\n/g, '。\n\n'), 'utf8');
}
fs.writeFileSync(path.join(srcB, '无关.md'), '# 烘焙笔记\n\n面团发酵温度控制在 26 度，烤箱预热 220 度，定时 18 分钟。\n', 'utf8');
console.log(`[v22-smoke] 素材：源 A ${copied.length} 篇真实文档 / 源 B ${copied.length} 份差一行的副本 + 1 篇无关文档`);

const store = await KbStore.open(path.join(dbDir, 'kb.db'));
const sources: KbSource[] = [
  { name: 'srcA', prefix: 'srcA', type: 'dir', root: srcA, ignores: [], enabled: true } as unknown as KbSource,
  { name: 'srcB', prefix: 'srcB', type: 'dir', root: srcB, ignores: [], enabled: true } as unknown as KbSource,
];

// ── 1. 扫描（走真实 API 分发 → 向量索引 + 近似重复 + 图 + zg）──
const scan = await dispatchApi({
  store,
  sources,
  method: 'POST',
  pathname: '/api/scan',
  searchParams: new URLSearchParams(),
  body: { mode: 'full' },
  mofangProbe: async () => false,
}) as { docs: number; chunks: number };
console.log(`[v22-smoke] 扫描：${scan.docs} 文档 / ${scan.chunks} 分片`);

// ── 2. 跨源统一向量索引 ──
const status = await vectorStatus(store);
check('向量运行时：可用且报告 ABI', status.enabled, status.reason ?? '');
check('向量运行时：集合已建且有条目', (status.indexed ?? 0) > 0, `indexed=${status.indexed}`);
const indexCount = await getVectorIndex(store).count();
check('跨源统一索引：两个源的分片进同一个集合', indexCount >= copied.length, `count=${indexCount}`);

// ── 3. 近似重复识别（真模型）──
const near = await dispatchApi({
  store, sources, method: 'GET', pathname: '/api/near-duplicates',
  searchParams: new URLSearchParams(), body: {},
}) as { groups: Array<{ docs: string[]; similarity: number }> };
check('近似重复：差一行的副本被识别成族', near.groups.length >= 1, `族数=${near.groups.length}`);
const crossSource = near.groups.find(g => g.docs.some(d => d.startsWith('srcA/')) && g.docs.some(d => d.startsWith('srcB/')));
check('近似重复：族跨两个源', !!crossSource, JSON.stringify(near.groups.map(g => g.docs)));
check('近似重复：相似度如实报告', (crossSource?.similarity ?? 0) > 0.9, `similarity=${crossSource?.similarity}`);

// ── 4. 混合检索（向量 + 关键词）──
const search = await dispatchApi({
  store, sources, method: 'GET', pathname: '/api/search',
  searchParams: new URLSearchParams({ q: '变更时间线与 git 归因' }), body: {},
}) as { latest: unknown[]; search?: { degraded: boolean; note: string; vectorHits: number; keywordHits: number } };
check('混合检索：未降级', search.search?.degraded === false, search.search?.note ?? '');
check('混合检索：向量路有命中', (search.search?.vectorHits ?? 0) > 0, `vectorHits=${search.search?.vectorHits}`);
check('混合检索：有关键词路命中', (search.search?.keywordHits ?? 0) > 0, `keywordHits=${search.search?.keywordHits}`);
check('混合检索：产出答案段', search.latest.length >= 1, `latest=${search.latest.length}`);

// ── 5. ABI 探针（当前运行时）──
const probe = await probeVectorRuntime();
check('ABI 探针：当前运行时可用', probe.available, probe.reason ?? '');
console.log(`[v22-smoke] 运行时：${probe.runtime} · modules ABI ${probe.modulesAbi}`);

store.close();
console.log(`[v22-smoke] 结果：${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
