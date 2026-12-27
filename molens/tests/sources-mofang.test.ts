// 墨坊源适配器测试（T4.1）：播种基线 / 差额事件 / 幂等 / 目录解析 / 坏库降级。
// fixture 用 sql.js 建真 SQLite 文件——测试路径与生产读取路径完全一致。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { Ledger } from '../src/core/ledger.ts';
import { ingestMofang, locateMofangDataDir, readMofangUsage, mofangStateFileOf } from '../src/core/sources/mofang.ts';

const BASE = Date.now();
const T1 = new Date(BASE).toISOString();
const T2 = new Date(BASE + 5 * 60_000).toISOString();
const T3 = new Date(BASE + 10 * 60_000).toISOString();
const T4 = new Date(BASE + 15 * 60_000).toISOString();

/** 建一个墨坊 sessions.db 形状的 fixture（usage_stats 表 + 任意行集合）。 */
async function buildMofangDb(rows: Array<[string, string, number, number, number, string]>): Promise<Buffer> {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.exec(`CREATE TABLE usage_stats (
    session_id TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL, PRIMARY KEY (session_id, model))`);
  for (const [sid, model, p, c, t, u] of rows) {
    db.run('INSERT INTO usage_stats VALUES (?, ?, ?, ?, ?, 0.01, ?)', [sid, model, p, c, t, u]);
  }
  const bytes = Buffer.from(db.export());
  db.close();
  return bytes;
}

