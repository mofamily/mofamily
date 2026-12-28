// inbound 采集器：读各数据源钩子写入的 JSONL（inbound\<source>\<日期>.jsonl），
// 按字节游标推进，归一化后入账。三条纪律：
//  1) inbound 是缓冲区不是真源——ledger.db 才是查询真源，文件不做移动（墨桥可能仍持有写句柄）；
//  2) 只处理以 \n 结尾的完整行（尾行可能正被数据源追加），剩余字节留在游标里下次再读；
//  3) 幂等键整行内容 hash + INSERT OR IGNORE——重放不重复计数，坏行跳过并推进。
// 多源（T4.3 预留落地）：inbound 下每个子目录即一个数据源（bridge / mofang / 未来任意），
// 新数据源接入 = 新目录出现，采集器零改动零迁移。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, normalizeCallEvent } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from './ledger.ts';

/** inbound 缓冲根：<dataDir>\inbound\。子目录 = 数据源名。 */
export function inboundRootOf(dataDir: string): string {
  return path.join(dataDir, 'inbound');
}

/** 墨桥钩子的落盘目录：<dataDir>\inbound\bridge\<yyyy-MM-dd>.jsonl。 */
export function inboundDirOf(dataDir: string): string {
  return path.join(inboundRootOf(dataDir), 'bridge');
}

/** 游标键：`<source>/<file>`。 */
export function cursorKeyOf(source: string, file: string): string {
  return `${source}/${file}`;
}

export interface Cursor {
  version: number;
  /** `<source>/<file>` → 已消费的字节 offset。 */
  files: Record<string, number>;
}

export interface IngestResult {
  files: number;
  completeLines: number;
  inserted: number;
  duplicates: number;
  badLines: number;
}

const CURSOR_FILE = 'cursor.json';
const inboundLocks = new Map<string, Promise<unknown>>();

/** 入站采集串行锁：同一 dataDir 的采集任务按到达顺序依次执行（前一个失败不影响后一个）。 */
export async function withInboundLock<T>(dataDir: string, action: () => Promise<T>): Promise<T> {
  const key = path.resolve(dataDir).toLowerCase();
  const previous = inboundLocks.get(key) ?? Promise.resolve();
  const next = previous.then(action, action);
  const queued = next.catch(() => {});
  inboundLocks.set(key, queued);
  try {
    return await next;
  } finally {
    if (inboundLocks.get(key) === queued) inboundLocks.delete(key);
  }
}

/** 读游标（含 v1→v2 迁移：v1 的键没有 source 前缀——那个年代只有 bridge 一个源）。 */
export async function readCursorFile(dataDir: string): Promise<Cursor> {
  const file = path.join(dataDir, CURSOR_FILE);
  const raw = await fs.readFile(file, 'utf8').catch(() => '');
  if (!raw.trim()) return { version: 2, files: {} };
  try {
    const parsed = JSON.parse(raw) as Cursor;
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      const files: Record<string, number> = {};
      for (const [name, offset] of Object.entries(parsed.files)) {
        if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0) continue;
        // v1 迁移：裸文件名补 bridge/ 前缀；已有前缀的原样保留
        files[name.includes('/') ? name : cursorKeyOf('bridge', name)] = offset;
      }
      return { version: 2, files };
    }
  } catch { /* 游标损坏：从头读，靠幂等键兜底不重复计数 */ }
  return { version: 2, files: {} };
}

/** 一行 JSONL → CallEvent；坏行（非 JSON / 非对象 / 缺关键字段）返回 null。 */
export function parseLine(line: string): CallEvent | null {
  try {
    const raw = JSON.parse(line) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    // 关键字段缺失的坏行不猜数：model/upstream/time 是账本成立的前提（time 也是幂等键的一部分）
    if (typeof record.model !== 'string' || !record.model) return null;
    if (typeof record.upstream !== 'string' || !record.upstream) return null;
    if (typeof record.time !== 'string' || Number.isNaN(new Date(record.time).getTime())) return null;
    return normalizeCallEvent({ ...record, rawPayload: line });
  } catch {
    return null;
  }
}

/** 列出全部数据源目录（inbound 下的一级子目录，字母序）。 */
async function listSourceDirs(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
}

/**
 * 采集一轮：逐数据源逐文件按游标读增量 → 完整行入账 → 推进游标。
 * 失败不抛给调用方（自动采集是旁观者），由 main 捕获后记日志。
 */
export async function ingestInbound(opts: { dataDir: string; ledger: Ledger }): Promise<IngestResult> {
  return withInboundLock(opts.dataDir, () => ingestInboundLocked(opts));
}

async function ingestInboundLocked(opts: { dataDir: string; ledger: Ledger }): Promise<IngestResult> {
  const root = inboundRootOf(opts.dataDir);
  await fs.mkdir(root, { recursive: true });
  const cursor = await readCursorFile(opts.dataDir);
  const sources = await listSourceDirs(root);

  const result: IngestResult = { files: 0, completeLines: 0, inserted: 0, duplicates: 0, badLines: 0 };
  const present = new Set<string>();

  for (const source of sources) {
    const dir = path.join(root, source);
    const files = (await fs.readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl')).sort();
    for (const name of files) {
      const key = cursorKeyOf(source, name);
      present.add(key);
      result.files++;
      const file = path.join(dir, name);
      const size = (await fs.stat(file).catch(() => null))?.size ?? 0;
      let offset = cursor.files[key] ?? 0;
      if (offset > size) offset = 0; // 文件被截断/重建：从头读，幂等键保证不重复
      if (offset === size) continue;

      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue; // 还没有完整行——等数据源把这一行写完

      const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
      const events: CallEvent[] = [];
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        result.completeLines++;
        const event = parseLine(trimmed);
        if (!event) {
          result.badLines++;
          continue;
        }
        events.push(event);
      }

      const written = await opts.ledger.insertEvents(events);
      result.inserted += written.inserted;
      result.duplicates += written.duplicates;
      cursor.files[key] = offset + lastNewline + 1;
    }
  }

  // 已删除的文件移除游标（同名文件重建时从头读是安全的：幂等键兜底）
  for (const key of Object.keys(cursor.files)) if (!present.has(key)) delete cursor.files[key];

  await atomicWrite(path.join(opts.dataDir, CURSOR_FILE), JSON.stringify(cursor, null, 2));
  return result;
}
