// TeleAgent 适配器测试（2026-12-28 新增）
// 全部在临时目录造样本，不读本机真实数据、不写生产目录。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { teleagentAdapter, teleagentEventFromRow, locateTeleAgentUserDir } from '../src/core/sources/adapters/teleagent.ts';
import { readSqliteWithWal } from '../src/core/sources/adapters/wal-merge.ts';
import { cachePolicyOf, billableInputOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';

function msgData(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    role: 'assistant',
    parentID: 'msg_parent',
    modelID: 'xing4.1-preview',
    providerID: 'NewApi',
    agent: 'opencowork-default',
    time: { created: 1796701308347, completed: 1796701312778 },
    cost: 0,
    tokens: { total: 26894, input: 26744, output: 150, reasoning: 23, cache: { read: 4480, write: 0 } },
    finish: 'tool_calls',
    ...overrides,
  });
}

/** 用 sql.js 造一个只含 message 表的 TeleAgent 库。 */
async function writeTeleDb(dir: string, rows: Array<{ id: string; session: string; time: number; data: string }>): Promise<string> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
  for (const r of rows) db.run('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)', [r.id, r.session, r.time, r.data]);
  const userDir = path.join(dir, '.local', 'share', 'TeleAgent', 'users', 'owner-1');
  await fs.mkdir(userDir, { recursive: true });
  const file = path.join(userDir, 'teleagent.db');
  await fs.writeFile(file, Buffer.from(db.export()));
  db.close();
  return file;
}

test('TeleAgent：assistant 行 tokens 精确映射（含缓存/推理/耗时/模型/会话）', () => {
  const event = teleagentEventFromRow({ id: 'msg_1', session_id: 'ses_1', time_created: 1796701308347, data: msgData() });
  assert.ok(event);
  assert.equal(event.software, 'teleagent');
  assert.equal(event.source, 'teleagent');
  assert.equal(event.upstream, 'teleagent', 'upstream 固定为来源 id（与其它适配器同口径）');
  assert.ok(String(event.rawPayload).includes('NewApi'), '原始 providerID 保留在 rawPayload');
  assert.equal(event.model, 'xing4.1-preview');
  assert.equal(event.tokensIn, 26744, 'input 已含 cache.read');
  assert.equal(event.tokensOut, 150);
  assert.equal(event.tokensCacheRead, 4480);
  assert.equal(event.tokensCacheWrite, 0);
  assert.equal(event.tokensReasoning, 23);
  assert.equal(event.latencyMs, 4431, 'completed - created');
  assert.equal(event.ok, true);
  assert.equal(event.time, '2026-12-08T03:41:48.347Z');
  assert.equal(event.sessionId, 'ses_1');
  assert.equal(event.stableKey, 'teleagent:msg_1');
  assert.equal(event.dedupeKey, 'teleagent:msg_1');

  // 缓存口径：input 含 cache.read ⇒ 可计费输入 = tokensIn - cacheRead
  assert.equal(cachePolicyOf('teleagent').inputIncludesCacheRead, true);
  assert.equal(billableInputOf('teleagent', 26744, 4480, 0), 22264);
});

test('TeleAgent：零 token / 非 assistant / 无 tokens / 坏 JSON 行不造事件', () => {
  assert.equal(teleagentEventFromRow({ id: 'm1', session_id: 's', time_created: 1, data: JSON.stringify({ role: 'user', tokens: { input: 1, output: 1 } }) }), null, 'user 行不算');
  assert.equal(teleagentEventFromRow({ id: 'm2', session_id: 's', time_created: 1, data: msgData({ tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }) }), null, '零 token 不造事件');
  assert.equal(teleagentEventFromRow({ id: 'm3', session_id: 's', time_created: 1, data: JSON.stringify({ role: 'assistant' }) }), null, '无 tokens 不算');
  assert.equal(teleagentEventFromRow({ id: 'm4', session_id: 's', time_created: 1, data: 'not-json' }), null, '坏 JSON 不算');
});

