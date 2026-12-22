// ledger.db 存取层：SQLite（sql.js WASM，家族统一）+ 全量原子持久化。
// 明细表是唯一真源；聚合/分位数在内存里算（个人规模，不做 daily_agg 双写——
// 少一张表就少一处不一致，重启后从 events 直接重算天然幂等）。

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import initSqlJs from 'sql.js';
import type { Database } from 'sql.js';
import { acquireProcessLock, atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';

const DDL = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  software TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT NOT NULL,
  tokens_in INTEGER,
  tokens_out INTEGER,
  latency_ms INTEGER,
  ok INTEGER NOT NULL,
  category TEXT,
  time TEXT NOT NULL,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_time ON events(time);
CREATE INDEX IF NOT EXISTS idx_events_upstream ON events(upstream);
CREATE INDEX IF NOT EXISTS idx_events_ok ON events(ok);
`;

/** 账本明细行（DB 原样，ok 用 0/1）。 */
export interface EventRow {
  id: string;
  software: string;
  model: string;
  upstream: string;
  tokens_in: number | null;
  tokens_out: number | null;
  latency_ms: number | null;
  ok: number;
  category: string | null;
  time: string;
  source: string;
}

export interface EventFilter {
  /** 回看天数；<=0 表示全部。 */
  days?: number;
  upstream?: string;
  software?: string;
  status?: 'all' | 'ok' | 'failed';
  limit?: number;
}

/** 某一维度的聚合结果（key = 渠道名/模型名/接出方名/日期）。 */
export interface DimAggregate {
  key: string;
  calls: number;
  okCalls: number;
  successRate: number;
  tokensIn: number;
  tokensOut: number;
  /** token 字段缺失的调用数（缺失记 null 不猜数——单列计数）。 */
  missingTokens: number;
  p50: number | null;
  p95: number | null;
}

export interface Summary {
  windowDays: number;
  calls: number;
  okCalls: number;
  successRate: number;
  tokensIn: number;
  tokensOut: number;
  missingTokens: number;
  p50: number | null;
  p95: number | null;
  byDay: DimAggregate[];
  byUpstream: DimAggregate[];
  byModel: DimAggregate[];
  bySoftware: DimAggregate[];
}

export interface LedgerStats {
  events: number;
  firstTime: string | null;
  lastTime: string | null;
  upstreams: string[];
  softwares: string[];
}

/** 健康快照（/ledger/health 载荷）：status = healthy（窗口内成功率 ≥90%）| degraded（<90%）| no_data（窗口零调用）。 */
export interface LedgerHealth {
  windowHours: number;
  calls: number;
  okCalls: number;
  successRate: number;
  p95LatencyMs: number | null;
  missingTokens: number;
  status: 'healthy' | 'degraded' | 'no_data';
  events: number;
  lastTime: string | null;
}

/** 幂等键：整行内容 hash——墨镜游标回退重放（字节相同）不会重复计数；
 * 同一毫秒内并发完成的两次调用靠 ok/category/延迟/token 区分（time 单独不够——
 * E2E 实测：并发同毫秒的成功+失败两条会被 time-only 键误判成重放丢一条）。
 * 日聚合/累计差额来源（DSH）的 time 固定、增量可能重复：必须带 dedupeKey（累计值跃迁），
 * 否则同日两次相同增量会被当成重放丢一条。无 dedupeKey 时 hash 与历史完全一致。 */
export function eventIdOf(event: CallEvent): string {
  const base = `${event.software}|${event.model}|${event.upstream}|${event.time}|${event.ok ? 1 : 0}|${event.category ?? ''}|${event.latencyMs ?? ''}|${event.tokensIn ?? ''}|${event.tokensOut ?? ''}`;
  return crypto
    .createHash('sha256')
    .update(event.dedupeKey ? `${base}|k:${event.dedupeKey}` : base)
    .digest('hex');
}

/** 最近邻分位（nearest-rank）：无样本返回 null。 */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

/** 本地日（总账按人所在时区的自然日，而不是 UTC）。 */
export function localDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 10);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function toEventRow(row: unknown[]): EventRow {
  const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return {
    id: String(row[0]),
    software: String(row[1]),
    model: String(row[2]),
    upstream: String(row[3]),
    tokens_in: numOrNull(row[4]),
    tokens_out: numOrNull(row[5]),
    latency_ms: numOrNull(row[6]),
    ok: Number(row[7]),
    category: row[8] === null || row[8] === undefined ? null : String(row[8]),
    time: String(row[9]),
    source: String(row[10]),
  };
}

export class Ledger {
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;

  private constructor(file: string | null) {
    this.file = file;
  }

  /** 打开（文件存在则加载恢复；损坏/旧结构降级空库，不阻塞产品可用性）。 */
  static async open(file?: string): Promise<Ledger> {
    const ledger = new Ledger(file ?? null);
    if (file) ledger.processLock = await acquireProcessLock(file);
    try {
      const SQL = await initSqlJs();
      ledger.db = new SQL.Database();
      if (file) {
        const bytes = await fs.readFile(file).catch(() => null);
        if (bytes) {
          let restored: Database | null = null;
          try {
            restored = new SQL.Database(bytes);
            restored.exec('SELECT COUNT(*) FROM events');
            ledger.db.close();
            ledger.db = restored;
            restored = null;
          } catch {
            restored?.close();
            restored = null;
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
            const backup = `${file}.corrupt-${stamp}.bak`;
            await fs.rename(file, backup).catch(() => {});
            console.warn(`[molens] ledger.db 损坏，已留档为 ${backup}，按空库起步`);
          }
        }
      }
      ledger.db.exec(DDL);
      return ledger;
    } catch (error) {
      ledger.db?.close();
      ledger.processLock?.release();
      throw error;
    }
  }

  /** 批量写入（INSERT OR IGNORE；重放安全）。F2 修复：包事务避免逐行隐式提交。 */
  async insertEvents(events: CallEvent[]): Promise<{ inserted: number; duplicates: number }> {
    let inserted = 0;
    this.db.run('BEGIN');
    try {
      for (const event of events) {
        this.db.run(
          `INSERT OR IGNORE INTO events
             (id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            eventIdOf(event), event.software, event.model, event.upstream,
            event.tokensIn, event.tokensOut, event.latencyMs,
            event.ok ? 1 : 0, event.category, event.time, event.source,
          ],
        );
        inserted += this.db.getRowsModified();
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    if (inserted) await this.persist();
    return { inserted, duplicates: events.length - inserted };
  }

  /** 明细查询（新到旧；默认 200 条上限）。 */
  events(filter: EventFilter = {}): EventRow[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    const days = filter.days ?? 7;
    if (days > 0) {
      conditions.push('time >= ?');
      params.push(cutoffISO(days));
    }
    if (filter.upstream) {
      conditions.push('upstream = ?');
      params.push(filter.upstream);
    }
    if (filter.software) {
      conditions.push('software = ?');
      params.push(filter.software);
    }
    if (filter.status === 'ok' || filter.status === 'failed') {
      conditions.push('ok = ?');
      params.push(filter.status === 'ok' ? 1 : 0);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const result = this.db.exec(
      `SELECT id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source
       FROM events ${where} ORDER BY time DESC LIMIT ${limit}`,
      params,
    );
    const rows: EventRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toEventRow(row));
    return rows;
  }

  /** 失败明细（ok=0；time 窗口内新到旧）。 */
  failures(days = 7, limit = 200): EventRow[] {
    return this.events({ days, status: 'failed', limit });
  }

  /** 窗口内全部明细（聚合输入；不受 events 的 UI 展示上限约束）。 */
  private windowRows(days: number): EventRow[] {
    const result = days > 0
      ? this.db.exec(
          `SELECT id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source
           FROM events WHERE time >= ? ORDER BY time DESC`,
          [cutoffISO(days)],
        )
      : this.db.exec(
          `SELECT id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source
           FROM events ORDER BY time DESC`,
        );
    const rows: EventRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toEventRow(row));
    return rows;
  }

  /** 总账聚合：总量 + 按日/渠道/模型/接出方四维（T2.2）。 */
  summary(days = 7): Summary {
    const rows = this.windowRows(days);
    return {
      windowDays: days,
      ...aggregate(rows),
      byDay: groupBy(rows, r => localDay(r.time)),
      byUpstream: groupBy(rows, r => r.upstream),
      byModel: groupBy(rows, r => r.model),
      bySoftware: groupBy(rows, r => r.software),
    };
  }

  /** 账本概况（UI 头部：总条数/时间跨度/出现过的渠道与接出方）。 */
  stats(): LedgerStats {
    let events = 0;
    let firstTime: string | null = null;
    let lastTime: string | null = null;
    for (const table of this.db.exec('SELECT COUNT(*), MIN(time), MAX(time) FROM events')) {
      const row = table.values[0];
      if (row) {
        events = Number(row[0]);
        firstTime = row[1] === null ? null : String(row[1]);
        lastTime = row[2] === null ? null : String(row[2]);
      }
    }
    const upstreams = new Set<string>();
    for (const table of this.db.exec('SELECT DISTINCT upstream FROM events')) {
      for (const row of table.values) upstreams.add(String(row[0]));
    }
    const softwares = new Set<string>();
    for (const table of this.db.exec('SELECT DISTINCT software FROM events')) {
      for (const row of table.values) softwares.add(String(row[0]));
    }
    return { events, firstTime, lastTime, upstreams: [...upstreams].sort(), softwares: [...softwares].sort() };
  }

  /** 清理前预览：只统计，不写库。 */
  countBefore(cutoffISO: string): number {
    const result = this.db.exec('SELECT COUNT(*) FROM events WHERE time < ?', [cutoffISO]);
    return result.length ? Number(result[0].values[0]?.[0] ?? 0) : 0;
  }

  /** 按保留天数清理明细（T4.2）：删 events，返回删除条数；聚合按需重算，无独立留存。 */
  async pruneBefore(cutoffISO: string): Promise<number> {
    this.db.run('DELETE FROM events WHERE time < ?', [cutoffISO]);
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /** 健康快照（T3.2 /ledger/health 的数据源）：滑窗成功率 + p95 + 状态三值。 */
  health(windowHours = 24): LedgerHealth {
    const hours = Math.min(Math.max(Math.round(windowHours) || 24, 1), 24 * 365);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const result = this.db.exec(
      `SELECT ok, latency_ms, tokens_in, tokens_out FROM events WHERE time >= ?`,
      [cutoff],
    );
    // aggregate 只读 ok/latency/tokens 四字段；其余列填空壳（health 不做维度分组）。
    const rows: EventRow[] = [];
    for (const table of result) {
      for (const row of table.values) {
        rows.push({
          id: '', software: '', model: '', upstream: '',
          tokens_in: row[2] === null ? null : Number(row[2]),
          tokens_out: row[3] === null ? null : Number(row[3]),
          latency_ms: row[1] === null ? null : Number(row[1]),
          ok: Number(row[0]), category: null, time: '', source: '',
        });
      }
    }
    const agg = aggregate(rows);
    const totals = this.stats();
    const status: LedgerHealth['status'] = agg.calls === 0 ? 'no_data' : agg.successRate < 0.9 ? 'degraded' : 'healthy';
    return {
      windowHours: hours,
      calls: agg.calls,
      okCalls: agg.okCalls,
      successRate: agg.successRate,
      p95LatencyMs: agg.p95,
      missingTokens: agg.missingTokens,
      status,
      events: totals.events,
      lastTime: totals.lastTime,
    };
  }

  /** 全量原子持久化。 */
  async persist(): Promise<void> {
    if (!this.file) return;
    await atomicWrite(this.file, Buffer.from(this.db.export()));
  }

  close(): void {
    this.db.close();
    this.processLock?.release();
    this.processLock = null;
  }
}

function cutoffISO(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function aggregate(rows: EventRow[]): Omit<DimAggregate, 'key'> {
  const latencies: number[] = [];
  let okCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let missingTokens = 0;
  for (const row of rows) {
    if (row.ok) okCalls++;
    if (row.latency_ms !== null) latencies.push(row.latency_ms);
    if (row.tokens_in === null || row.tokens_out === null) missingTokens++;
    tokensIn += row.tokens_in ?? 0;
    tokensOut += row.tokens_out ?? 0;
  }
  return {
    calls: rows.length,
    okCalls,
    successRate: rows.length ? okCalls / rows.length : 0,
    tokensIn,
    tokensOut,
    missingTokens,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
  };
}

function groupBy(rows: EventRow[], keyOf: (row: EventRow) => string): DimAggregate[] {
  const buckets = new Map<string, EventRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, ...aggregate(bucket) }))
    .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? 1 : -1));
}
