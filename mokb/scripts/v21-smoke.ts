// V21 隔离冒烟：两条轨道分离 + 跨目录副本 + 受管目录版本提交 的端到端实跑（2026-12-08）。
//
// 场景（用户诉求原型）：
//   · 受管目录（统一配置目录/落库目录）：外部把文件复制进来 → 墨库索引 → 入库批次自动提交版本
//   · 同一份内容放在两个目录 → 识别为一个内容实体 + 副本清单 + 图谱副本边
//   · git 版本历史是 **git 的事**，独立轨道；墨库变更史只承载扫描归因——两条线不混流
//
// 纪律：隔离目录（自建临时 git 仓库），不扫真实 docs 根、不污染生产 registry；
//      mofangProbe 替身返回离线（不触碰墨坊）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { KbStore } from '../src/core/kb-store.ts';
import { scanAndAttribute } from '../src/service/routes.ts';
import { extractGraph } from '../src/core/edges.ts';
import { assembleAnswer } from '../src/core/answer.ts';
import { gitHistoryOfDoc } from '../src/core/git-history.ts';
import { repoStatus } from '../src/core/managed-repo.ts';
import type { KbSource } from '../src/core/kb-settings.ts';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v21-smoke-'));
console.log(`[v21-smoke] 隔离目录 ${tmp}`);

// ── 造一个受管目录（带历史）：同一份内容放两个目录 + 一次后续修改 ──
git(tmp, 'init');
git(tmp, 'config', 'user.email', 'mokb-smoke@example.com');
git(tmp, 'config', 'user.name', 'mokb-smoke');
fs.mkdirSync(path.join(tmp, 'docsA'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docsB'), { recursive: true });
const shared = '# 共享文档\n\n这是同一份内容，被放在两个目录下。\n第二行正文。\n';
fs.writeFileSync(path.join(tmp, 'docsA', 'shared.md'), shared);
fs.writeFileSync(path.join(tmp, 'docsB', 'shared.md'), shared);
fs.writeFileSync(path.join(tmp, 'docsA', 'edited.md'), '# 被改过的文档\n\n第一版正文。\n');
git(tmp, 'add', '.');
git(tmp, 'commit', '-m', '首次提交：两处同一份内容');
fs.writeFileSync(path.join(tmp, 'docsA', 'edited.md'), '# 被改过的文档\n\n第二版正文（改过）。\n');
git(tmp, 'add', '.');
git(tmp, 'commit', '-m', '改被改过的文档');

// ── 跑真实扫描管线（扫描 → 富化 → 图重建 → 受管目录批次提交）──
// kb.db 放在受管目录之外（真实形态：数据在 %APPDATA%，内容在受管目录）
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mokb-v21-db-'));
const dbFile = path.join(dbDir, 'kb.db');
const store = await KbStore.open(dbFile);
await store.setManagedDirs([tmp]);           // 该目录 = 受管目录（墨库自己管的落库目录）
const sources: KbSource[] = [{
  name: 'fixture', prefix: '', type: 'dir', root: tmp,
  ignores: [], enabled: true, chunking: undefined,
} as unknown as KbSource];

const result = await scanAndAttribute(store, sources, undefined, undefined, { mofangProbe: async () => false });
console.log(`[v21-smoke] 扫描：${result.docs} 文档 / ${result.chunks} 分片 / 图 ${result.graph.nodes} 节点 ${result.graph.edges} 边`);
console.log(`[v21-smoke] 操作流水：${store.listOps(1)[0]?.text ?? '(无)'}`);

// ── 断言 1：两条轨道分离 ──
const timeline = store.timelineAll(100);
check('轨道分离：墨库变更史里没有 git 事件', !timeline.some(e => e.source.startsWith('git:')));
const versions = store.gitCommitsOfDoc('docsA/edited.md');
check('轨道分离：git 版本在独立表里', versions.length >= 1, `实得 ${versions.length} 条`);
check('轨道分离：git 版本带提交标题', versions.some(v => v.subject.includes('改被改过的文档')));
const view = gitHistoryOfDoc(store, 'docsA/edited.md');
check('轨道分离：版本历史视图可读且独立', view.versions.length === versions.length);

// ── 断言 2：受管目录的版本提交（提交时机定案①：入库批次结束即提交）──
const status = await repoStatus(tmp, [tmp]);
check('受管目录：已建仓', status.isRepo, '墨库为受管目录建仓');
check('受管目录：入库批次产生了版本提交', !!status.lastCommit, status.lastCommit?.subject ?? '无提交');
check('受管目录：提交信息带批次与统计', (status.lastCommit?.subject ?? '').includes('墨库入库'));
check('受管目录：提交后工作区干净', status.dirty === false, `待处理 ${status.pending.length} 项`);

// ── 断言 3：跨目录同一内容 → 实体 + 副本 + 重复分组 ──
const groups = store.duplicateGroups();
const fileGroup = groups.find(g => g.kind === 'file');
check('副本识别：同一内容跨两目录 → 重复分组', !!fileGroup, `分组数 ${groups.length}`);
check('副本识别：分组含两个目录的路径', !!fileGroup && fileGroup.docs.includes('docsA/shared.md') && fileGroup.docs.includes('docsB/shared.md'));
const copies = store.copiesOfDoc('docsB/shared.md');
check('副本识别：副本清单含另一目录', copies.some(c => c.docs.includes('docsA/shared.md')));

// ── 断言 4：图谱副本边 ──
// extractGraph 已异步化（读原文判需求节点）——必须 await
const graph = await extractGraph(store, [{ root: tmp, prefix: '' }]);
const dupEdges = graph.edges.filter(e => e.kind === 'duplicate-of');
check('图谱：duplicate-of 边连接两处副本', dupEdges.length >= 1, `实得 ${dupEdges.length} 条`);
const evidenceEdges = graph.edges.filter(e => e.kind === 'evidence');
check('图谱：evidence 边标记共同变更的文档', evidenceEdges.length >= 1, `实得 ${evidenceEdges.length} 条`);

// ── 断言 5：检索命中同一内容两处 → 去重为一条 ──
const fakeHits = [
  { rank: 1, doc_path: 'docsA/shared.md', line_start: 1, line_end: 2, heading: '共享文档', heading_level: 1, scope: '', preview: '' },
  { rank: 2, doc_path: 'docsB/shared.md', line_start: 1, line_end: 2, heading: '共享文档', heading_level: 1, scope: '', preview: '' },
];
const answer = assembleAnswer(store, '共享文档', fakeHits);
check('检索去重：同一内容只出一段', answer.latest.length === 1, `实得 ${answer.latest.length} 段`);
check('检索去重：另一处折进 mergedHits', answer.mergedHits.length === 1 && answer.mergedHits[0].merged_docs.includes('docsB/shared.md'));
check('答案带副本段（同一内容还在哪些目录）', answer.copies.some(c => c.docs.length >= 2));

store.close();
console.log(`[v21-smoke] 结果：${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
