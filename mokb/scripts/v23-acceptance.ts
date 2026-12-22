// V23 验收脚本：把需求文档的 4 条验收标准做成**可重复执行**的自动断言（DoD#1/#2 的举证缺口）。
//
// 验收标准（docs/mokb/requirements/需求文档.md §六）：
//   ① 对 docs 站点做一次"这个需求最后定成什么样"的查询 → 返回最新内容 + 变更列表 + 可打开的文件路径
//   ② 修改一篇文档后增量扫描 → 时间线新增一条变更记录（git 与快照两种模式分别验证）
//   ③ 图谱视图能看到"需求文档 ↔ 设计文档 ↔ 提交"的关联边，节点点击可打开源文件
//   ④ 全程无任何网络出站请求
//
// 纪律：隔离临时目录（自建 git 仓库 + 非 git 目录各一份）；不扫真实 docs 根；不碰生产 registry。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { KbStore } from '../src/core/kb-store.ts';
import { dispatchApi } from '../src/service/routes.ts';
import { extractGraph } from '../src/core/edges.ts';
import type { KbSource } from '../src/core/kb-settings.ts';

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function mkSource(root: string, prefix: string): KbSource {
  return { name: prefix, prefix, type: 'dir', root, ignores: [], enabled: true } as unknown as KbSource;
}

async function scan(store: KbStore, sources: KbSource[], mode: 'full' | 'incremental' = 'full') {
  return dispatchApi({
    store, sources, method: 'POST', pathname: '/api/scan',
    searchParams: new URLSearchParams(), body: { mode },
    mofangProbe: async () => false,
  }) as { docs: number; chunks: number; events: number };
}

// ── 素材 A：git 仓库（需求 + 设计，互相引用）──
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-acc-git-'));
git(repo, 'init');
git(repo, 'config', 'user.email', 'acc@example.com');
git(repo, 'config', 'user.name', 'acc');
fs.mkdirSync(path.join(repo, 'requirements'), { recursive: true });
fs.mkdirSync(path.join(repo, 'design'), { recursive: true });
fs.writeFileSync(path.join(repo, 'requirements', '需求文档.md'),
  '# 日日新接入需求\n\n需求定稿：墨桥负责把免费模型接入客户端。\n详见 [设计](../design/设计文档.md)。\n', 'utf8');
fs.writeFileSync(path.join(repo, 'design', '设计文档.md'),
  '# 日日新接入设计\n\n设计要点：owner 标记 + 原子写。\n参考 [需求](../requirements/需求文档.md)。\n', 'utf8');
git(repo, 'add', '.');
git(repo, 'commit', '-m', '首次提交：需求与设计');

// ── 素材 B：非 git 目录（快照归因模式）──
const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-acc-plain-'));
fs.writeFileSync(path.join(plain, '快照文档.md'), '# 快照文档\n\n初版内容。\n', 'utf8');

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-acc-db-'));
const store = await KbStore.open(path.join(dbDir, 'kb.db'));
const sources = [mkSource(repo, 'git'), mkSource(plain, 'plain')];

console.log('[acc] 素材：git 仓库（需求↔设计）+ 非 git 目录（快照模式）');

// ── 验收② 前置：首次扫描 ──
const first = await scan(store, sources, 'full');
console.log(`[acc] 首次扫描：${first.docs} 文档 / ${first.chunks} 分片 / ${first.events} 事件`);

