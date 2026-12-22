// 墨家族 · 跨产品功能测试（2026-12-10）
//
// 目的：家族产品的价值在**相互关联**上——单测各家看不出关联是否真的通。
//       本脚本按真实链路走一遍跨产品调用（内核 familyCall：registry 发现 + 令牌鉴权 + 信封校验）。
//
// 隔离：APPDATA 指向临时目录 → 家族数据根（%APPDATA%\MoFamily）与 registry 全在临时区，
//       **不碰生产数据、不写生产 registry**；各产品的 HOME 型数据源也用 env 覆盖到临时目录。
//
// 覆盖的链路：
//   L1 墨渠 → 墨库：墨渠产物自动注册为墨库扫描源并入库（真实 HTTP + Bearer + 信封 + 扫描）
//   L2 墨渠 → 墨库：幂等（重复注册不重复建源）+ 尊重用户在墨库里的「停用」设置
//   L3 墨库 → 墨忆：联合检索跨产品只读墨忆 memory.db
//   L4 墨枢 → 墨忆：读取墨忆导出的记忆包（派发时随附项目背景）
//   L5 墨枢 → 墨镜：registry 发现 + 令牌 + /ledger/health；墨镜不在时如实降级
//   L6 墨镜 ← 墨桥口径 inbound：采集入账（幂等键 + 游标推进 + 重放不重复）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mofamily-acc-'));
process.env.APPDATA = tmp;
process.env.LOCALAPPDATA = tmp;
process.env.MOKB_DOCS_ROOT = path.join(tmp, 'empty-docs');   // 墨库默认源指向空的临时目录（不扫真实 docs）
const env = process.env;
const familyRoot = path.join(tmp, 'MoFamily');
fs.mkdirSync(familyRoot, { recursive: true });

const requireMomemo = createRequire(path.join('G:/15_mofamily/momemo/package.json'));

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}
function section(title: string): void { console.log(`\n[${title}]`); }

// 动态导入（各产品的模块按其自身 node_modules 解析依赖）
const { defineCapability } = await import('../mokernel/src/capability/defineCapability.ts');
const { register } = await import('../mokernel/src/capability/registry.ts');
const { KbStore } = await import('../mokb/src/core/kb-store.ts');
const { startService } = await import('../mokb/src/service/server.ts');
const { dispatchApi } = await import('../mokb/src/service/routes.ts');
const { syncMokbSource } = await import('../mochannel/src/core/mokb-sync.ts');
const { listMomemoPacks, loadPackText } = await import('../mohub/src/service/pack.ts');
const { getMolensHealth, resetMolensHealthCache } = await import('../mohub/src/service/molens-bridge.ts');
const { startLedgerEndpoints, ensureToken } = await import('../molens/src/core/endpoints.ts');
const { Ledger } = await import('../molens/src/core/ledger.ts');
const { ingestInbound } = await import('../molens/src/core/ingest.ts');

console.log(`[family-acc] 隔离目录 ${tmp}（家族数据根 ${familyRoot}）`);

// ═══════════════ L1 墨渠 → 墨库 ═══════════════
section('L1 墨渠 → 墨库：产物自动入库');
const mokbDir = path.join(familyRoot, 'mokb');
fs.mkdirSync(mokbDir, { recursive: true });
const mokbToken = 'acc-mokb-token';
fs.writeFileSync(path.join(mokbDir, 'token'), mokbToken, 'utf8');
const mokbStore = await KbStore.open(path.join(mokbDir, 'kb.db'));
// 预置一个默认源（空的临时目录）——模拟用户已有一个 docs 源，墨渠的源排在后面拿独立前缀
await mokbStore.setSetting('kb-settings', JSON.stringify({
  sources: [{ name: 'docs', root: env.MOKB_DOCS_ROOT, type: 'dir', ignores: [], enabled: true, prefix: '' }],
  chunking: { extensions: ['.md', '.txt'], maxChunkChars: 2000, overlapChars: 200, minChunkChars: 100, headingLevel: 6 },
  notifyEnabled: false,
}));
const mokbService = await startService({
  store: mokbStore,
  settingsFile: path.join(mokbDir, 'kb-settings.json'),
  port: 0,
  token: mokbToken,
});
await register(defineCapability({
  id: 'mokb', name: '墨库 MoKB', version: '0.1.0',
  port: mokbService.port, capabilities: ['kb-search'], dataDir: mokbDir,
}), { env });
console.log(`  墨库 service 端口 ${mokbService.port}（registry 已登记）`);

