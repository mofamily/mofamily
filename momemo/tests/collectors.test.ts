// V17 多源采集测试：trae（jsonl）/ qoder（md 双根）/ mofang（sessions.db 快照）三家适配器
// + SPI 多源调度（单源故障不影响其他源）。fixture 测试路径 = 生产路径（mofang 用 sql.js 建真 SQLite）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { MemoryStore } from '../src/core/store.ts';
import { VectorIndex, pseudoEmbedding } from '../src/core/vector.ts';
import { runCollect } from '../src/core/scheduler.ts';
import { collectTraeMemory, traeLineToEntry, traeProjectName } from '../src/adapters/trae.ts';
import { collectQoderMemory } from '../src/adapters/qoder.ts';
import { collectMofangMemory, locateMofangDataDir, isGarbledText, conversationToEntry } from '../src/adapters/mofang.ts';
import { createWorkbuddyCollector, workbuddyMemoryPaths } from '../src/adapters/workbuddy.ts';
import { createTraeCollector } from '../src/adapters/trae.ts';
import type { MomemoCollector } from '../src/adapters/collector.ts';

const DIM = 64;

function tmpDir(prefix: string): string {
  return path.join(os.tmpdir(), `momemo-src-${prefix}-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

// ── Trae：projects/<slug>--p2-<hash>/<yyyyMMdd>/session_memory_*.jsonl ──

test('trae：行解析（intent 正文 + learned 追加 + 本地时间转 ISO + message_id 幂等键）', () => {
  const line = JSON.stringify({
    intent: '修复调度器重复采集问题',
    actions: ['读代码', '改代码'],
    outcome: '已修复',
    learned: ['幂等键设计要含 source_path', 'WAL 滞后是常态'],
    message_summary_time: '2026-11-22 10:30:00',
    message_id: 'm-abc',
  });
  const entry = traeLineToEntry(line, 'C:\\f\\s1.jsonl', 'proj-a');
  assert.ok(entry);
  assert.equal(entry.software, 'trae');
  assert.equal(entry.project, 'proj-a');
  assert.ok(entry.content.startsWith('修复调度器重复采集问题'), 'intent 即正文');
  assert.ok(entry.content.includes('幂等键设计要含 source_path'), 'learned 追加进正文');
  assert.equal(entry.id, `trae:C:\\f\\s1.jsonl#m-abc`, 'message_id 作幂等键');
  const parsed = new Date(entry.time);
  assert.equal(parsed.getHours(), 10, 'Trae 本地时间 10:30 → 本地时区 10 点');
  assert.equal(parsed.getMinutes(), 30);
});

test('trae：坏行/空行/无正文行跳过（宁可少读不读脏）', () => {
  assert.equal(traeLineToEntry('不是 json', 'f', 'p'), null);
  assert.equal(traeLineToEntry('{"intent":"","learned":[]}', 'f', 'p'), null);
  assert.equal(traeLineToEntry('', 'f', 'p'), null);
  // 无 message_id → 整行 sha1 兜底（同内容重采同 id）
  const line = '{"intent":"只有正文","message_summary_time":"bad-time"}';
  const a = traeLineToEntry(line, 'f', 'p');
  const b = traeLineToEntry(line, 'f', 'p');
  assert.ok(a && b && a.id === b.id, '无 message_id 用行内容 hash 幂等');
  assert.ok(!Number.isNaN(new Date(a!.time).getTime()), '非法时间回落当前时间（不抛错）');
});

test('trae：项目名解析（--p2- 前的 slug；不符模式前 8 位）', () => {
  assert.equal(traeProjectName('-g-1-java-back-0-study-ai-jzWorkBuddy--p2-9449791b8ae3d04ce57e'),
    'g-1-java-back-0-study-ai-jzWorkBuddy');
  assert.equal(traeProjectName('plainhash12345'), 'plainhas');
});