// ── 验收①：查询返回最新内容 + 变更列表 + 可打开路径 ──
const answer = await dispatchApi({
  store, sources, method: 'GET', pathname: '/api/search',
  searchParams: new URLSearchParams({ q: '日日新接入 需求定稿' }), body: {},
}) as { latest: Array<{ doc_path: string; content: string }>; timeline: unknown[]; paths: Array<{ doc_path: string; line_start: number }> };
check('验收①：查询返回最新内容段', answer.latest.length >= 1, `latest=${answer.latest.length}`);
check('验收①：返回变更列表（时间线）', Array.isArray(answer.timeline));
check('验收①：返回可打开的文件路径（含行号）', answer.paths.length >= 1 && answer.paths[0].doc_path.length > 0);
check('验收①：命中文档路径真实存在', fs.existsSync(path.join(repo, answer.paths[0].doc_path.replace(/^git\//, ''))));

// ── 验收②：改文档 → 增量扫描 → 变更记录新增（git 与快照两种模式分别验证）──
// 口径（V21 架构纠正）：git 模式的变更记录在 **git_commits 独立轨道**，快照模式在 **timeline**；
// 两条线互不混流——所以这里分别查两处，而不是都查 timeline。
const beforeGit = store.gitCommitsOfDoc('git/requirements/需求文档.md').length;
const beforePlain = store.timelineOfDoc('plain/快照文档.md').length;
fs.writeFileSync(path.join(repo, 'requirements', '需求文档.md'),
  '# 日日新接入需求\n\n需求定稿：墨桥负责把免费模型接入客户端（补：支持跳过配置）。\n详见 [设计](../design/设计文档.md)。\n', 'utf8');
git(repo, 'add', '.');
git(repo, 'commit', '-m', '需求补充：支持跳过配置');
fs.writeFileSync(path.join(plain, '快照文档.md'), '# 快照文档\n\n第二版内容（改了）。\n', 'utf8');
await scan(store, sources, 'incremental');
const gitVersions = store.gitCommitsOfDoc('git/requirements/需求文档.md');
const plainTimeline = store.timelineOfDoc('plain/快照文档.md');
const gitTimeline = store.timelineOfDoc('git/requirements/需求文档.md');
check('验收②：git 模式变更记录新增（独立轨道）', gitVersions.length > beforeGit, `${beforeGit} → ${gitVersions.length}`);
check('验收②：git 模式记录带提交标题（可追到具体提交）', gitVersions.some(v => v.subject.includes('需求补充')), gitVersions.map(v => v.subject).join(' | '));
check('验收②：快照模式变更记录新增（timeline 轨道）', plainTimeline.length > beforePlain, `${beforePlain} → ${plainTimeline.length}`);
check('验收②：两条轨道互不混流（timeline 里没有 git 事件）', gitTimeline.every(e => !e.source.startsWith('git:')), gitTimeline.map(e => e.source).join(','));

// ── 验收③：图谱关联边（需求↔设计 references；提交以 evidence 边属性呈现）──
const graph = await extractGraph(store, sources.map(s => ({ root: s.root, prefix: s.prefix })));
const refEdges = graph.edges.filter(e => e.kind === 'references');
check('验收③：图谱有 需求↔设计 references 边', refEdges.length >= 2, `实得 ${refEdges.length} 条`);
check('验收③：references 边连接需求与设计两份文档',
  refEdges.some(e => e.from_id.includes('需求文档') && e.to_id.includes('设计文档')));
const evidenceEdges = graph.edges.filter(e => e.kind === 'evidence');
check('验收③：图谱有"同提交共同变更"evidence 边（提交作为边属性，非独立节点）', evidenceEdges.length >= 1, `实得 ${evidenceEdges.length} 条`);
const docNode = graph.nodes.find(n => n.id.includes('需求文档'));
check('验收③：图谱节点可定位到源文件（点击可打开）', !!docNode && docNode.path.length > 0, docNode?.path ?? '');

// ── 验收④：全程无网络出站（静态可证：源码里除 127.0.0.1 外无 fetch/http 请求）──
const srcRoot = path.resolve(new URL('..', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const offenders: string[] = [];
const scanDir = path.join(srcRoot, 'src');
const walk = (dir: string): void => {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { walk(abs); continue; }
    if (!/\.(ts|vue)$/.test(e.name)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const urls = text.match(/https?:\/\/[^\s'"`)]+/g) ?? [];
    for (const url of urls) {
      // 允许：127.0.0.1 / localhost / 文档注释里的示例 URL
      if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) continue;
      if (/example\.com|\.invalid|example\.org/.test(url)) continue;
      offenders.push(`${path.relative(srcRoot, abs)} → ${url}`);
    }
  }
};
walk(scanDir);
check('验收④：源码中无非本机出站 URL', offenders.length === 0, offenders.slice(0, 3).join(' | '));

store.close();
console.log(`[acc] 结果：${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
