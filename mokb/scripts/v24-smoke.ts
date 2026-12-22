// V24 冒烟：家族沉淀通道端到端实跑（模拟"墨忆把记忆交给墨库"）。
//
// 场景（2026-12-09 用户定案的定位）：墨库不是墨忆的附属，而是家族产品的共同沉淀层——
//   记忆/账本/产物本质都是文件 → 交给墨库 → 分片 → 索引 → 可检索 → 进版本 → 连图谱。
// 断言：① 文件落进 <library>/momemo/ ② 自动登记为扫描源 ③ 分片入库（doc_path 前缀=momemo）
//      ④ 能被检索到 ⑤ 沉淀库纳入受管目录（→ 入库批次 git 提交 → 版本可追溯）⑥ 账本可查
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { KbStore } from '../src/core/kb-store.ts';
import { depositAndIndex } from '../src/service/routes.ts';
import { dispatchApi } from '../src/service/routes.ts';
import type { KbSettings } from '../src/core/kb-settings.ts';

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v24-db-'));
const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v24-src-'));
const memoryFile = path.join(srcDir, 'MEMORY.md');
fs.writeFileSync(memoryFile,
  '# 项目记忆\n\n墨库的家族沉淀通道打通了：记忆文件交进墨库即可分片、检索、进版本。\n关键约束：同内容按产品分家，不跨产品去重。\n',
  'utf8');

const store = await KbStore.open(path.join(dbDir, 'kb.db'));
const settings: KbSettings = { sources: [], chunking: (await import('../src/core/kb-settings.ts')).DEFAULT_CHUNKING, notifyEnabled: false };

console.log('[v24] 模拟墨忆沉淀一条项目记忆');
const outcome = await depositAndIndex(store, settings, {
  product: 'momemo',
  files: [memoryFile],
  title: '项目记忆 · 沉淀通道',
}, { save: async (next) => next });

check('沉淀：文件落进 <library>/momemo/', outcome.deposit.deposited.length === 1, JSON.stringify(outcome.deposit.errors));
check('沉淀：内容原样保留', outcome.deposit.deposited[0]
  ? fs.readFileSync(outcome.deposit.deposited[0].stored_path, 'utf8').includes('家族沉淀通道')
  : false);
check('沉淀：自动登记为扫描源（prefix=momemo）', outcome.sources.some(s => s.prefix === 'momemo'), outcome.sources.map(s => s.prefix).join(','));
check('沉淀：分片入库', (outcome.scan?.chunks ?? 0) >= 1, `chunks=${outcome.scan?.chunks}`);

const docPaths = store.docsList().map(d => d.doc_path);
check('沉淀：doc_path 带产品前缀', docPaths.some(p => p.startsWith('momemo/')), docPaths.join(','));

const answer = await dispatchApi({
  store, sources: outcome.sources, method: 'GET', pathname: '/api/search',
  searchParams: new URLSearchParams({ q: '家族沉淀通道 分片 检索' }), body: {},
}) as { latest: Array<{ doc_path: string; content: string }> };
check('沉淀：沉淀内容可被检索到', answer.latest.some(c => c.doc_path.startsWith('momemo/')), `命中 ${answer.latest.length} 段`);

check('沉淀：沉淀库纳入受管目录（→ 入库批次自动提交版本）',
  store.managedDirs().some(d => d.endsWith(path.join('mokb', 'library')) || d.includes('library')),
  store.managedDirs().join(' | '));

// 版本：受管目录在入库批次结束时被 git init + 提交（沉淀内容自带版本历史）
const momemoDir = outcome.deposit.library_dir;
check('沉淀：产品目录已建 git 仓库（受管目录自动 init）', fs.existsSync(path.join(momemoDir, '.git')), momemoDir);
try {
  const log = execFileSync('git', ['-C', momemoDir, 'log', '--oneline'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  check('沉淀：入库批次产生了版本提交', log.split('\n').filter(Boolean).length >= 1, log.slice(0, 120));
} catch (error) {
  check('沉淀：入库批次产生了版本提交', false, `git log 失败：${(error as Error).message}`);
}

const ledger = store.listDeposits();
check('沉淀：账本可查（含来源路径，可回溯）', ledger.length === 1 && ledger[0].source_path === memoryFile);
const stats = store.depositStats();
check('沉淀：按产品统计', stats.some(s => s.product === 'momemo' && s.files === 1), JSON.stringify(stats));

// 幂等：同内容再来一次 → 不重复入库
const again = await depositAndIndex(store, { ...settings, sources: outcome.sources }, {
  product: 'momemo', files: [memoryFile],
}, { save: async (next) => next });
check('沉淀：幂等（同内容重复沉淀被跳过）', again.deposit.deposited.length === 0 && again.deposit.skipped.length === 1,
  `deposited=${again.deposit.deposited.length} skipped=${again.deposit.skipped.length}`);

// ── HTTP 层：家族产品实际就是通过这条通道沉淀的（Bearer + 信封）──
const svcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v24-svc-'));
const svcStore = await KbStore.open(path.join(svcDir, 'kb.db'));
const svcToken = 'v24-smoke-token';
const { startService } = await import('../src/service/server.ts');
const handle = await startService({
  store: svcStore,
  settingsFile: path.join(svcDir, 'kb-settings.json'),
  port: 0,
  token: svcToken,
});
const ledgerFile = path.join(srcDir, '账本导出.md');
fs.writeFileSync(ledgerFile, '# 墨镜账本导出\n\n本次会话共 12 次调用，失败 1 次。\n', 'utf8');
const res = await fetch(`http://127.0.0.1:${handle.port}/api/deposit`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${svcToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ product: 'molens', files: [ledgerFile] }),
});
const payload = await res.json() as { payload?: { deposit?: { deposited?: unknown[] } } };
check('沉淀：HTTP + Bearer 通道可用（家族产品实际走的路）',
  res.ok && (payload.payload?.deposit?.deposited?.length ?? 0) === 1, `HTTP ${res.status}`);
const svcDocs = svcStore.docsList().map(d => d.doc_path);
check('沉淀：HTTP 通道落库后 doc_path 带产品前缀', svcDocs.some(p => p.startsWith('molens/')), svcDocs.join(','));
await handle.close();
svcStore.close();

store.close();
console.log(`[v24] 结果：${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