const outDir = path.join(familyRoot, 'mochannel', 'out');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, '网页A.md'), '# 网页A\n\n墨渠产出的知识点：家族沉淀层。\n', 'utf8');

const sync = await syncMokbSource(outDir, env);
check('L1 墨渠→墨库：产物自动注册并入库（familyCall 真链路）', sync.ok, sync.message);
const mokbDocs = mokbStore.docsList().map(d => d.doc_path);
check('L1 墨渠→墨库：墨库库里有该产物', mokbDocs.some(p => p.includes('网页A.md')), mokbDocs.join(' | '));
check('L1 墨渠→墨库：doc_path 带 mochannel 前缀（独立命名空间）', mokbDocs.some(p => p.startsWith('mochannel/')), mokbDocs.join(' | '));

// ═══════════════ L2 幂等 + 尊重停用 ═══════════════
section('L2 墨渠 → 墨库：幂等与「尊重停用」');
const sync2 = await syncMokbSource(outDir, env);
check('L2 重复同步不报错（幂等：源已存在则不重复建源）', sync2.ok, sync2.message);
const settingsAfter = JSON.parse(mokbStore.getSetting('kb-settings') ?? '{}');
const mochannelSources = (settingsAfter.sources ?? []).filter((s: { root: string }) => String(s.root).replace(/\\/g, '/') === outDir.replace(/\\/g, '/'));
check('L2 墨库里 mochannel 源只有一个（没有重复建源）', mochannelSources.length === 1, `实得 ${mochannelSources.length}`);
// 用户在墨库里停用了 mochannel 源 → 墨渠不得悄悄重开。
// 必须走**服务的真实 HTTP 设置端点**（服务持内存态设置；直接改库里的表不生效——这正是产品的真实路径）。
const disableRes = await fetch(`http://127.0.0.1:${mokbService.port}/api/settings-set`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${mokbToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    sources: (settingsAfter.sources ?? []).map((s: { root: string; enabled: boolean }) => (
      String(s.root).replace(/\\/g, '/') === outDir.replace(/\\/g, '/') ? { ...s, enabled: false } : s
    )),
  }),
});
const disableJson = await disableRes.json() as { payload?: { sources?: Array<{ root: string; enabled?: boolean }> } };
const disabledNow = (disableJson.payload?.sources ?? []).find(s => String(s.root).replace(/\\/g, '/') === outDir.replace(/\\/g, '/'));
check('L2 能在墨库里停用 mochannel 源（真实 HTTP 设置路径）', disableRes.ok && disabledNow?.enabled === false, `HTTP ${disableRes.status}`);
const sync3 = await syncMokbSource(outDir, env);
check('L2 尊重用户的停用设置（不悄悄重开）', !sync3.ok && sync3.message.includes('停用'), sync3.message);

// ═══════════════ L3 墨库 → 墨忆（联合检索） ═══════════════
section('L3 墨库 → 墨忆：联合检索读墨忆记忆库');
const momemoDir = path.join(familyRoot, 'momemo');
fs.mkdirSync(momemoDir, { recursive: true });
const initSqlJs = requireMomemo('sql.js');
const SQL = await initSqlJs();
const memoryDb = new SQL.Database();
memoryDb.run(`CREATE TABLE entries (
  id TEXT PRIMARY KEY, software TEXT NOT NULL, project TEXT NOT NULL, content TEXT NOT NULL,
  time TEXT NOT NULL, collected_at TEXT NOT NULL, confidence TEXT NOT NULL, tags TEXT NOT NULL,
  source_path TEXT NOT NULL, owner TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
  pending_index INTEGER NOT NULL DEFAULT 0, project_label TEXT)`);
