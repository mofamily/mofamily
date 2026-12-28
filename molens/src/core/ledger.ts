// ledger.db 存取层：SQLite（sql.js WASM，家族统一）+ 全量原子持久化。
// 明细表是唯一真源；聚合/分位数在内存里算（个人规模，不做 daily_agg 双写——
// 少一张表就少一处不一致，重启后从 events 直接重算天然幂等）。
// 2026-12-24 重构：扩展列 + raw_payload（上游字段正常保留）、from/to 自然范围、
// byDay 补零日、cost 口径统计、credit 独立账本（余额状态不进 events）。
//
// 结构（2026-12-28 按职责拆分，本文件只留「门面」）：
//   ledger-schema.ts    存储契约：DDL / 扩展列迁移 / 列清单 / 行映射
//   ledger-types.ts     类型契约：EventRow / 筛选 / 汇总 / 健康 / 积分
//   ledger-time.ts      时间口径：本地自然日、范围换算、补零日枚举
//   ledger-aggregate.ts 聚合纯函数：percentile / aggregate / groupBy
// 下面统一 re-export，外部既有 `from './ledger.ts'` 的导入保持不变。

import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import initSqlJs from 'sql.js';
import type { Database } from 'sql.js';
import { acquireProcessLock, atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import { applyPricingToRows, type PricingDoc } from './pricing.ts';
import { normalizeSoftware } from './software.ts';
import { DDL, blankRow, columnList, missingExtensionColumns, summaryColumnList, toEventRow } from './ledger-schema.ts';
import { cutoffISO, enumerateDays, isDateTimeString, isDayString, localDay, rangeEndISO, rangeStartISO } from './ledger-time.ts';
import { aggregate, emptyAggregate, groupBy, percentile } from './ledger-aggregate.ts';
import type {
  CreditEventInput, CreditEventRow, CreditSnapshotInput, CreditSnapshotRow,
  DimAggregate, EventFilter, EventRow, LedgerHealth, LedgerStats, Summary, SummaryOptions,
} from './ledger-types.ts';

export type * from './ledger-types.ts';
export { percentile } from './ledger-aggregate.ts';
export { localDay } from './ledger-time.ts';

/** 幂等键：整行内容 hash——墨镜游标回退重放（字节相同）不会重复计数；
 * 同一毫秒内并发完成的两次调用靠 ok/category/延迟/token 区分。
 * **有 stableKey 时用稳定行键**（来源自己的行身份）：同一行的内容被上游更新
 * （请求 running→completed、token 补齐）时主键不变 ⇒ upsert「冲突就更新」⇒ 不会把一次请求算两次。 */
export function eventIdOf(event: CallEvent): string {
  if (event.stableKey) {
    return crypto.createHash('sha256').update(`${event.software}|s:${event.stableKey}`).digest('hex');
  }
  const base = `${event.software}|${event.model}|${event.upstream}|${event.time}|${event.ok ? 1 : 0}|${event.category ?? ''}|${event.latencyMs ?? ''}|${event.tokensIn ?? ''}|${event.tokensOut ?? ''}`;
  return crypto
    .createHash('sha256')
    .update(event.dedupeKey ? `${base}|k:${event.dedupeKey}` : base)
    .digest('hex');
}

export class Ledger {
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;
  /** 本地费率表（按需注入）；查询时按策略链补齐成本，不改写落库的 reported 原值。 */
  private pricing: PricingDoc | null = null;
  /**
   * 是否在账本里保留**原始负载**（源文件那一行原文，截断 16KB）。默认 true。
   * 明细以墨镜自己的库为准（用户随时能看原始行、能溯源）；代价是体积与写入放大
   * （原始负载实测占账本 70%，每次入账都要全量重写整个库）⇒ 想省空间时可在设置里一次性瘦身。
   */
  private keepRawPayload = true;
  /**
   * 延迟落盘：采集轮内先攒在内存（sql.js 本来就整库在内存），
   * 一轮结束时**只写一次**盘（否则每批都全量重写 271MB，写放大 4 倍）。
   * 中途崩溃 ⇒ 这轮数据没落盘，但源文件还在 ⇒ 下轮重采（幂等键去重）不丢数据。
   */
  private persistDeferred = false;
  /** 上次落盘时的 SQLite 变更计数：没变 ⇒ 库内容与磁盘一致 ⇒ 不用整体重写。 */
  private contentVersion = -1;
  /** 建表/建索引/迁移之后必须落一次盘（DDL 不计入 total_changes）。 */
  private schemaDirty = true;

  setPersistDeferred(value: boolean): void {
    this.persistDeferred = value === true;
  }

  /** 结束延迟落盘：把攒着的数据写一次。 */
  async flushPersist(): Promise<void> {
    if (!this.persistDeferred) return;
    this.persistDeferred = false;
    await this.persist();
  }

  setKeepRawPayload(value: boolean): void {
    this.keepRawPayload = value === true;
  }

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
    for (const [name, type] of missingExtensionColumns(existing)) {
      this.db.run(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }
  }

  /** 单行写入（**upsert**：冲突就更新，不存在就插入）。 */
  private upsertOne(id: string, event: CallEvent): void {
    this.db.run(
      `INSERT INTO events
         (${columnList()})
       VALUES (${columnList().split(', ').map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET
         software=excluded.software, model=excluded.model, upstream=excluded.upstream,
         tokens_in=excluded.tokens_in, tokens_out=excluded.tokens_out, latency_ms=excluded.latency_ms,
         ok=excluded.ok, category=excluded.category, time=excluded.time, source=excluded.source,
         http_status=excluded.http_status, error_text=excluded.error_text,
         tokens_cache_read=excluded.tokens_cache_read, tokens_cache_write=excluded.tokens_cache_write,
         tokens_reasoning=excluded.tokens_reasoning, session_id=excluded.session_id,
         calls_reported=excluded.calls_reported, cost_amount=excluded.cost_amount,
         cost_currency=excluded.cost_currency, cost_basis=excluded.cost_basis,
         raw_payload=excluded.raw_payload`,
      [
        id, event.software, event.model, event.upstream,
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
        // 账本默认不留原始负载（体积/写入放大/隐私）；用户可在设置里打开
        this.keepRawPayload ? (event.rawPayload ?? null) : null,
      ],
    );
  }

  /** 批量里哪些 id 已经存在（用来区分「新增」与「更新」）。 */
  private existingIds(ids: string[]): Set<string> {
    const found = new Set<string>();
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const placeholders = part.map(() => '?').join(',');
      const res = this.db.exec(`SELECT id FROM events WHERE id IN (${placeholders})`, part);
      for (const table of res) for (const row of table.values) found.add(String(row[0]));
    }
    return found;
  }

  /**
   * 批量写入（**upsert**：冲突就更新，不存在就插入）。
   * - 同一行被上游更新（stableKey 相同、内容变了）⇒ 更新那一行，不新增；
   * - 游标回退重放（字节相同）⇒ 更新成同样的内容，计数不涨。
   * 返回值额外带 insertedIndexes（P3-2 并行采集用：合并入账后要按适配器回摊新增数）。
   */
  async insertEvents(events: CallEvent[]): Promise<{ inserted: number; updated: number; duplicates: number; insertedIndexes: number[] }> {
    if (!events.length) return { inserted: 0, updated: 0, duplicates: 0, insertedIndexes: [] };
    const ids = events.map(eventIdOf);
    const existing = this.existingIds(ids);
    let inserted = 0;
    let updated = 0;
    const insertedIndexes: number[] = [];
    const seenInBatch = new Set<string>();
    this.db.run('BEGIN');
    try {
      for (const [index, event] of events.entries()) {
        this.upsertOne(ids[index], event);
        if (seenInBatch.has(ids[index])) continue;       // 批内重复（同一行出现两次）⇒ 不算新增
        seenInBatch.add(ids[index]);
        if (existing.has(ids[index])) updated++; else { inserted++; insertedIndexes.push(index); }
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    if ((inserted || updated) && !this.persistDeferred) await this.persist();
    return { inserted, updated, duplicates: events.length - inserted, insertedIndexes };
  }

  /**
   * 导入用：按**给定的主键 id** 入账（幂等——同 id 已存在则跳过）。
   * 导出/导入必须保住原 id，否则同一批数据会被当成新数据重复入账（见 core/ledger-portability.ts）。
   */
  async insertExportedEvents(rows: Array<{ id: string; event: CallEvent }>): Promise<{ inserted: number; duplicates: number }> {
    let inserted = 0;
    this.db.run('BEGIN');
    try {
      for (const { id, event } of rows) {
        // 导入语义 = 「不存在才插入」（不覆盖账本里已有的行）⇒ 重复导入天然幂等
        this.db.run(
          `INSERT OR IGNORE INTO events (${columnList()}) VALUES (${columnList().split(', ').map(() => '?').join(', ')})`,
          [
            id, event.software, event.model, event.upstream,
            event.tokensIn, event.tokensOut, event.latencyMs,
            event.ok ? 1 : 0, event.category, event.time, event.source,
            event.httpStatus ?? null, event.errorText ?? null,
            event.tokensCacheRead ?? null, event.tokensCacheWrite ?? null, event.tokensReasoning ?? null,
            event.sessionId ?? null, event.callsReported ?? null,
            event.costAmount ?? null, event.costCurrency ?? null, event.costBasis ?? null,
            this.keepRawPayload ? (event.rawPayload ?? null) : null,
          ],
        );
        if (this.db.getRowsModified() > 0) inserted++;
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    if (inserted) await this.persist();
    return { inserted, duplicates: rows.length - inserted };
  }

  /** 统计符合过滤条件的事件数（导出前先算，manifest 里写真实条数）。 */
  countEvents(filter: EventFilter = {}): number {
    const { where, params } = this.whereOf(filter);
    const result = this.db.exec(`SELECT COUNT(*) FROM events ${where}`, params);
    return Number(result[0]?.values?.[0]?.[0] ?? 0);
  }

  /**
   * 流式导出查询（P3-3）：按批取事件，绕开明细查询 events() 的 1000 条上限。
   * onBatch 逐批回调（导出几十万行时不能一次性拼进内存）。
   */
  async eventsForExport(filter: EventFilter, onBatch: (rows: EventRow[]) => void | Promise<void>): Promise<number> {
    const { where, params } = this.whereOf(filter);
    const batchSize = 2000;
    let offset = 0;
    let total = 0;
    for (;;) {
      const result = this.db.exec(
        `SELECT ${columnList()} FROM events ${where} ORDER BY rowid LIMIT ${batchSize} OFFSET ${offset}`,
        params,
      );
      const values = result[0]?.values ?? [];
      if (!values.length) break;
      await onBatch(values.map(row => toEventRow(row)));
      total += values.length;
      offset += values.length;
      if (values.length < batchSize) break;
    }
    return total;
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

  /** 明细查询（新到旧；limit=0 表示不截断，与窗口聚合口径一致）。 */
  events(filter: EventFilter = {}): EventRow[] {
    const { where, params } = this.whereOf(filter);
    const limit = filter.limit === 0 ? '' : ` LIMIT ${Math.min(Math.max(filter.limit ?? 200, 1), 100000)}`;
    const result = this.db.exec(
      `SELECT ${columnList()} FROM events ${where} ORDER BY time DESC${limit}`,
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

  /** 窗口内全部明细（聚合输入；不受 events 的 UI 展示上限约束）。
   *  聚合不读原始负载（见 summaryColumnList）——原始负载只留给「看明细」那条路。 */
  private windowRows(filter: EventFilter): EventRow[] {
    const { where, params } = this.whereOf(filter);
    const result = this.db.exec(
      `SELECT ${summaryColumnList()} FROM events ${where} ORDER BY time DESC`,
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

  /** 批量剔除若干来源（一次事务、一次落盘）。 */
  async purgeSources(sources: string[]): Promise<number> {
    if (!sources.length) return 0;
    const placeholders = sources.map(() => '?').join(',');
    this.db.run(`DELETE FROM events WHERE source IN (${placeholders})`, sources);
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

  /**
   * 一次性迁移（P3-4 / 2026-12-27）：剔除 WPS 灵犀**汇总事件**造成的重复计量。
   * lingxi 的会话 trace 里 5 类事件都带 usage（llm.response 真实调用 / llm.request 请求侧 /
   * turn.end 整轮汇总 / component.end 子 agent 汇总 / tool.response 透传），
   * 旧口径没按事件类型过滤 ⇒ turn.end 与 llm.response 的和被重复计入（当天整整多算一倍）。
   * 只删「明确是汇总/请求侧」的行；raw_payload 缺失的老行不动（判不准就不猜）。
   */
  async purgeLingxiAggregates(): Promise<number> {
    this.db.run(
      `DELETE FROM events WHERE source = 'lingxi' AND raw_payload IS NOT NULL
        AND (raw_payload LIKE '%"event":"turn.end"%'
          OR raw_payload LIKE '%"event":"llm.request"%'
          OR raw_payload LIKE '%"event":"tool.response"%'
          OR raw_payload LIKE '%"type":"component.end"%')`,
    );
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /**
   * 一次性迁移（2026-12-28）：把**商汤小浣熊**的旧行从 'lingxi' 里摘出去。
   * 背景：原先一个适配器同时读 WPS 灵犀（%APPDATA%\WPS 灵犀\...\rollout.jsonl）与
   * 小浣熊（~/.office-raccoon/agent/log/sessions\*.jsonl），两者被并成来源「WPS 灵犀 / 小浣熊」一行。
   * 2026-12-28 拆成两个来源：小浣熊由独立适配器 xiaohuanxiong 负责（读现役目录 agent/sessions/<hash>/session.jsonl）。
   *
   * 判据：raw_payload 里带 `box-agent-session-trace` 的行就是小浣熊旧格式的行（WPS 灵犀的 rollout 没有这个标记）。
   * 这些行会被新适配器按新主键重新采集（源文件还在）⇒ 这里先删旧的，避免同一次调用算两遍。
   * 判不准的不动（raw_payload 缺失的老行原样保留）。
   */
  async purgeLingxiRaccoonRows(): Promise<number> {
    this.db.run(
      `DELETE FROM events WHERE source = 'lingxi' AND raw_payload IS NOT NULL
        AND raw_payload LIKE '%box-agent-session-trace%'`,
    );
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /**
   * 一次性迁移（P4 / 2026-12-27）：瘦身原始负载。
   * raw_payload（原始行，截断 16KB）实测占账本 **70%**（189.6MB / 271.2MB），
   * 且每次入账都要全量重写整个库（sql.js 内存库 ⇒ persist = export + 原子写）。
   * 原始行的权威在**源文件**（还在本机，按来源+会话+时间可回源现查）⇒ 账本只留计量与明细字段。
   */
  async stripRawPayload(): Promise<number> {
    this.db.run("UPDATE events SET raw_payload = NULL WHERE raw_payload IS NOT NULL AND LENGTH(raw_payload) > 0");
    const changed = this.db.getRowsModified();
    if (changed) await this.persist();
    return changed;
  }

  /** 账本里 raw_payload 的总字节（设置页回显「明细原始负载占用」）。 */
  rawPayloadBytes(): number {
    const result = this.db.exec('SELECT COALESCE(SUM(LENGTH(raw_payload)), 0) FROM events');
    return Number(result[0]?.values?.[0]?.[0] ?? 0);
  }

  /** 健康快照（/ledger/health 的数据源）：滑窗成功率 + p95 + 状态三值 + 24h 消耗速率。
   *  D-3 修复：threshold 参数让调用方传入 settings 中的 healthDegradedThreshold（默认 0.9）。 */
  health(windowHours = 24, threshold = 0.9): LedgerHealth {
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
    const status: LedgerHealth['status'] = agg.calls === 0 ? 'no_data' : agg.successRate < threshold ? 'degraded' : 'healthy';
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

  /** 全量原子持久化。**内容没变就不写**——
   *  sql.js 是整库在内存，落盘就是 db.export() 全量导出（实测 271MB），
   *  每轮都重写一遍等于每 15 秒往盘上写 271MB（本机实测 ≈1GB/分钟），哪怕这一轮什么都没变。
   *  判据用 SQLite 的 total_changes()：没有 INSERT/UPDATE/DELETE ⇒ 库内容与磁盘一致 ⇒ 跳过。
   *  （DDL/迁移不计入 total_changes，所以建表建索引后由 schemaDirty 强制落一次。） */
  async persist(): Promise<void> {
    if (!this.file) return;
    const changes = this.totalChanges();
    if (!this.schemaDirty && changes === this.contentVersion) return;
    await atomicWrite(this.file, Buffer.from(this.db.export()));
    this.contentVersion = changes;
    this.schemaDirty = false;
  }

  /** SQLite 累计变更行数（INSERT/UPDATE/DELETE）。 */
  private totalChanges(): number {
    const result = this.db.exec('SELECT total_changes()');
    return Number(result[0]?.values?.[0]?.[0] ?? 0);
  }

  close(): void {
    this.db.close();
    this.processLock?.release();
    this.processLock = null;
  }
}
