// 华为 DevEco Code CLI 用量适配器测试（2026-12-30 新增）
// 数据源：~/.local/share/deveco/deveco.db（SQLite WAL；message 表 assistant 行 data.tokens）
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { devecoAdapter, devecoEventFromMessage, locateDevecoDbFile } from '../src/core/sources/adapters/deveco.ts';
import { cachePolicyOf, inputWithCacheOf, billableInputOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';

const SESSION = 'ses_d39ac9c54ffeoPitrs7uNvaDWg';

function assistantData(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    role: 'assistant', modelID: 'DeepSeek-V4.1-Flash-1214', providerID: 'deveco', variant: 'max',
    tokens: {
      total: 16231, input: 1, output: 116, reasoning: 44,
      cache: { write: 0, read: 16070 },
      ...(overrides.tokens as Record<string, unknown> | undefined),
    },
    time: { created: 1798623683557, completed: 1798623702879 },
    cost: 0, finish: 'tool-calls', ...overrides,
  });
}

test('DevEco：assistant message 的 tokens 精确映射（input 不含缓存读/写，tokensOut=output+reasoning）', () => {
  const row = { id: 'msg_1', sessionId: SESSION, timeCreated: 1798623683557, data: assistantData() };
  const e = devecoEventFromMessage(row);
  assert.ok(e);
  assert.equal(e.software, 'deveco');
  assert.equal(e.source, 'deveco');
  assert.equal(e.upstream, 'deveco');
  assert.equal(e.model, 'DeepSeek-V4.1-Flash-1214');
  assert.equal(e.tokensIn, 1, 'input 原样（不含 cache.read/write）');
  assert.equal(e.tokensOut, 160, 'tokensOut = output 116 + reasoning 44（与 tokens.total 口径一致）');
  assert.equal(e.tokensReasoning, 44);
  assert.equal(e.tokensCacheRead, 16070);
  assert.equal(e.tokensCacheWrite, 0);
  assert.equal(e.sessionId, SESSION);
  assert.equal(e.time, new Date(1798623702879).toISOString(), '时间取 time.completed');
  assert.equal(e.latencyMs, 19322);
  assert.equal(e.dedupeKey, 'deveco:msg_1');
  assert.equal(e.stableKey, 'deveco:msg_1');
  assert.equal(e.costAmount, null, 'cost=0 不当作已上报 0 元');

  // 非 assistant / 无 tokens / 全 0 消息不造事件
  assert.equal(devecoEventFromMessage({ id: 'u', sessionId: SESSION, data: JSON.stringify({ role: 'user', tokens: { input: 1, output: 2 } }) }), null);
  assert.equal(devecoEventFromMessage({ id: 'n', sessionId: SESSION, data: JSON.stringify({ role: 'assistant' }) }), null);
  assert.equal(devecoEventFromMessage({
    id: 'z', sessionId: SESSION,
    data: JSON.stringify({ role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
  }), null);

  // 同时带缓存写的行
  const e2 = devecoEventFromMessage({
    id: 'msg_2', sessionId: SESSION, timeCreated: 1798623702889,
    data: JSON.stringify({
      role: 'assistant', modelID: 'DeepSeek-V4.1-Flash-1214',
      tokens: { total: 20, input: 2, output: 10, reasoning: 5, cache: { write: 3, read: 0 } },
      time: { created: 1798623702889, completed: 1798623719379 },
      cost: 0.012, finish: 'stop',
    }),
  });
  assert.ok(e2);
  assert.equal(e2.tokensIn, 2);
  assert.equal(e2.tokensOut, 15);
  assert.equal(e2.tokensCacheWrite, 3);
  assert.equal(e2.costAmount, 0.012);
  assert.equal(e2.costBasis, 'reported');
});

test('DevEco：SQLite 整轮读取（跳过 user/零 token，仅入账 assistant 有效调用），MOLENS_DEVECO_DIR 可覆盖', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-deveco-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbFile = path.join(dir, 'deveco.db');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)');
  db.run('INSERT INTO message VALUES (?,?,?,?,?)', ['msg_u', SESSION, 1798623683518, 1798623683518, JSON.stringify({ role: 'user', time: { created: 1798623683518 } })]);
  db.run('INSERT INTO message VALUES (?,?,?,?,?)', ['msg_1', SESSION, 1798623683557, 1798623702879, assistantData()]);
  db.run('INSERT INTO message VALUES (?,?,?,?,?)', ['msg_z', SESSION, 1798623683600, 1798623683600, JSON.stringify({ role: 'assistant', tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })]);
  db.run('INSERT INTO message VALUES (?,?,?,?,?)', ['msg_2', SESSION, 1798623702889, 1798623719379, JSON.stringify({
    role: 'assistant', modelID: 'DeepSeek-V4.1-Flash-1214',
    tokens: { total: 18854, input: 1, output: 196, reasoning: 68, cache: { write: 0, read: 18589 } },
    time: { created: 1798623702889, completed: 1798623719379 }, cost: 0, finish: 'tool-calls',
  })]);
  await fs.writeFile(dbFile, Buffer.from(db.export()));
  db.close();

  const env = { ...process.env, MOLENS_DEVECO_DIR: dir } as NodeJS.ProcessEnv;
  assert.equal(locateDevecoDbFile(env), dbFile);
  assert.equal(await devecoAdapter.locate(env), dbFile);
  const res = await devecoAdapter.read({ env, file: await devecoAdapter.locate(env) });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 2, '两条有效 assistant 用量（user 与全 0 跳过）');
  assert.deepEqual(res.events.map(e => e.dedupeKey), ['deveco:msg_1', 'deveco:msg_2']);
  assert.equal(res.events[0].tokensIn, 1);
  assert.equal(res.events[0].tokensOut, 160);
  assert.equal(res.events[0].tokensCacheRead, 16070);
  assert.equal(res.events[1].tokensOut, 264, '196 + reasoning 68');
  assert.equal(res.events[1].tokensCacheRead, 18589);
  // 合计 = session 表实测 tokens_input/output/reasoning/cache_read（6 次调用口径同构）
  const totalIn = res.events.reduce((s, e) => s + (e.tokensIn ?? 0), 0);
  const totalOut = res.events.reduce((s, e) => s + (e.tokensOut ?? 0), 0);
  assert.equal(totalIn, 2);
  assert.equal(totalOut, 424);
});

test('DevEco 口径：注册为 CLI + exact，缓存按 EXCLUSIVE（input 不含缓存读/写）', () => {
  const src = listSources(emptySourceDoc()).find(s => s.id === 'deveco');
  assert.ok(src, 'deveco 已注册');
  assert.equal(src.label, '华为 DevEco Code');
  assert.equal(src.agentType, 'cli');
  assert.equal(src.usageKind, 'exact');
  assert.equal(src.adapterImplemented, true);
  assert.equal(src.startupCommand, 'deveco');
  assert.equal(cachePolicyOf('deveco').inputIncludesCacheRead, false);
  assert.equal(cachePolicyOf('deveco').inputIncludesCacheWrite, false);
  assert.equal(inputWithCacheOf('deveco', 1, 16070, 0), 16071);
  assert.equal(billableInputOf('deveco', 1, 16070, 0), 1);
});
