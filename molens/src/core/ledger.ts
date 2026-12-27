// ledger.db 存取层：SQLite（sql.js WASM，家族统一）+ 全量原子持久化。
// 明细表是唯一真源；聚合/分位数在内存里算（个人规模，不做 daily_agg 双写——
// 少一张表就少一处不一致，重启后从 events 直接重算天然幂等）。
// 2026-12-24 重构：扩展列 + raw_payload（上游字段正常保留）、from/to 自然范围、
// byDay 补零日、cost 口径统计、credit 独立账本（余额状态不进 events）。

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import initSqlJs from 'sql.js';
import type { Database } from 'sql.js';
import { acquireProcessLock, atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import { applyPricingToRows, type PricingDoc } from './pricing.ts';
import { normalizeSoftware } from './software.ts';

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
CREATE TABLE IF NOT EXISTS credit_snapshots (
  id TEXT PRIMARY KEY,
  time TEXT NOT NULL,
  software TEXT NOT NULL,
  provider TEXT NOT NULL,
  balance REAL NOT NULL,
  unit TEXT NOT NULL,
  source TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_credit_snapshots_time ON credit_snapshots(time);
CREATE TABLE IF NOT EXISTS credit_events (
  id TEXT PRIMARY KEY,
  time TEXT NOT NULL,
  software TEXT NOT NULL,
  provider TEXT NOT NULL,
  delta REAL NOT NULL,
  reason TEXT NOT NULL,
  ref_event_id TEXT,
  basis TEXT
);
CREATE INDEX IF NOT EXISTS idx_credit_events_time ON credit_events(time);
`;

/** 新增扩展列（老库 ALTER TABLE 补齐，一律 NULL 不回填假值）。 */
const EXTENSION_COLUMNS: Array<[string, string]> = [
  ['http_status', 'INTEGER'],
  ['error_text', 'TEXT'],
  ['tokens_cache_read', 'INTEGER'],
  ['tokens_cache_write', 'INTEGER'],
  ['tokens_reasoning', 'INTEGER'],
  ['session_id', 'TEXT'],
  ['calls_reported', 'INTEGER'],
  ['cost_amount', 'REAL'],
  ['cost_currency', 'TEXT'],
  ['cost_basis', 'TEXT'],
  ['raw_payload', 'TEXT'],
];

const EVENT_COLUMNS = 'id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source';

function columnList(): string {
  return `${EVENT_COLUMNS}, ${EXTENSION_COLUMNS.map(([name]) => name).join(', ')}`;
}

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
  http_status: number | null;
  error_text: string | null;
  tokens_cache_read: number | null;
  tokens_cache_write: number | null;
  tokens_reasoning: number | null;
  session_id: string | null;
  calls_reported: number | null;
  cost_amount: number | null;
  cost_currency: string | null;
  cost_basis: string | null;
  raw_payload: string | null;
}

export interface EventFilter {
  /** 回看天数；<=0 表示不限；from/to 存在时以 from/to 为准。 */
  days?: number;
  /** 自然日起止 yyyy-MM-dd（含首尾本地日）。 */
  from?: string;
  to?: string;
  upstream?: string;
  software?: string;
  model?: string;
  source?: string;
  status?: 'all' | 'ok' | 'failed';
  limit?: number;
}

export interface SummaryOptions extends EventFilter {
  /** 是否在 byDay 中补齐窗口内零调用日（默认 true）。 */
  fillDays?: boolean;
  /** 是否按来源分解 byDay（日历多软件分色按需开启，默认 false）。 */
  breakdownBySource?: boolean;
}

export interface SourceBreakdown {
  key: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costTotal: number;
}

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
  /** 有值行 cost_amount 合计；缺失不猜数。 */
  costTotal: number;
  /** 缺成本的行数。 */
  missingCost: number;
  /** 按 basis 分布（reported / priced / estimated）。 */
  costBasis: Record<string, number>;
  /** 缓存读+写 token 合计（仅含缓存字段的来源有值）。 */
  cacheTokens: number;
  /** 缓存命中率 = cacheTokens / (tokensIn + cacheTokens)，分母为 0 返回 null。 */
  cacheHitRate: number | null;
  /** 按来源分解（仅 breakdownBySource=true 时填充）。 */
  bySource?: SourceBreakdown[];
}

export interface Summary {
  windowDays: number;
  windowFrom: string | null;
  windowTo: string | null;
  calls: number;
  okCalls: number;
  successRate: number;
  tokensIn: number;
  tokensOut: number;
  missingTokens: number;
  p50: number | null;
  p95: number | null;
  costTotal: number;
  missingCost: number;
  costBasis: Record<string, number>;
  byDay: DimAggregate[];
  byUpstream: DimAggregate[];
  byModel: DimAggregate[];
  bySoftware: DimAggregate[];
  bySource: DimAggregate[];
  bySession: DimAggregate[];
}

export interface LedgerStats {
  events: number;
  firstTime: string | null;
  lastTime: string | null;
  upstreams: string[];
  softwares: string[];
  sources: string[];
}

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
  /** 近 24h 消耗速率（墨枢积分感知派发消费）。 */
  burnRate24h: { calls: number; tokens: number; cost: number };
}

export interface CreditSnapshotInput {
  time?: string;
  software: string;
  provider: string;
  balance: number;
  unit: string;
  source: 'manual' | 'adapter' | 'points-rule';
  note?: string | null;
}

export interface CreditEventInput {
  time?: string;
  software: string;
  provider: string;
  delta: number;
  reason: 'grant' | 'consume' | 'reset';
  refEventId?: string | null;
  basis?: 'reported' | 'priced' | 'estimated' | null;
}

export interface CreditSnapshotRow extends CreditSnapshotInput {
  id: string;
  time: string;
  note: string | null;
}

export interface CreditEventRow extends CreditEventInput {
  id: string;
  time: string;
  refEventId: string | null;
  basis: 'reported' | 'priced' | 'estimated' | null;
}

/** 幂等键：整行内容 hash——墨镜游标回退重放（字节相同）不会重复计数；
 * 同一毫秒内并发完成的两次调用靠 ok/category/延迟/token 区分。 */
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

function dayStartISO(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0).toISOString();
}

function dayEndISO(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
}

function isDayString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(new Date(`${value}T12:00:00`).getTime());
}

function isDateTimeString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) && !Number.isNaN(new Date(value).getTime());
}

function rangeStartISO(value: string): string {
  return isDateTimeString(value) ? new Date(value).toISOString() : dayStartISO(value);
}

function rangeEndISO(value: string): string {
  return isDateTimeString(value) ? new Date(value).toISOString() : dayEndISO(value);
}

function toEventRow(row: unknown[]): EventRow {
  const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const txtOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    id: String(row[0]),
    software: String(row[1]),
    model: String(row[2]),
    upstream: String(row[3]),
    tokens_in: numOrNull(row[4]),
    tokens_out: numOrNull(row[5]),
    latency_ms: numOrNull(row[6]),
    ok: Number(row[7]),
    category: txtOrNull(row[8]),
    time: String(row[9]),
    source: String(row[10]),
    http_status: numOrNull(row[11]),
    error_text: txtOrNull(row[12]),
    tokens_cache_read: numOrNull(row[13]),
    tokens_cache_write: numOrNull(row[14]),
    tokens_reasoning: numOrNull(row[15]),
    session_id: txtOrNull(row[16]),
    calls_reported: numOrNull(row[17]),
    cost_amount: numOrNull(row[18]),
    cost_currency: txtOrNull(row[19]),
    cost_basis: txtOrNull(row[20]),
    raw_payload: txtOrNull(row[21]),
  };
}

export class Ledger {
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;
  /** 本地费率表（按需注入）；查询时按策略链补齐成本，不改写落库的 reported 原值。 */
  private pricing: PricingDoc | null = null;

  setPricing(doc: PricingDoc | null): void {
    this.pricing = doc;
  }

  private priced(rows: EventRow[]): EventRow[] {
    return this.pricing ? applyPricingToRows(rows, this.pricing).rows : rows;
  }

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
      ledger.migrate();
      return ledger;
    } catch (error) {
      ledger.db?.close();
      ledger.processLock?.release();
      throw error;
    }
  }

  /** 幂等补齐扩展列：老账本直接升级，新列全 NULL，不回填假值。 */
  private migrate(): void {
    const result = this.db.exec('PRAGMA table_info(events)');
    const existing = new Set((result[0]?.values ?? []).map(row => String(row[1])));
    for (const [name, type] of EXTENSION_COLUMNS) {
      if (!existing.has(name)) this.db.run(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }
  }

  /** 批量写入（INSERT OR IGNORE；重放安全）。 */
  async insertEvents(events: CallEvent[]): Promise<{ inserted: number; duplicates: number }> {
    let inserted = 0;
    this.db.run('BEGIN');
    try {
      for (const event of events) {
        this.db.run(
          `INSERT OR IGNORE INTO events
             (${columnList()})
           VALUES (${columnList().split(', ').map(() => '?').join(', ')})`,
          [
            eventIdOf(event), event.software, event.model, event.upstream,
            event.tokensIn, event.tokensOut, event.latencyMs,
            event.ok ? 1 : 0, event.category, event.time, event.source,
            event.httpStatus ?? null,
            event.errorText ?? null,
            event.tokensCacheRead ?? null,
            event.tokensCacheWrite ?? null,
            event.tokensReasoning ?? null,
            event.sessionId ?? null,
            event.callsReported ?? null,
            event.costAmount ?? null,
            event.costCurrency ?? null,
            event.costBasis ?? null,
            event.rawPayload ?? null,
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

  /** 构造 WHERE 条件（events / summary 共用）。 */
  private whereOf(filter: EventFilter): { where: string; params: Array<string | number> } {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (isDayString(filter.from) || isDateTimeString(filter.from) || isDayString(filter.to) || isDateTimeString(filter.to)) {
      if (isDayString(filter.from) || isDateTimeString(filter.from)) { conditions.push('time >= ?'); params.push(rangeStartISO(filter.from!)); }
      if (isDayString(filter.to) || isDateTimeString(filter.to)) { conditions.push('time <= ?'); params.push(rangeEndISO(filter.to!)); }
    } else {
      const days = filter.days ?? 7;
      if (days > 0) { conditions.push('time >= ?'); params.push(cutoffISO(days)); }
    }
    if (filter.upstream) { conditions.push('upstream = ?'); params.push(filter.upstream); }
    if (filter.software) { conditions.push('software = ?'); params.push(filter.software); }
    if (filter.model) { conditions.push('model = ?'); params.push(filter.model); }
    if (filter.source) { conditions.push('source = ?'); params.push(filter.source); }
    if (filter.status === 'ok' || filter.status === 'failed') {
      conditions.push('ok = ?');
      params.push(filter.status === 'ok' ? 1 : 0);
    }
    return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params };
  }

  /** 明细查询（新到旧；默认 200 条上限）。 */
  events(filter: EventFilter = {}): EventRow[] {
    const { where, params } = this.whereOf(filter);
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const result = this.db.exec(
      `SELECT ${columnList()} FROM events ${where} ORDER BY time DESC LIMIT ${limit}`,
      params,
    );
    const rows: EventRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toEventRow(row));
    return this.priced(rows);
  }

  /** 失败明细（ok=0；time 窗口内新到旧）。 */
  failures(days = 7, limit = 200): EventRow[] {
    return this.events({ days, status: 'failed', limit });
  }

  /** 窗口内全部明细（聚合输入；不受 events 的 UI 展示上限约束）。 */
  private windowRows(filter: EventFilter): EventRow[] {
    const { where, params } = this.whereOf(filter);
    const result = this.db.exec(
      `SELECT ${columnList()} FROM events ${where} ORDER BY time DESC`,
      params,
    );
    const rows: EventRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toEventRow(row));
    return this.priced(rows);
  }

  /** 总账聚合：总量 + 按日/渠道/模型/接出方/来源/会话多维（兼容 summary(days) 旧调用）。 */
  summary(options: number | SummaryOptions = 7): Summary {
    const opts: SummaryOptions = typeof options === 'number' ? { days: options } : options;
    const rows = this.windowRows(opts);
    const from = isDateTimeString(opts.from) ? opts.from.slice(0, 10) : isDayString(opts.from) ? opts.from
      : opts.days && opts.days > 0 ? localDay(cutoffISO(opts.days)) : null;
    const to = isDateTimeString(opts.to) ? opts.to.slice(0, 10) : isDayString(opts.to) ? opts.to
      : localDay(new Date().toISOString());
    const byDay = groupBy(rows, r => localDay(r.time), opts.breakdownBySource === true);
    if (opts.fillDays !== false && from && to && from <= to) {
      const filled = new Map(byDay.map(d => [d.key, d]));
      for (const day of enumerateDays(from, to)) {
        if (!filled.has(day)) filled.set(day, emptyAggregate(day));
      }
      byDay.splice(0, byDay.length, ...[...filled.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
    }
    return {
      windowDays: opts.days ?? 7,
      windowFrom: from,
      windowTo: to,
      ...aggregate(rows),
      byDay,
      byUpstream: groupBy(rows, r => r.upstream),
      byModel: groupBy(rows, r => r.model),
      bySoftware: groupBy(rows, r => normalizeSoftware(r.software, r.upstream, r.source)),
      bySource: groupBy(rows, r => r.source),
      bySession: groupBy(rows, r => r.session_id ?? ''),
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
    const distinct = (col: string): string[] => {
      const set = new Set<string>();
      for (const table of this.db.exec(`SELECT DISTINCT ${col} FROM events`)) {
        for (const row of table.values) set.add(String(row[0]));
      }
      return [...set].sort();
    };
    return { events, firstTime, lastTime, upstreams: distinct('upstream'), softwares: distinct('software'), sources: distinct('source') };
  }

  /** 清理前预览：只统计，不写库。 */
  countBefore(cutoffISOValue: string): number {
    const result = this.db.exec('SELECT COUNT(*) FROM events WHERE time < ?', [cutoffISOValue]);
    return result.length ? Number(result[0].values[0]?.[0] ?? 0) : 0;
  }

  /** 按保留天数清理明细。 */
  async pruneBefore(cutoffISOValue: string): Promise<number> {
    this.db.run('DELETE FROM events WHERE time < ?', [cutoffISOValue]);
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /** 剔除指定错误/非 Agent 来源的历史汇总事件（用户明确要求剔除第三方汇总表时使用）。 */
  async purgeSource(source: string): Promise<number> {
    this.db.run('DELETE FROM events WHERE source = ?', [source]);
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /** 一次性迁移：清空旧 rollout JSONL 口径的 zcode 事件，改由 model_usage 全量精确重采。 */
  async purgeLegacyZcode(): Promise<number> {
    this.db.run("DELETE FROM events WHERE source = 'zcode'");
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /** 健康快照（/ledger/health 的数据源）：滑窗成功率 + p95 + 状态三值 + 24h 消耗速率。 */
  health(windowHours = 24): LedgerHealth {
    const hours = Math.min(Math.max(Math.round(windowHours) || 24, 1), 24 * 365);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const result = this.db.exec(
      `SELECT ok, latency_ms, tokens_in, tokens_out, cost_amount FROM events WHERE time >= ?`,
      [cutoff],
    );
    const rows: EventRow[] = [];
    for (const table of result) {
      for (const row of table.values) {
        rows.push({
          ...blankRow(),
          tokens_in: row[2] === null ? null : Number(row[2]),
          tokens_out: row[3] === null ? null : Number(row[3]),
          latency_ms: row[1] === null ? null : Number(row[1]),
          ok: Number(row[0]),
          cost_amount: row[4] === null ? null : Number(row[4]),
        });
      }
    }
    const agg = aggregate(rows);
    const totals = this.stats();
    const status: LedgerHealth['status'] = agg.calls === 0 ? 'no_data' : agg.successRate < 0.9 ? 'degraded' : 'healthy';
    const burnRows = this.windowRows({ days: 1 });
    const burnTokens = burnRows.reduce((sum, r) => sum + (r.tokens_in ?? 0) + (r.tokens_out ?? 0), 0);
    const burnCost = burnRows.reduce((sum, r) => sum + (r.cost_amount ?? 0), 0);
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
      burnRate24h: { calls: burnRows.length, tokens: burnTokens, cost: burnCost },
    };
  }

  /** 记录积分/余量快照（幂等）。 */
  async recordCreditSnapshot(input: CreditSnapshotInput): Promise<CreditSnapshotRow> {
    const time = input.time && !Number.isNaN(new Date(input.time).getTime()) ? new Date(input.time).toISOString() : new Date().toISOString();
    const id = crypto.createHash('sha256').update(`${input.software}|${input.provider}|${input.balance}|${input.unit}|${input.source}`).digest('hex');
    const row: CreditSnapshotRow = {
      id,
      time,
      software: input.software,
      provider: input.provider,
      balance: input.balance,
      unit: input.unit,
      source: input.source,
      note: input.note ?? null,
    };
    this.db.run(
      'INSERT OR IGNORE INTO credit_snapshots (id, time, software, provider, balance, unit, source, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [row.id, row.time, row.software, row.provider, row.balance, row.unit, row.source, row.note],
    );
    await this.persist();
    // 重复登记同一余额时返回首次入库的记录，时间不随重复调用漂移
    const stored = this.db.exec('SELECT time FROM credit_snapshots WHERE id = ?', [id]);
    const storedTime = stored[0]?.values[0]?.[0];
    return storedTime ? { ...row, time: String(storedTime) } : row;
  }

  /** 记录积分变动（幂等）。 */
  async recordCreditEvent(input: CreditEventInput): Promise<CreditEventRow> {
    const time = input.time && !Number.isNaN(new Date(input.time).getTime()) ? new Date(input.time).toISOString() : new Date().toISOString();
    const row: CreditEventRow = {
      id: crypto.createHash('sha256').update(`${input.software}|${input.provider}|${input.delta}|${input.reason}|${input.refEventId ?? ''}|${time}`).digest('hex'),
      time,
      software: input.software,
      provider: input.provider,
      delta: input.delta,
      reason: input.reason,
      refEventId: input.refEventId ?? null,
      basis: input.basis ?? null,
    };
    this.db.run(
      'INSERT OR IGNORE INTO credit_events (id, time, software, provider, delta, reason, ref_event_id, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [row.id, row.time, row.software, row.provider, row.delta, row.reason, row.refEventId, row.basis],
    );
    await this.persist();
    return row;
  }

  /** 每个 (software, provider) 的最新余额快照。 */
  creditSnapshots(): CreditSnapshotRow[] {
    const result = this.db.exec(
      'SELECT id, time, software, provider, balance, unit, source, note FROM credit_snapshots ORDER BY time DESC',
    );
    const seen = new Set<string>();
    const rows: CreditSnapshotRow[] = [];
    for (const table of result) for (const row of table.values) {
      const key = `${row[2]}|${row[3]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        id: String(row[0]), time: String(row[1]), software: String(row[2]), provider: String(row[3]),
        balance: Number(row[4]), unit: String(row[5]), source: String(row[6]) as CreditSnapshotInput['source'],
        note: row[7] === null ? null : String(row[7]),
      });
    }
    return rows;
  }

  /** 积分变动明细（新到旧，默认 200 条）。 */
  creditEvents(limit = 200): CreditEventRow[] {
    const result = this.db.exec(
      `SELECT id, time, software, provider, delta, reason, ref_event_id, basis FROM credit_events ORDER BY time DESC LIMIT ${Math.min(Math.max(limit, 1), 1000)}`,
    );
    const rows: CreditEventRow[] = [];
    for (const table of result) for (const row of table.values) {
      rows.push({
        id: String(row[0]), time: String(row[1]), software: String(row[2]), provider: String(row[3]),
        delta: Number(row[4]), reason: String(row[5]) as CreditEventInput['reason'],
        refEventId: row[6] === null ? null : String(row[6]),
        basis: row[7] === 'reported' || row[7] === 'priced' || row[7] === 'estimated' ? row[7] : null,
      });
    }
    return rows;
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

function enumerateDays(from: string, to: string): string[] {
  const out: string[] = [];
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const cur = new Date(fy, fm - 1, fd, 12);
  const end = new Date(ty, tm - 1, td, 12);
  let guard = 0;
  while (cur <= end && guard++ < 4000) {
    out.push(localDay(cur.toISOString()));
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

function blankRow(): EventRow {
  return {
    id: '', software: '', model: '', upstream: '',
    tokens_in: null, tokens_out: null, latency_ms: null, ok: 0, category: null, time: '', source: '',
    http_status: null, error_text: null, tokens_cache_read: null, tokens_cache_write: null,
    tokens_reasoning: null, session_id: null, calls_reported: null,
    cost_amount: null, cost_currency: null, cost_basis: null, raw_payload: null,
  };
}

function emptyAggregate(key: string): DimAggregate {
  return {
    key, calls: 0, okCalls: 0, successRate: 0, tokensIn: 0, tokensOut: 0,
    missingTokens: 0, p50: null, p95: null, costTotal: 0, missingCost: 0, costBasis: {},
    cacheTokens: 0, cacheHitRate: null,
  };
}

function aggregate(rows: EventRow[], breakdownBySource = false): Omit<DimAggregate, 'key'> {
  const sourceMap = breakdownBySource ? new Map<string, SourceBreakdown>() : null;
  const latencies: number[] = [];
  let okCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let missingTokens = 0;
  let costTotal = 0;
  let missingCost = 0;
  let cacheTokens = 0;
  const costBasis: Record<string, number> = {};
  for (const row of rows) {
    if (row.ok) okCalls++;
    if (row.latency_ms !== null) latencies.push(row.latency_ms);
    if (row.tokens_in === null || row.tokens_out === null) missingTokens++;
    tokensIn += row.tokens_in ?? 0;
    tokensOut += row.tokens_out ?? 0;
    if (sourceMap) {
      const s = sourceMap.get(row.source) ?? { key: row.source, calls: 0, tokensIn: 0, tokensOut: 0, costTotal: 0 };
      s.calls++;
      s.tokensIn += row.tokens_in ?? 0;
      s.tokensOut += row.tokens_out ?? 0;
      s.costTotal += row.cost_amount ?? 0;
      sourceMap.set(row.source, s);
    }
    cacheTokens += (row.tokens_cache_read ?? 0) + (row.tokens_cache_write ?? 0);
    if (row.cost_amount === null) missingCost++;
    else {
      costTotal += row.cost_amount;
      const basis = row.cost_basis ?? 'unknown';
      costBasis[basis] = (costBasis[basis] ?? 0) + 1;
    }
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
    costTotal,
    missingCost,
    costBasis,
    cacheTokens,
    cacheHitRate: tokensIn + cacheTokens > 0 ? cacheTokens / (tokensIn + cacheTokens) : null,
    ...(sourceMap ? { bySource: [...sourceMap.values()].sort((a, b) =>
      (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut)) } : {}),
  };
}

function groupBy(rows: EventRow[], keyOf: (row: EventRow) => string, breakdownBySource = false): DimAggregate[] {
  const buckets = new Map<string, EventRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, ...aggregate(bucket, breakdownBySource) }))
    .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? 1 : -1));
}