async function fixture(): Promise<{ dir: string; ledger: Ledger; dbFile: string; writeDb: (rows: Array<[string, string, number, number, number, string]>) => Promise<void>; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-mofang-'));
  const mofangDir = path.join(dir, 'mofang-home');
  await fs.mkdir(mofangDir, { recursive: true });
  const dbFile = path.join(mofangDir, 'sessions.db');
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  return {
    dir,
    ledger,
    dbFile,
    writeDb: async rows => { await fs.writeFile(dbFile, await buildMofangDb(rows)); },
    cleanup: async () => {
      ledger.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('墨坊目录解析：环境变量覆盖优先，其次现名目录持数据，再次历史目录回退', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-home-'));
  // 2026-12-27：墨坊已改名为 MoForge，现名数据目录是 `~/.moforge`（与墨坊 core/config/data-dir.ts 同规则）。
  // 这里原来只认 `~/.mofang` / `~/.ai-coding-tool`，漏了现名目录 ⇒ 本机墨坊的用量找不到源。
  assert.equal(locateMofangDataDir({}, home), path.join(home, '.moforge'), '全新安装 → 现名目录');
  await fs.mkdir(path.join(home, '.ai-coding-tool'), { recursive: true });
  assert.equal(locateMofangDataDir({}, home), path.join(home, '.ai-coding-tool'), '历史目录存在（空壳现名目录）→ 回退历史');
  await fs.mkdir(path.join(home, '.mofang'), { recursive: true });
  await fs.writeFile(path.join(home, '.mofang', 'sessions.db'), 'x');
  assert.equal(locateMofangDataDir({}, home), path.join(home, '.mofang'), '上一代目录真持数据 → 优先于更早代');
  await fs.mkdir(path.join(home, '.moforge'), { recursive: true });
  await fs.writeFile(path.join(home, '.moforge', 'sessions.db'), 'x');
  assert.equal(locateMofangDataDir({}, home), path.join(home, '.moforge'), '现名目录真持数据 → 最优先');
  assert.equal(locateMofangDataDir({ MOFANG_DATA_DIR: 'G:\\fake' }, home), 'G:\\fake');
  assert.equal(locateMofangDataDir({ MOFORGE_DATA_DIR: 'G:\\new' }, home), 'G:\\new', '墨坊自己的环境变量名也认');
  await fs.rm(home, { recursive: true, force: true });
});

test('墨坊增量：首启播种不回填历史 → 增量差额成事件 → 幂等复采', async () => {
  const ctx = await fixture();
  // 1) 首启：一行累计值 → 只播种，不造事件（历史无从还原成单次调用）
  await ctx.writeDb([['s1', 'mimo', 100, 200, 300, T1]]);
  const first = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(first.ok, true);
  assert.equal(first.rows, 1);
  assert.equal(first.emitted, 0, '播种基线不回填');
  assert.equal(ctx.ledger.stats().events, 0);

  // 2) 同会话同模型再调用（累计值增加 + updated_at 刷新）→ 差额成一条事件
  await ctx.writeDb([['s1', 'mimo', 260, 380, 640, T2]]);
  const second = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(second.emitted, 1);
  assert.equal(second.inserted, 1);
  const events = ctx.ledger.events({ days: 7 });
  assert.equal(events.length, 1);
  assert.equal(events[0].software, 'mofang');
  assert.equal(events[0].upstream, 'mofang');
  assert.equal(events[0].model, 'mimo');
  assert.equal(events[0].tokens_in, 160);
  assert.equal(events[0].tokens_out, 180);
  assert.equal(events[0].latency_ms, null, '墨坊无延迟，缺失记 null');
  assert.equal(events[0].ok, 1);

  // 3) 幂等：数据未变再采 → 无新事件
  const third = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(third.emitted, 0);
  assert.equal(ctx.ledger.stats().events, 1);

  // 4) 新行播种 + 其后增量（空 model 归 unknown）
  await ctx.writeDb([
    ['s1', 'mimo', 260, 380, 640, T2],
    ['s2', '', 50, 60, 110, T3],
  ]);
  const fourth = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(fourth.emitted, 0, '新会话行只播种');
  await ctx.writeDb([
    ['s1', 'mimo', 260, 380, 640, T2],
    ['s2', '', 90, 90, 180, T4],
  ]);
  const fifth = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(fifth.emitted, 1);
  const newest = ctx.ledger.events({ days: 7 })[0];
  assert.equal(newest.model, 'unknown', '空 model 归 unknown');
  assert.equal(newest.tokens_in, 40);
  assert.equal(newest.tokens_out, 30);
  assert.equal(ctx.ledger.stats().events, 2);
  await ctx.cleanup();
});

test('墨坊增量：state 丢失重新播种（宁少记不重复记）；坏库/缺库如实降级', async () => {
  const ctx = await fixture();
  await ctx.writeDb([['s1', 'mimo', 100, 200, 300, T1]]);
  await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  await ctx.writeDb([['s1', 'mimo', 200, 300, 500, T2]]);
  await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(ctx.ledger.stats().events, 1);

  // state 被删 → 重新播种，当前累计值成新基线，不产生事件
  await fs.rm(mofangStateFileOf(ctx.dir), { force: true });
  const reseeded = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: ctx.dbFile });
  assert.equal(reseeded.emitted, 0);
  assert.equal(ctx.ledger.stats().events, 1, '不重复记账');

  // 缺库：ok 且 0 行
  const missing = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: path.join(ctx.dir, 'nope.db') });
  assert.equal(missing.ok, true);
  assert.equal(missing.rows, 0);

  // 坏库：ok:false 带原因
  const badFile = path.join(ctx.dir, 'bad.db');
  await fs.writeFile(badFile, '这不是 SQLite');
  const bad = await ingestMofang({ dataDir: ctx.dir, ledger: ctx.ledger, dbFile: badFile });
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? '', /墨坊库不可读/);
  await ctx.cleanup();
});

test('readMofangUsage：表不存在返回空（墨坊旧版库）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-mofang2-'));
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.exec('CREATE TABLE other (x INTEGER)');
  await fs.writeFile(path.join(dir, 'sessions.db'), Buffer.from(db.export()));
  db.close();
  const rows = await readMofangUsage(path.join(dir, 'sessions.db'));
  assert.deepEqual(rows, []);
  await fs.rm(dir, { recursive: true, force: true });
});
