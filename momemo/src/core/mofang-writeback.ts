import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { MemoryEntry } from '@mofamily/kernel';
import { locateMofangDataDir } from '../adapters/mofang.ts';

type SqlValue = string | number | bigint | Buffer | null;
interface SqliteStatement {
  get(...params: SqlValue[]): unknown;
  run(...params: SqlValue[]): { changes: number };
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  transaction<T>(work: () => T): () => T;
  backup(destination: string): Promise<void>;
  close(): void;
}

const require = createRequire(import.meta.url);

type DatabaseConstructor = new (file: string, options: { fileMustExist: boolean; timeout: number }) => SqliteDatabase;

function databaseConstructor(): DatabaseConstructor {
  try {
    return require('better-sqlite3') as DatabaseConstructor;
  } catch (error) {
    throw new Error(`墨坊写回组件未能加载。请在墨忆目录执行 npm install，并确认 better-sqlite3 原生模块安装成功；原始错误：${(error as Error).message}`);
  }
}

export interface MofangWritebackResult {
  ok: boolean;
  files: string[];
  entryCount: number;
  backedUp: string[];
  skipped: Array<{ id: string; reason: string }>;
  error?: string;
}

export async function writebackToMofang(opts: {
  entries: MemoryEntry[];
  mofangHome?: string;
  now?: Date;
}): Promise<MofangWritebackResult> {
  const result: MofangWritebackResult = {
    ok: true, files: [], entryCount: 0, backedUp: [], skipped: [],
  };
  const home = path.resolve(opts.mofangHome ?? locateMofangDataDir());
  const dbFile = path.join(home, 'sessions.db');
  const entries = opts.entries.filter(entry => {
    if (entry.software !== 'mofang') {
      result.skipped.push({ id: entry.id, reason: '墨坊通道只接收 software=mofang 的条目' });
      return false;
    }
    if (!entry.source_path || path.resolve(entry.source_path) !== dbFile) {
      result.skipped.push({ id: entry.id, reason: '墨坊条目的 source_path 必须指向当前 sessions.db' });
      return false;
    }
    return true;
  });
  if (!entries.length) return result;

  let db: SqliteDatabase | undefined;
  try {
    db = new (databaseConstructor())(dbFile, { fileMustExist: true, timeout: 5000 });
    await fs.chmod(dbFile, 0o600);
    const profile = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='user_profile'").get();
    if (!profile) throw new Error('墨坊数据库缺少 user_profile 表');

    const backup = `${dbFile}.momemo.bak`;
    if (!await fs.stat(backup).catch(() => null)) {
      await fs.writeFile(backup, '', { flag: 'wx', mode: 0o600 });
      try {
        await db.backup(backup);
      } catch (error) {
        await fs.rm(backup, { force: true }).catch(() => {});
        throw error;
      }
      result.backedUp.push(backup);
    }
    await fs.chmod(backup, 0o600);

    const now = (opts.now ?? new Date()).toISOString();
    const findExisting = db.prepare('SELECT id FROM user_profile WHERE kind = ? AND text = ? LIMIT 1');
    const upsert = db.prepare(
      `INSERT INTO user_profile (id, kind, text, session_id, created_at, last_seen_at)
       VALUES (?, ?, ?, '', ?, ?)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text, last_seen_at=excluded.last_seen_at`,
    );
    const write = db.transaction(() => {
      for (const entry of entries) {
        const id = `momemo:${entry.id}`;
        const kind = 'memory';
        const row = findExisting.get(kind, entry.content) as { id?: unknown } | undefined;
        const existingId = row?.id;
        if (existingId && existingId !== id) {
          result.skipped.push({ id: entry.id, reason: '相同内容已由墨坊或其他工具保存，保留外部记录' });
          continue;
        }
        upsert.run(id, kind, entry.content, now, now);
        result.entryCount++;
      }
    });
    write();
    result.files.push(dbFile);
  } catch (error) {
    result.ok = false;
    result.entryCount = 0;
    result.files = [];
    const message = (error as Error).message;
    result.error = /EPERM|EBUSY|EACCES|SQLITE_BUSY|database is locked/i.test(message)
      ? `墨坊可能正在运行或数据库被占用，请稍后重试：${message}`
      : `写回墨坊失败：${message}`;
  } finally {
    db?.close();
  }
  return result;
}