test('trae：fixture 目录采集（jsonl + project_memory.md + 坏行跳过）+ 二次采集幂等', async () => {
  const root = tmpDir('trae');
  const projDir = path.join(root, '-g-test-app--p2-aabbccdd', '20261122');
  await fs.mkdir(projDir, { recursive: true });
  const lines = [
    JSON.stringify({ intent: '意图一', learned: ['学到甲'], message_summary_time: '2026-11-22 09:00:00', message_id: 'm-1' }),
    '这行不是 json',
    JSON.stringify({ intent: '', learned: ['只学到东西'], message_summary_time: 'bad-time' }),
  ];
  await fs.writeFile(path.join(projDir, 'session_memory_s1.jsonl'), lines.join('\n'), 'utf8');
  await fs.writeFile(path.join(root, '-g-test-app--p2-aabbccdd', 'project_memory.md'), '项目级摘要内容', 'utf8');

  const entries = await collectTraeMemory(root);
  assert.equal(entries.length, 3, '好行×2 + project_memory.md（坏行跳过）');
  const all = entries.map(e => e.project);
  for (const p of all) assert.equal(p, 'g-test-app');
  const pm = entries.find(e => e.tags.includes('project'));
  assert.ok(pm, 'project_memory.md 有 project 标签');
  const session = entries.find(e => e.id.includes('#m-1'));
  assert.ok(session && session.content.includes('意图一'));

  const again = await collectTraeMemory(root);
  assert.deepEqual(again.map(e => e.id), entries.map(e => e.id), '二次采集 id 全同（幂等键稳定）');
});

// ── Qoder：feedback-*.md + memories/<hash>/projects/<项目>/<分类>/*.md ──

test('qoder：fixture 双根采集（feedback 全局 + 项目记忆按目录归项目）', async () => {
  const home = tmpDir('qoder');
  const feedbackRoot = path.join(home, '.qoder-cn', 'memory');
  const memoriesRoot = path.join(home, '.qoder', 'memories');
  await fs.mkdir(feedbackRoot, { recursive: true });
  await fs.mkdir(path.join(memoriesRoot, 'h1', 'projects', 'my-app', 'project_tech_stack'), { recursive: true });
  await fs.writeFile(path.join(feedbackRoot, 'feedback-answer-the-asked-question.md'),
    '---\nname: feedback-answer-the-asked-question\n---\n\n先一句话直答，再补充。', 'utf8');
  await fs.writeFile(path.join(memoriesRoot, 'h1', 'projects', 'my-app', 'project_tech_stack', 'Vue3技术栈.md'),
    '# Vue3\n组合式 API + Naive UI。', 'utf8');
  await fs.writeFile(path.join(feedbackRoot, 'readme.md'), '非 feedback 文件不采', 'utf8');

  const entries = await collectQoderMemory(feedbackRoot, memoriesRoot);
  assert.equal(entries.length, 2, 'feedback×1 + 项目记忆×1（readme.md 不匹配不采）');
  const fb = entries.find(e => e.tags.includes('feedback'));
  assert.ok(fb && fb.project === 'global', 'feedback 归 global');
  const mem = entries.find(e => e.tags.includes('project_tech_stack'));
  assert.ok(mem && mem.project === 'my-app', '项目记忆按 slug 目录归项目');
});

// ── Mofang：sessions.db 快照读（sql.js 建真 SQLite fixture）──