memoryDb.run('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [
  'mem-1', 'workbuddy', 'demo', '墨忆里的一条记忆：家族沉淀通道已打通。', '2026-12-10T09:00:00.000Z',
  '2026-12-10T09:00:00.000Z', 'high', '[]', 'C:\\demo\\MEMORY.md', 'momemo', 0, 0, null,
]);
fs.writeFileSync(path.join(momemoDir, 'memory.db'), Buffer.from(memoryDb.export()));
memoryDb.close();

const memoSearch = await dispatchApi({
  store: mokbStore, sources: [], method: 'GET', pathname: '/api/memo-search',
  searchParams: new URLSearchParams({ q: '家族沉淀通道' }), body: {},
}) as { hits?: unknown[]; items?: unknown[] } | unknown[];
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : ((v as { hits?: unknown[]; items?: unknown[] })?.hits ?? (v as { items?: unknown[] })?.items ?? []));
const memoHits = asArray(memoSearch);
check('L3 墨库→墨忆：联合检索命中墨忆记忆', memoHits.length >= 1, JSON.stringify(memoSearch).slice(0, 160));
const memoMiss = await dispatchApi({
  store: mokbStore, sources: [], method: 'GET', pathname: '/api/memo-search',
  searchParams: new URLSearchParams({ q: '绝不可能出现的词zzz' }), body: {},
}) as { hits?: unknown[]; items?: unknown[] } | unknown[];
check('L3 墨库→墨忆：查不到时返回空（不报错、不串味）', asArray(memoMiss).length === 0);

// ═══════════════ L4 墨枢 → 墨忆（记忆包） ═══════════════
section('L4 墨枢 → 墨忆：读取导出的记忆包');
const exportsDir = path.join(momemoDir, 'exports');
fs.mkdirSync(exportsDir, { recursive: true });
fs.writeFileSync(path.join(exportsDir, '2026-12-10T090000.json'), JSON.stringify({
  version: 1, exportedAt: '2026-12-10T09:00:00.000Z', project: 'demo',
  entries: [{ id: 'mem-1', software: 'workbuddy', project: 'demo', content: '墨忆的记忆条目', time: '2026-12-10T09:00:00.000Z', confidence: 'high', tags: [], source_path: 'x', owner: 'momemo' }],
}), 'utf8');
const packs = await listMomemoPacks(exportsDir);
check('L4 墨枢→墨忆：列出墨忆导出的记忆包', packs.length === 1, JSON.stringify(packs).slice(0, 160));
let packText = '';
try {
  packText = await loadPackText(path.join(exportsDir, '2026-12-10T090000.json'), exportsDir);
} catch (error) {
  packText = `ERR:${(error as Error).message}`;
}
check('L4 墨枢→墨忆：记忆包可渲染成随任务携带的文本', packText.includes('墨忆的记忆条目'), packText.slice(0, 120));

