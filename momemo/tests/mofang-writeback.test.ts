import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { writebackToMofang } from '../src/core/mofang-writeback.ts';

const require = createRequire(import.meta.url);

type NativeDatabaseConstructor = new (file: string) => {
  pragma(source: string): unknown;
  exec(sql: string): void;
  close(): void;
};

function nativeDatabase(): NativeDatabaseConstructor {
  try {
    return require('better-sqlite3') as NativeDatabaseConstructor;
  } catch (error) {
    throw new Error(`测试需要 better-sqlite3。请先在 momemo 执行 npm install；原始错误：${(error as Error).message}`);
  }
}

function entry(id: string, content: string, dbFile: string): MemoryEntry {
  return normalizeMemoryEntry({
    id, software: 'mofang', project: 'demo', content,
    time: '2026-11-29T10:00:00.000Z', collected_at: '2026-11-29T10:01:00.000Z',
    confidence: 'high', tags: [], source_path: dbFile, owner: 'momemo',
  });
}

async function fixture(): Promise<{ home: string; dbFile: string; bytes: Buffer }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-mofang-'));
  const dbFile = path.join(home, 'sessions.db');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`CREATE TABLE user_profile (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'preference', text TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    UNIQUE(kind, text))`);
  db.run("INSERT INTO user_profile VALUES ('external', 'memory', '外部偏好', '', '2026-01-01', '2026-01-01')");
  const bytes = Buffer.from(db.export());
  db.close();
  await fs.writeFile(dbFile, bytes);
  return { home, dbFile, bytes };
}

async function profile(dbFile: string): Promise<Array<Record<string, string>>> {
  const SQL = await initSqlJs();
  const db = new SQL.Database(await fs.readFile(dbFile));
  const result = db.exec('SELECT * FROM user_profile ORDER BY id');
  db.close();
  const columns = result[0].columns;
  return result[0].values.map(row => Object.fromEntries(columns.map((key, i) => [key, String(row[i])])));
}

test('墨坊写回：事务追加、保留外部记录、首次备份且可重复执行', async () => {
  const { home, dbFile } = await fixture();
  try {
    const first = await writebackToMofang({ entries: [entry('1', '墨忆偏好', dbFile)], mofangHome: home, now: new Date('2026-11-29T12:00:00Z') });
    assert.equal(first.ok, true);
    assert.equal(first.entryCount, 1);
    assert.deepEqual((await profile(`${dbFile}.momemo.bak`)).map(row => row.id), ['external']);
    const rows = await profile(dbFile);
    assert.equal(rows.length, 2);
    assert.equal(rows.find(r => r.id === 'external')?.text, '外部偏好');
    assert.equal(rows.find(r => r.id === 'momemo:1')?.last_seen_at, '2026-11-29T12:00:00.000Z');
    const second = await writebackToMofang({ entries: [entry('1', '墨忆偏好', dbFile)], mofangHome: home });
    assert.equal(second.ok, true);
    assert.equal(second.entryCount, 1);
    assert.equal(second.backedUp.length, 0);
    assert.equal((await profile(dbFile)).length, 2);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('墨坊写回：外部同文记录不覆盖，越界来源被拒绝', async () => {
  const { home, dbFile, bytes } = await fixture();
  try {
    const result = await writebackToMofang({ entries: [
      entry('1', '外部偏好', dbFile),
      entry('2', '越界内容', path.join(home, 'other.db')),
    ], mofangHome: home });
    assert.equal(result.ok, true);
    assert.equal(result.entryCount, 0);
    assert.equal(result.skipped.length, 2);
    assert.deepEqual(await fs.readFile(dbFile), bytes);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('墨坊写回：WAL 活跃时在线备份并保留并发写入', async () => {
  const { home, dbFile } = await fixture();
  const writer = new (nativeDatabase())(dbFile);
  try {
    writer.pragma('journal_mode=WAL');
    writer.exec("INSERT INTO user_profile VALUES ('wal-owner', 'memory', 'WAL 外部记录', '', '2026-11-29', '2026-11-29')");
    const result = await writebackToMofang({ entries: [entry('1', '内容', dbFile)], mofangHome: home });
    assert.equal(result.ok, true, result.error);
    writer.exec("INSERT INTO user_profile VALUES ('after-backup', 'memory', '写回期间新增', '', '2026-11-29', '2026-11-29')");
    writer.close();
    const rows = await profile(dbFile);
    assert.ok(rows.some(row => row.id === 'wal-owner'));
    assert.ok(rows.some(row => row.id === 'after-backup'));
    assert.ok(rows.some(row => row.id === 'momemo:1'));
  } finally {
    try { writer.close(); } catch { /* 已关闭 */ }
    await fs.rm(home, { recursive: true, force: true });
  }
});