test('mofang：fixture 建真 SQLite（conversations 摘要 + good_thoughts + pinned 置信度）', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, project_path TEXT, model TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, tokens INTEGER, created_at TEXT);
    CREATE TABLE good_thoughts (id TEXT PRIMARY KEY, session_id TEXT, conversation_id TEXT, content TEXT, category TEXT, hidden INTEGER NOT NULL DEFAULT 0, created_at TEXT, pinned INTEGER NOT NULL DEFAULT 0);
  `);
  db.run('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)',
    ['conv-1', '测试会话', 'G:\\proj\\my-app', 'glm-4', '2026-09-09T11:37:15.327Z', '2026-11-16T09:52:10.955Z']);
  db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)', ['msg-1', 'conv-1', 'user', '你好', 2, '2026-09-09T11:57:00.210Z']);
  db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)', ['msg-2', 'conv-1', 'assistant', '在的', 3, '2026-09-09T11:57:05.000Z']);
  const insertGt = db.run.bind(db);
  insertGt('INSERT INTO good_thoughts (id, session_id, conversation_id, content, category, hidden, created_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['th-1', 's1', null, '先读代码再改代码', 'plan', 0, '2026-07-25T13:09:05.139Z', 1]);
  insertGt('INSERT INTO good_thoughts (id, session_id, conversation_id, content, category, hidden, created_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['th-2', 's1', null, '普通想法', '', 0, '2026-07-26T08:00:00.000Z', 0]);
  // 乱码行（2026-07 墨坊历史损坏数据形态：U+FFFD replacement char）与用户隐藏行——都不采
  insertGt('INSERT INTO good_thoughts (id, session_id, conversation_id, content, category, hidden, created_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['th-bad', 's1', null, '\uFFFD\uFFFD\uFFFD\u04BB\uFFFD规划思考', 'plan', 0, '2026-07-25T13:09:05.139Z', 1]);
  insertGt('INSERT INTO good_thoughts (id, session_id, conversation_id, content, category, hidden, created_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ['th-hidden', 's1', null, '用户隐藏的想法', 'plan', 1, '2026-07-27T08:00:00.000Z', 0]);
  const bytes = db.export();
  db.close();

  const base = tmpDir('mofang');
  await fs.mkdir(base, { recursive: true });
  const dbFile = path.join(base, 'sessions.db');
  await fs.writeFile(dbFile, bytes);

  const entries = await collectMofangMemory(dbFile);
  assert.equal(entries.length, 3, '会话摘要×1 + 有效精华×2（乱码行/隐藏行跳过）');

  const conv = entries.find(e => e.id === 'mofang:conv:conv-1');
  assert.ok(conv, '会话摘要条目');
  assert.equal(conv!.project, 'my-app', 'project 取项目路径末段');
  assert.ok(conv!.content.includes('测试会话') && conv!.content.includes('消息 2 条'), '摘要含会话名与消息数');
  assert.equal(conv!.time, '2026-11-16T09:52:10.955Z', '会话时间取 updated_at');
  assert.equal(conv!.confidence, 'low', '会话摘要是派生信息');

  const pinned = entries.find(e => e.id === 'mofang:gt:th-1');
  assert.ok(pinned && pinned.confidence === 'high' && pinned.tags.includes('plan'), 'pinned → high 置信度 + category 入 tags');
  const plain = entries.find(e => e.id === 'mofang:gt:th-2');
  assert.ok(plain && plain.confidence === 'medium', '非 pinned → medium');
  assert.ok(!entries.some(e => e.id === 'mofang:gt:th-bad'), '乱码行（U+FFFD）不采——宁可少读不读脏');
  assert.ok(!entries.some(e => e.id === 'mofang:gt:th-hidden'), 'hidden=1 用户隐藏行不采');
});

test('mofang：isGarbledText 判定 + 乱码会话名整条跳过', () => {
  assert.equal(isGarbledText('正常中文内容'), false);
  assert.equal(isGarbledText('broken\uFFFData'), true, '含 U+FFFD 即判损坏');
  const garbled = conversationToEntry({
    id: 'conv-bad', name: '\uFFFD\uFFFD损坏会话', projectPath: 'G:\\p', model: 'm',
    createdAt: null, updatedAt: null, messageCount: 0,
  }, 'db');
  assert.equal(garbled, null, '会话名损坏 → 整条跳过');
});

test('mofang：坏库/缺库静默返回空（没装墨坊是常态）', async () => {
  const base = tmpDir('mofang-bad');
  await fs.mkdir(base, { recursive: true });
  const bad = path.join(base, 'sessions.db');
  await fs.writeFile(bad, '这不是 sqlite 文件');
  assert.deepEqual(await collectMofangMemory(bad), [], '坏库静默空');
  assert.deepEqual(await collectMofangMemory(path.join(base, 'nope.db')), [], '缺库静默空');
});

test('mofang：数据目录定位规则（新目录真持数据才优先，旧目录回退）', () => {
  const home = tmpDir('mofang-locate');
  // 全新装：兜底 ~/.mofang
  assert.equal(locateMofangDataDir(home), path.join(home, '.mofang'));
});

// ── SPI 多源调度：单源故障不影响其他源 ──

test('调度器多源：逐源采集入同一个库，故障源跳过且不影响其他源，postCollect 收全量条目', async () => {
  const base = tmpDir('multi');
  const store = await MemoryStore.open(path.join(base, 'memory.db'));
  const vector = new VectorIndex(path.join(base, 'vec'), DIM, text => pseudoEmbedding(text, DIM));

  // trae fixture 源
  const traeRoot = tmpDir('multi-trae');
  const projDir = path.join(traeRoot, '-g-multi-app--p2-00112233', '20261122');
  await fs.mkdir(projDir, { recursive: true });
  await fs.writeFile(path.join(projDir, 'session_memory_s1.jsonl'),
    JSON.stringify({ intent: '多源意图', message_summary_time: '2026-11-22 08:00:00', message_id: 'mm-1' }), 'utf8');

  // workbuddy 源指向不存在的目录（probe 不过 → unavailable，不抛错）
  const wbGhost = workbuddyMemoryPaths(path.join(tmpDir('multi-wb-ghost'), '.workbuddy'));
  const broken: MomemoCollector = {
    id: 'broken-source',
    probe: async () => true,
    collect: async () => { throw new Error('故意故障'); },
  };
  const postSeen: number[] = [];

  const result = await runCollect({
    store,
    vector,
    collectors: () => [createTraeCollector(traeRoot), createWorkbuddyCollector(wbGhost), broken],
    log: () => {},
    postCollect: async entries => postSeen.push(entries.length),
  });

  assert.equal(result.perSource.length, 3, '三源都有明细');
  const traeRow = result.perSource.find(s => s.source === 'trae');
  const wbRow = result.perSource.find(s => s.source === 'workbuddy');
  const brokenRow = result.perSource.find(s => s.source === 'broken-source');
  assert.ok(traeRow && traeRow.collected === 1 && traeRow.added === 1 && !traeRow.error, 'trae 正常采集入库');
  assert.ok(wbRow && wbRow.error === 'unavailable', 'probe 不过记 unavailable');
  assert.ok(brokenRow && brokenRow.error === '故意故障', '故障源记错误明细');
  assert.equal(result.collected, 1, '总采集数只算成功源');

  const stats = store.stats();
  assert.equal(stats.bySoftware.trae, 1, '同一库分软件统计');
  assert.deepEqual(postSeen, [1], 'postCollect 收到本轮成功条目（多源全量）');
});

test('调度器多源：collectors 工厂每轮求值（开关变更下一轮生效）', async () => {
  const base = tmpDir('multi-toggle');
  const store = await MemoryStore.open(path.join(base, 'memory.db'));
  const vector = new VectorIndex(path.join(base, 'vec'), DIM, text => pseudoEmbedding(text, DIM));
  const traeRoot = tmpDir('multi-toggle-trae');
  const projDir = path.join(traeRoot, '-g-toggle-app--p2-aabbccdd', '20261122');
  await fs.mkdir(projDir, { recursive: true });
  await fs.writeFile(path.join(projDir, 'session_memory_s1.jsonl'),
    JSON.stringify({ intent: '开关意图', message_summary_time: '2026-11-22 07:00:00', message_id: 'tt-1' }), 'utf8');

  let traeEnabled = false;
  const deps = {
    store,
    vector,
    collectors: () => {
      const list: MomemoCollector[] = [];
      if (traeEnabled) list.push(createTraeCollector(traeRoot));
      return list;
    },
  };
  const off = await runCollect(deps);
  assert.equal(off.collected, 0, '开关关 → 不采集');
  assert.deepEqual(off.perSource, [], '未列入的源无明细');
  traeEnabled = true;
  const on = await runCollect(deps);
  assert.equal(on.collected, 1, '工厂动态求值：开 → 下一轮即采');
});