test('TeleAgent：error finish 记为失败调用，保留 tokens', () => {
  const event = teleagentEventFromRow({
    id: 'msg_e', session_id: 'ses_e', time_created: 1796810111051,
    data: msgData({ modelID: 'glm-5.3', finish: 'error', error: { name: 'APIError', data: { message: 'tpm limit' } }, time: { created: 1796810111051, completed: 1796810126760 } }),
  });
  assert.ok(event);
  assert.equal(event.ok, false);
  assert.equal(event.category, 'other');
  assert.equal(event.model, 'glm-5.3');
  assert.equal(event.latencyMs, 15709);
});

test('TeleAgent：整轮采集 —— 只入账用量行，零 token 跳过，重复读幂等', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-teleagent-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ts = 1796701308347;
  await writeTeleDb(dir, [
    { id: 'm1', session: 's1', time: ts, data: msgData({ time: { created: ts, completed: ts + 1000 } }) },
    { id: 'm2', session: 's1', time: ts + 1, data: msgData({ tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }) },
    { id: 'm3', session: 's1', time: ts + 2, data: msgData({ time: { created: ts + 2, completed: ts + 502 }, tokens: { total: 10, input: 8, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } }) },
  ]);
  const env = { ...process.env, MOLENS_HOME: dir };
  const located = await locateTeleAgentUserDir(env);
  assert.ok(located && located.includes(path.join('.local', 'share', 'TeleAgent', 'users')), '定位到 users/<owner>');

  const first = await teleagentAdapter.read({ stateFile: path.join(dir, 'teleagent-state.json'), env });
  assert.equal(first.ok, true);
  assert.equal(first.emitted, 2, '零 token 行跳过');
  assert.equal(first.events.reduce((s, e) => s + (e.tokensIn ?? 0), 0), 26744 + 8);

  const again = await teleagentAdapter.read({ stateFile: path.join(dir, 'teleagent-state.json'), env });
  assert.equal(again.events.length, 2, '无游标全量重读，靠 dedupeKey 幂等');
  assert.equal(again.state, null);
});

test('TeleAgent：注册表口径为 exact / single / 含延迟与缓存能力', () => {
  const src = listSources(emptySourceDoc()).find(s => s.id === 'teleagent');
  assert.ok(src);
  assert.equal(src.usageKind, 'exact');
  assert.equal(src.agentType, 'desktop');
  assert.equal(src.granularity, 'single');
  assert.ok(src.capabilities.includes('latency'));
  assert.ok(src.capabilities.includes('cacheTokens'));
  assert.ok(src.capabilities.includes('reasoningTokens'));
  assert.ok(src.paths.some(p => p.includes('teleagent.db')));
});

test('WAL 合并：主文件 + -wal 帧 → 读到最新提交的行', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-teleagent-wal-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbFile = path.join(dir, 'teleagent.db');
  // 需要真实 WAL 写入：用 node:sqlite（Node 22+ 才有；Electron 33 无此模块，仅测试夹具使用）
  let DatabaseSync: (new (file: string) => any) | null = null;
  try {
    const mod = await import('node:sqlite' as string);
    DatabaseSync = mod.DatabaseSync;
  } catch { /* 无 node:sqlite：跳过本用例 */ }
  if (!DatabaseSync) { t.skip('当前 Node 无 node:sqlite，跳过 WAL 夹具'); return; }

  const live = new DatabaseSync(dbFile);
  live.exec('PRAGMA journal_mode=WAL');
  live.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
  const insert = live.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 20; i++) insert.run('m' + i, 's1', 1796701308347 + i, msgData({ time: { created: 1796701308347 + i, completed: 1796701308347 + i + 100 } }));

  const merged = await readSqliteWithWal(dbFile);
  assert.ok(merged, '合并读取返回字节');
  const SQL = await initSqlJs();
  const db = new SQL.Database(merged);
  const count = db.exec('SELECT COUNT(*) FROM message')[0].values[0][0];
  assert.equal(count, 20, 'WAL 里未 checkpoint 的 20 行全部可见');
  db.close();
  live.close();
});