// ═══════════════ L5 墨枢 → 墨镜（健康联动） ═══════════════
section('L5 墨枢 → 墨镜：健康联动与降级');
const molensDir = path.join(familyRoot, 'molens');
fs.mkdirSync(molensDir, { recursive: true });
const molensToken = await ensureToken(path.join(molensDir, 'token'));
const molensLedger = await Ledger.open(path.join(molensDir, 'ledger.db'));
const molensEndpoints = await startLedgerEndpoints({ ledger: molensLedger, port: 0, token: molensToken });
await register(defineCapability({
  id: 'molens', name: '墨镜 MoLens', version: '0.1.0',
  port: molensEndpoints.port, capabilities: ['ledger-health'], dataDir: molensDir,
}), { env });
console.log(`  墨镜端点端口 ${molensEndpoints.port}（registry 已登记）`);
resetMolensHealthCache();
const health = await getMolensHealth({ env, force: true });
check('L5 墨枢→墨镜：拉到墨镜健康（registry+令牌+信封）', health.available === true, JSON.stringify(health).slice(0, 200));
// 墨镜停掉 → 墨枢必须如实降级（available:false + 原因），不能装作没事
await molensEndpoints.close();
resetMolensHealthCache();
const healthDown = await getMolensHealth({ env, force: true });
check('L5 墨枢→墨镜：墨镜不在时如实降级（available:false + 原因）', healthDown.available === false && !!healthDown.error, JSON.stringify(healthDown).slice(0, 200));

// ═══════════════ L6 墨镜 ← 墨桥口径 inbound ═══════════════
section('L6 墨镜 ← 墨桥口径 inbound：采集入账');
const inboundDir = path.join(molensDir, 'inbound', 'bridge');
fs.mkdirSync(inboundDir, { recursive: true });
const callEvent = {
  software: 'mobridge', model: 'm-test', upstream: 'u-test',
  time: '2026-12-10T10:00:00.000Z', ok: true, latencyMs: 120, tokensIn: 10, tokensOut: 20,
};
fs.writeFileSync(path.join(inboundDir, '2026-12-10.jsonl'), JSON.stringify(callEvent) + '\n', 'utf8');
const ingest1 = await ingestInbound({ dataDir: molensDir, ledger: molensLedger });
check('L6 墨镜←墨桥口径：inbound 采集入账', ingest1.inserted >= 1, JSON.stringify(ingest1));
const ingest2 = await ingestInbound({ dataDir: molensDir, ledger: molensLedger });
check('L6 墨镜←墨桥口径：重放不重复计数（幂等）', ingest2.inserted === 0, JSON.stringify(ingest2));

// ═══════════════ L7 墨忆 → 墨库（家族沉淀通道） ═══════════════
section('L7 墨忆 → 墨库：家族沉淀通道（V23 新链路）');
const { familyApi } = await import('../mokernel/src/ipc/contracts.ts');
const memoryFile = path.join(momemoDir, 'MEMORY.md');
fs.writeFileSync(memoryFile, '# 墨忆项目记忆\n\n沉淀通道：记忆文件交给墨库即可分片、检索、进版本。\n', 'utf8');
const deposit = await familyApi.mokb.deposit({ product: 'momemo', files: [memoryFile], title: '项目记忆' }, { env });
check('L7 墨忆→墨库：familyApi.mokb.deposit 真实链路可用', deposit.ok, JSON.stringify(deposit).slice(0, 220));
const depositedDocs = mokbStore.docsList().map(d => d.doc_path);
check('L7 墨忆→墨库：沉淀的记忆进入墨库（doc_path 前缀 momemo）', depositedDocs.some(p => p.startsWith('momemo/') && p.includes('MEMORY')), depositedDocs.join(' | '));
const depositAgain = await familyApi.mokb.deposit({ product: 'momemo', files: [memoryFile] }, { env });
const depositAgainData = (depositAgain as { data?: { deposit?: { deposited?: unknown[]; skipped?: unknown[] } } }).data?.deposit;
check('L7 墨忆→墨库：同内容重复沉淀被幂等跳过', (depositAgainData?.deposited?.length ?? 0) === 0 && (depositAgainData?.skipped?.length ?? 0) === 1,
  JSON.stringify(depositAgainData).slice(0, 160));

// 收尾
await mokbService.close();
mokbStore.close();
await molensLedger.close();

console.log(`\n[family-acc] 结果：${pass} PASS / ${fail} FAIL`);
console.log(`[family-acc] 隔离目录（可整体删除）：${tmp}`);
if (fail > 0) process.exit(1);
