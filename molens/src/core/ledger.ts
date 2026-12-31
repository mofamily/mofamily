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
import { DEFAULT_STRATEGY_CHAIN, evaluatePricing, findRule, ruleIdOf, type PricingDoc, type PricingStrategy } from './pricing.ts';
import { normalizeSoftware } from './software.ts';
import { DDL, blankRow, columnList, missingExtensionColumns, summaryColumnList, toEventRow } from './ledger-schema.ts';
import { cutoffISO, enumerateDays, isDateTimeString, isDayString, localDay, rangeEndISO, rangeStartISO } from './ledger-time.ts';
import { aggregate, emptyAggregate, groupBy, percentile } from './ledger-aggregate.ts';
import type {
  CreditEventInput, CreditEventRow, CreditSnapshotInput, CreditSnapshotRow,
  DimAggregate, EventFilter, EventRow, IngestHistoryFilter, IngestRunRow, IngestRunSourceRow,
  IngestRunWithSources, IngestSourceStatus, IngestTriggerType, LedgerHealth, LedgerStats, PricingRecalcSummary,
  PricingSnapshot, Summary, SummaryOptions,
} from './ledger-types.ts';

/** 采集历史行映射（按 ingestRuns 的 SELECT 列序）。 */
function toIngestRunRow(row: unknown[]): IngestRunRow {
  return {
    id: String(row[0]),
    started_at: String(row[1]),
    finished_at: String(row[2]),
    duration_ms: Number(row[3]),
    trigger_type: String(row[4]) as IngestTriggerType,
    trigger_source: row[5] === null || row[5] === undefined ? null : String(row[5]),
    ok: Number(row[6]),
    error: row[7] === null || row[7] === undefined ? null : String(row[7]),
    source_count: Number(row[8]),
    inserted: Number(row[9]),
    duplicates: Number(row[10]),
    bad_lines: Number(row[11]),
    failed: Number(row[12]),
    ledger_total: row[13] === null || row[13] === undefined ? null : Number(row[13]),
    created_at: String(row[14]),
  };
}

/** 采集历史逐来源行映射（按 ingestRunSources 的 SELECT 列序）。 */
function toIngestRunSourceRow(row: unknown[]): IngestRunSourceRow {
  return {
    id: Number(row[0]),
    run_id: String(row[1]),
    source_id: String(row[2]),
    label: String(row[3]),
    kind: String(row[4]) as IngestRunSourceRow['kind'],
    status: String(row[5]) as IngestSourceStatus,
    inserted: Number(row[6]),
    rows: Number(row[7]),
    skipped: Number(row[8]),
    error: row[9] === null || row[9] === undefined ? null : String(row[9]),
    created_at: String(row[10]),
  };
}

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
  /** 本地费率表（按需注入）。2026-12-28 起「入库即定价」：入库时用 snapshotFor 写成本快照；
   *  查询/聚合**不再**按策略链补算成本——改价只影响之后入库的事件，已有历史要显式走 recalcPricing。 */
  private pricing: PricingDoc | null = null;
  /**
   * 是否在账本里保留**原始负载**（源文件那一行原文，截断 16KB）。默认 false（与 settings 默认值一致）。
   * 原始负载实测占账本 70% 且每次入账都要全量重写整个库；想留可在设置里打开，再用「瘦身」一次性清除。
   */
  private keepRawPayload = false;
  /**
   * 延迟落盘（**引用计数**）：采集轮内先攒在内存（sql.js 本来就整库在内存），
   * 一轮结束时**只写一次**盘（否则每批都全量重写 271MB，写放大 4 倍）。
   * 计数而非布尔：采集与导入可能并发（都开了延迟），先结束的一方不能把另一方的延迟提前解除
   * ——旧写法没有计数，导入中途撞上采集的 flushPersist，后续批次退回每批整库落盘（写放大，不丢数据）。
   * 中途崩溃 ⇒ 这轮数据没落盘，但源文件还在 ⇒ 下轮重采（幂等键去重）不丢数据。
   */
  private deferDepth = 0;
  /** 增加/释放延迟落盘（引用计数）。P2-13：false 只释放一层（兼容旧调用），不再强制归零——
   *  否则并发的一方结束会把另一方的延迟提前解除，导致中间批次退回整库落盘；
   *  出错兜底用 releasePersistDeferred() 与 setPersistDeferred(true) 成对调用。 */
  setPersistDeferred(value: boolean): void {
    if (value === true) this.deferDepth++;
    else if (this.deferDepth > 0) this.deferDepth--;
  }

  /** 释放一层延迟落盘：计数归零时把攒着的数据写一次盘（还在别的延迟层里则只减计数）。 */
  async releasePersistDeferred(): Promise<void> {
    if (this.deferDepth > 0) this.deferDepth--;
    if (this.deferDepth > 0) return;
    await this.persist();
  }

  /** 兼容旧接口：等价于 releasePersistDeferred()（释放一层并在归零时落盘）。 */
  async flushPersist(): Promise<void> {
    await this.releasePersistDeferred();
  }

  /** 上次落盘时的 SQLite 变更计数：没变 ⇒ 库内容与磁盘一致 ⇒ 不用整体重写。 */
  private contentVersion = -1;
  /** 建表/建索引/迁移之后必须落一次盘（DDL 不计入 total_changes）。 */
  private schemaDirty = true;
  /** 账本身份（meta.ledger_id）：新建/重建/换库都会变，源指纹据此判断是否作废。 */
  private ledgerId = '';

  setKeepRawPayload(value: boolean): void {
    this.keepRawPayload = value === true;
  }

  setPricing(doc: PricingDoc | null): void {
    this.pricing = doc;
  }

  /** 定价时刻：事件发生时间（解析不了才退回现在）——规则按「事件发生的时刻」生效。 */
  private static atOf(time: string): Date {
    const t = Date.parse(time);
    return Number.isNaN(t) ? new Date() : new Date(t);
  }

  /** 事件 → 计算用的行（与落库行同口径）。 */
  private static rowOfEvent(event: CallEvent): EventRow {
    return {
      ...blankRow(),
      software: event.software, model: event.model, upstream: event.upstream,
      tokens_in: event.tokensIn ?? null, tokens_out: event.tokensOut ?? null, latency_ms: event.latencyMs ?? null,
      ok: event.ok ? 1 : 0, category: event.category ?? null, time: event.time, source: event.source,
      tokens_cache_read: event.tokensCacheRead ?? null, tokens_cache_write: event.tokensCacheWrite ?? null,
      tokens_reasoning: event.tokensReasoning ?? null,
      cost_amount: event.costAmount ?? null, cost_currency: event.costCurrency ?? null, cost_basis: event.costBasis ?? null,
    };
  }

  /** 按给定费率表与策略链算一条行的成本快照（入库定价与重算共用）。 */
  private priceSnapshot(row: EventRow, doc: PricingDoc, chain: PricingStrategy[]): PricingSnapshot {
    const at = Ledger.atOf(row.time);
    // 重算时行上已有落库成本：必须按「没有成本」来算（否则 ReportedPricing 会原样回显旧值，等于没重算）
    const probe: EventRow = { ...row, cost_amount: null, cost_currency: null, cost_basis: null };
    const rule = findRule(doc, probe, at);
    const result = evaluatePricing(probe, doc, chain, at);
    return {
      amount: result ? result.amount : null,
      currency: result ? result.currency : null,
      basis: result ? result.basis : null,
      ruleId: rule ? ruleIdOf(rule) : null,
      priceVersion: `v${doc.version}`,
      pricedAt: new Date().toISOString(),
    };
  }

  /** 入库即定价：按「事件时间」匹配规则并算出快照；reported 原值保留（返回 null = 不写快照）。 */
  private snapshotFor(event: CallEvent): PricingSnapshot | null {
    if (event.costAmount !== null && event.costAmount !== undefined) return null;
    if (!this.pricing) return null;                     // 未注入费率表 ⇒ 留待「重算历史成本」
    return this.priceSnapshot(Ledger.rowOfEvent(event), this.pricing, DEFAULT_STRATEGY_CHAIN);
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
      // 账本身份首次生成后立即落盘（新库为空 / 老库升级只写一次），否则重开又会生成新 id
      if (ledger.ensureLedgerId()) await ledger.persist();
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

  /** 账本身份：首次打开时生成并写进 meta 表，之后随库走（删库重建 / 恢复旧备份 ⇒ 身份变化）。 */
  get id(): string {
    return this.ledgerId;
  }

  /** 确保账本身份存在；返回 true = 本次新生成（调用方需要落盘）。 */
  private ensureLedgerId(): boolean {
    const existing = this.db.exec("SELECT value FROM meta WHERE key = 'ledger_id'")[0]?.values?.[0]?.[0];
    if (typeof existing === 'string' && existing) { this.ledgerId = existing; return false; }
    this.ledgerId = crypto.randomUUID();
    this.db.run("INSERT INTO meta (key, value) VALUES ('ledger_id', ?)", [this.ledgerId]);
    return true;
  }

  /** 单行写入（**upsert**：冲突就更新，不存在就插入）。snap = 本次算出的成本快照（null = 保留原值 / reported）。
   *  preserveCost（2026-12-28 P1-2）：对**已定价**的旧行（cost_priced_at 非空），冲突更新只写内容列、
   *  不碰六个成本列——SQLite 类无游标适配器每轮全量重发，旧行成本若按新价重写就是历史漂移；
   *  成本快照一经落库就定格，改历史一律走显式的 recalcPricing。 */
  private upsertOne(id: string, event: CallEvent, snap: PricingSnapshot | null, preserveCost = false): void {
    const costSet = preserveCost
      ? '' // 已定价行：成本快照原样保留（含规则 id / 价目版本 / 定价时刻）
      : `,
         cost_amount=excluded.cost_amount, cost_currency=excluded.cost_currency, cost_basis=excluded.cost_basis,
         cost_rule_id=excluded.cost_rule_id, cost_price_version=excluded.cost_price_version, cost_priced_at=excluded.cost_priced_at`;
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
         calls_reported=excluded.calls_reported,
         raw_payload=excluded.raw_payload,
         dedupe_key=excluded.dedupe_key, stable_key=excluded.stable_key${costSet}`,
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
        snap ? snap.amount : (event.costAmount ?? null),
        snap ? snap.currency : (event.costCurrency ?? null),
        snap ? snap.basis : (event.costBasis ?? null),
        // 账本默认不留原始负载（体积/写入放大/隐私）；用户可在设置里打开
        this.keepRawPayload ? (event.rawPayload ?? null) : null,
        event.dedupeKey ?? null,
        event.stableKey ?? null,
        snap ? snap.ruleId : null,
        snap ? snap.priceVersion : null,
        snap ? snap.pricedAt : null,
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

  /** 批量里哪些 id 是**已定价**的旧行（cost_priced_at 非空）：重采/upsert 不得覆盖它们的成本快照。 */
  private pricedExistingIds(ids: string[]): Set<string> {
    const found = new Set<string>();
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const placeholders = part.map(() => '?').join(',');
      const res = this.db.exec(`SELECT id FROM events WHERE id IN (${placeholders}) AND cost_priced_at IS NOT NULL`, part);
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
    // 已定价的旧行不再按当前费率表重算快照（算了也不会写进 UPDATE，省掉一次定价计算）
    const pricedExisting = this.pricedExistingIds(ids);
    const snaps = events.map((event, index) => pricedExisting.has(ids[index]) ? null : this.snapshotFor(event));
    let inserted = 0;
    let updated = 0;
    const insertedIndexes: number[] = [];
    const seenInBatch = new Set<string>();
    this.db.run('BEGIN');
    try {
      for (const [index, event] of events.entries()) {
        this.upsertOne(ids[index], event, snaps[index], pricedExisting.has(ids[index]));
        if (seenInBatch.has(ids[index])) continue;       // 批内重复（同一行出现两次）⇒ 不算新增
        seenInBatch.add(ids[index]);
        if (existing.has(ids[index])) updated++; else { inserted++; insertedIndexes.push(index); }
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    if ((inserted || updated) && this.deferDepth === 0) await this.persist();
    return { inserted, updated, duplicates: events.length - inserted, insertedIndexes };
  }

  /**
   * 导入用：按**给定的主键 id** 入账（幂等——同 id 已存在则跳过）。
   * 导出/导入必须保住原 id，否则同一批数据会被当成新数据重复入账（见 core/ledger-portability.ts）。
   */
  async insertExportedEvents(rows: Array<{ id: string; event: CallEvent; snapshot?: PricingSnapshot | null }>): Promise<{ inserted: number; duplicates: number }> {
    let inserted = 0;
    this.db.run('BEGIN');
    try {
      for (const { id, event, snapshot } of rows) {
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
            snapshot ? snapshot.amount : (event.costAmount ?? null),
            snapshot ? snapshot.currency : (event.costCurrency ?? null),
            snapshot ? snapshot.basis : (event.costBasis ?? null),
            this.keepRawPayload ? (event.rawPayload ?? null) : null,
            event.dedupeKey ?? null, event.stableKey ?? null,
            snapshot ? snapshot.ruleId : null, snapshot ? snapshot.priceVersion : null, snapshot ? snapshot.pricedAt : null,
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
   * 账本里**缺 dedupe_key / stable_key 的行数**（2026-12-28）。
   * 这些行是「key 列加入之前」入库的老行：它们的主键含当时的 dedupeKey ⇒ 凭导出的列算不出来。
   * 导出方据此在 manifest 里声明「本文件可能含算不出主键的老行」，导入方才对这些行信任导出的 id
   * （否则换机/重装时整段历史会被当坏行丢掉）。
   */
  countRowsWithoutKeys(): number {
    const result = this.db.exec(
      'SELECT COUNT(*) FROM events WHERE (dedupe_key IS NULL OR dedupe_key = \'\') AND (stable_key IS NULL OR stable_key = \'\')',
    );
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
    return rows;
  }

  /** 失败明细（ok=0；time 窗口内新到旧）。 */
  failures(days = 7, limit = 200): EventRow[] {
    return this.events({ days, status: 'failed', limit });
  }

  /** 初始化向导取价用：全量事件按 upstream+model 聚合（P1-6）。
   *  旧实现用 events({days:0, limit:1000}) 只取最近 1000 条 ⇒ 老模型/早期事件全丢；
   *  这里 SQL GROUP BY 扫全表，不把几十万行载入内存。 */
  pricingInitSummary(): Array<{ upstream: string; model: string; software?: string; calls: number; tokens: number; cost: number }> {
    const result = this.db.exec(
      `SELECT upstream, model, MIN(software) AS software, COUNT(*) AS calls,
              COALESCE(SUM(COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0)), 0) AS tokens,
              COALESCE(SUM(COALESCE(cost_amount, 0)), 0) AS cost
       FROM events GROUP BY upstream, model`,
    );
    const rows: Array<{ upstream: string; model: string; software?: string; calls: number; tokens: number; cost: number }> = [];
    for (const table of result) for (const row of table.values) {
      rows.push({
        upstream: String(row[0] ?? ''), model: String(row[1] ?? ''),
        ...(row[2] === null || row[2] === undefined ? {} : { software: String(row[2]) }),
        calls: Number(row[3] ?? 0), tokens: Number(row[4] ?? 0), cost: Number(row[5] ?? 0),
      });
    }
    return rows;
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
    return rows;
  }

  /**
   * 重算历史成本（预览 / 执行共用）：按当前费率表、以**事件时间**重新匹配规则并算出快照。
   * - 规则没变、且已定过价的行不算变化（幂等：重复点重算不会反复写库）；
   * - 改价 / 新增 / 删除规则只影响之后入库的事件；要改历史必须显式走这里；
   * - 老行（从未定价，cost_priced_at 为 NULL）即使算出来仍是缺价目，也会补上定价时刻 ⇒ 之后不再被重复计算。
   */
  private computeRecalc(filter: EventFilter, chain: PricingStrategy[]): { summary: PricingRecalcSummary; updates: Array<{ id: string; snap: PricingSnapshot }> } {
    const rows = this.windowRows(filter);
    const doc = this.pricing;
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    const updates: Array<{ id: string; snap: PricingSnapshot }> = [];
    let missing = 0;
    for (const row of rows) {
      if (row.cost_amount !== null) {
        const key = row.cost_currency || 'unknown';
        before[key] = (before[key] ?? 0) + row.cost_amount;
      }
      // 上游上报的成本（reported）是原值：重算不动它（前后合计里原样计入）
      if (row.cost_basis === 'reported') {
        const key = row.cost_currency || 'unknown';
        after[key] = (after[key] ?? 0) + (row.cost_amount ?? 0);
        continue;
      }
      if (!doc) continue;
      const snap = this.priceSnapshot(row, doc, chain);
      if (snap.amount !== null) {
        const key = snap.currency || 'unknown';
        after[key] = (after[key] ?? 0) + snap.amount;
      } else missing++;
      // 价目版本号只是快照的元数据：版本号变了但算出来的成本没变 ⇒ 不算变化（否则每存一次费率表预览都显示「全部要更新」）
      const differs = row.cost_amount !== snap.amount || row.cost_currency !== snap.currency || row.cost_basis !== snap.basis
        || row.cost_rule_id !== snap.ruleId || row.cost_priced_at === null;
      if (differs) updates.push({ id: row.id, snap });
    }
    return { summary: { scanned: rows.length, changed: updates.length, missing, before, after }, updates };
  }

  /** 重算预览：只算不写（告诉用户多少条会变、各币种前后合计差多少）。 */
  previewPricingRecalc(filter: EventFilter = {}, chain: PricingStrategy[] = DEFAULT_STRATEGY_CHAIN): PricingRecalcSummary {
    return this.computeRecalc(filter, chain).summary;
  }

  /** 执行重算：单事务批量 UPDATE，最后落盘一次；返回与预览同口径的统计。 */
  async recalcPricing(filter: EventFilter = {}, chain: PricingStrategy[] = DEFAULT_STRATEGY_CHAIN): Promise<PricingRecalcSummary> {
    const { summary, updates } = this.computeRecalc(filter, chain);
    if (!updates.length) return summary;
    this.db.run('BEGIN');
    try {
      for (const { id, snap } of updates) {
        this.db.run(
          'UPDATE events SET cost_amount = ?, cost_currency = ?, cost_basis = ?, cost_rule_id = ?, cost_price_version = ?, cost_priced_at = ? WHERE id = ?',
          [snap.amount, snap.currency, snap.basis, snap.ruleId, snap.priceVersion, snap.pricedAt, id],
        );
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    await this.persist();
    return summary;
  }

  /** 总账聚合：总量 + 按日/渠道/模型/接出方/来源/会话多维（兼容 summary(days) 旧调用）。 */
  summary(options: number | SummaryOptions = 7): Summary {
    const opts: SummaryOptions = typeof options === 'number' ? { days: options } : options;
    const cacheMode = opts.cacheMode === 'cached-only' ? 'cached-only' : 'all';
    const rows = this.windowRows(opts);
    const from = isDateTimeString(opts.from) ? opts.from.slice(0, 10) : isDayString(opts.from) ? opts.from
      : opts.days && opts.days > 0 ? localDay(cutoffISO(opts.days)) : null;
    const to = isDateTimeString(opts.to) ? opts.to.slice(0, 10) : isDayString(opts.to) ? opts.to
      : localDay(new Date().toISOString());
    const byDay = groupBy(rows, r => localDay(r.time), opts.breakdownBySource === true, cacheMode);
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
      ...aggregate(rows, false, cacheMode),
      byDay,
      byUpstream: groupBy(rows, r => r.upstream, false, cacheMode),
      byModel: groupBy(rows, r => r.model, false, cacheMode),
      bySoftware: groupBy(rows, r => normalizeSoftware(r.software, r.upstream, r.source), false, cacheMode),
      bySource: groupBy(rows, r => r.source, false, cacheMode),
      bySession: groupBy(rows, r => r.session_id ?? '', false, cacheMode),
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

  // ── 采集历史（ingest_runs / ingest_run_sources）──────────────────────
  /** 写入一次采集记录（run + 逐来源明细，一次事务、一次落盘）。 */
  async recordIngestRun(input: {
    id: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    triggerType: IngestTriggerType;
    triggerSource?: string | null;
    ok: boolean;
    error?: string | null;
    sourceCount: number;
    inserted: number;
    duplicates: number;
    badLines: number;
    failed: number;
    ledgerTotal: number | null;
    sources: Array<{
      id: string; label: string; kind: IngestRunSourceRow['kind'];
      status: IngestSourceStatus; inserted: number; rows: number; skipped: boolean; error?: string | null;
    }>;
  }): Promise<void> {
    const createdAt = new Date().toISOString();
    this.db.run('BEGIN');
    try {
      this.db.run(
        `INSERT OR REPLACE INTO ingest_runs
           (id, started_at, finished_at, duration_ms, trigger_type, trigger_source, ok, error,
            source_count, inserted, duplicates, bad_lines, failed, ledger_total, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.id, input.startedAt, input.finishedAt, input.durationMs, input.triggerType,
          input.triggerSource ?? null, input.ok ? 1 : 0, input.error ?? null,
          input.sourceCount, input.inserted, input.duplicates, input.badLines, input.failed,
          input.ledgerTotal, createdAt,
        ],
      );
      for (const one of input.sources) {
        this.db.run(
          `INSERT INTO ingest_run_sources
             (run_id, source_id, label, kind, status, inserted, rows, skipped, error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            input.id, one.id, one.label, one.kind, one.status, one.inserted, one.rows,
            one.skipped ? 1 : 0, one.error ?? null, createdAt,
          ],
        );
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    await this.persist();
  }

  /** 采集历史列表（分页 + 筛选；不含逐来源明细）。 */
  ingestRuns(filter: IngestHistoryFilter = {}): { rows: IngestRunRow[]; total: number } {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.triggerType && filter.triggerType !== 'all') {
      conditions.push('trigger_type = ?');
      params.push(filter.triggerType);
    }
    if (filter.status && filter.status !== 'all') {
      if (filter.status === 'changed') conditions.push('inserted > 0');
      else if (filter.status === 'failed') conditions.push('failed > 0');
      else if (filter.status === 'unchanged') conditions.push('inserted = 0 AND failed = 0');
    }
    if (filter.from) { conditions.push('started_at >= ?'); params.push(filter.from); }
    if (filter.to) { conditions.push('started_at <= ?'); params.push(filter.to); }
    if (filter.search) {
      conditions.push(`EXISTS (SELECT 1 FROM ingest_run_sources s WHERE s.run_id = ingest_runs.id AND (s.label LIKE ? OR s.source_id LIKE ?))`);
      params.push(`%${filter.search}%`, `%${filter.search}%`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const totalRes = this.db.exec(`SELECT COUNT(*) FROM ingest_runs ${where}`, params);
    const total = Number(totalRes[0]?.values?.[0]?.[0] ?? 0);
    const limit = Math.min(Math.max(filter.limit ?? 20, 1), 200);
    const offset = Math.max(filter.offset ?? 0, 0);
    const result = this.db.exec(
      `SELECT id, started_at, finished_at, duration_ms, trigger_type, trigger_source, ok, error,
              source_count, inserted, duplicates, bad_lines, failed, ledger_total, created_at
       FROM ingest_runs ${where} ORDER BY started_at DESC, rowid DESC LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const rows: IngestRunRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toIngestRunRow(row));
    return { rows, total };
  }

  /** 单次采集的逐来源明细（run_id 升序）。 */
  ingestRunSources(runId: string): IngestRunSourceRow[] {
    const result = this.db.exec(
      `SELECT id, run_id, source_id, label, kind, status, inserted, rows, skipped, error, created_at
       FROM ingest_run_sources WHERE run_id = ? ORDER BY id ASC`,
      [runId],
    );
    const rows: IngestRunSourceRow[] = [];
    for (const table of result) for (const row of table.values) rows.push(toIngestRunSourceRow(row));
    return rows;
  }

  /** 取一次采集的完整记录（含明细）；不存在返回 null。 */
  ingestRun(id: string): IngestRunWithSources | null {
    const result = this.db.exec(
      `SELECT id, started_at, finished_at, duration_ms, trigger_type, trigger_source, ok, error,
              source_count, inserted, duplicates, bad_lines, failed, ledger_total, created_at
       FROM ingest_runs WHERE id = ?`,
      [id],
    );
    const row = result[0]?.values?.[0];
    if (!row) return null;
    return { ...toIngestRunRow(row), sources: this.ingestRunSources(id) };
  }

  /** 清理 N 天前的采集历史（含明细）；返回删除的 run 条数。 */
  async pruneIngestRuns(beforeISO: string): Promise<number> {
    const idsRes = this.db.exec('SELECT id FROM ingest_runs WHERE started_at < ?', [beforeISO]);
    const ids = (idsRes[0]?.values ?? []).map(row => String(row[0]));
    if (!ids.length) return 0;
    // 分批删除：SQLite 绑定变量有上限（本机 sql.js 实测 40000 个即报 too many SQL variables）；
    // 自动采集历史在活跃使用下一个月可攒上万条，一次性 IN (...) 会让清理整批失败。
    const CHUNK = 500;
    this.db.run('BEGIN');
    try {
      for (let i = 0; i < ids.length; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        const placeholders = part.map(() => '?').join(',');
        this.db.run(`DELETE FROM ingest_run_sources WHERE run_id IN (${placeholders})`, part);
        this.db.run(`DELETE FROM ingest_runs WHERE id IN (${placeholders})`, part);
      }
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
    await this.persist();
    return ids.length;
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

  /** 剔除指定来源里「零 token」的历史行（适配器修复后清理旧口径留下的脏数据）。 */
  async purgeZeroTokenRows(sources: string[]): Promise<number> {
    if (!sources.length) return 0;
    const placeholders = sources.map(() => '?').join(',');
    this.db.run(
      `DELETE FROM events WHERE source IN (${placeholders}) AND COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0) + COALESCE(tokens_cache_read, 0) + COALESCE(tokens_cache_write, 0) <= 0`,
      sources,
    );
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
   * 回填指定来源里 model='unknown' 的历史行（适配器修复后把模型名补回来）。
   * 用途（2026-12-30）：Trae 适配器最初写死 `model:'unknown'`（token_usage 行没有模型字段，
   * 模型名在另一个 `model_config` 事件里）⇒ 修复前采的 110 条全记成 unknown。
   * 只改 model 列，不动其它字段；返回实际更新的行数。
   */
  async backfillModel(source: string, model: string): Promise<number> {
    this.db.run("UPDATE events SET model = ? WHERE source = ? AND (model IS NULL OR model = '' OR model = 'unknown')", [model, source]);
    const updated = this.db.getRowsModified();
    if (updated) await this.persist();
    return updated;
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
   * 一次性迁移（2026-12-28）：**清空** 'lingxi' 的全部历史行。
   * 背景：原先一个适配器同时读 WPS 灵犀（%APPDATA%\WPS 灵犀\...\rollout.jsonl）与
   * 商汤小浣熊（~/.office-raccoon/agent/log/sessions\*.jsonl），两者被并成来源「lingxi」一行。
   * 2026-12-28 拆成两个来源：小浣熊由独立适配器 xiaohuanxiong 负责（读现役目录 agent/sessions/<hash>/session.jsonl）。
   *
   * 为什么是「全清」而不是「只删小浣熊那些」：原来区分两家的判据是 raw_payload 里的
   * `box-agent-session-trace` 标记，而**本轮把 keepRawPayload 默认改成了 false** ⇒ 老库里
   * 有一批行 raw_payload 已经是 NULL（生产库实测 496 行）⇒ 按标记删会**漏删** ⇒ 那些行会留在
   * 'lingxi' 里、同时又被新适配器重采一遍 ⇒ 同一次调用算两遍。
   * 源文件都还在本机（WPS 的 rollout.jsonl / 小浣熊的 agent/sessions）⇒ 全清后下一轮按新适配器重采，
   * 旧行已删 ⇒ 不会重复。
   */
  async purgeLingxiRows(): Promise<number> {
    this.db.run(`DELETE FROM events WHERE source = 'lingxi'`);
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
    // 幂等键含时间：同一余额在不同时刻各记一条（余额 100→80→100 时第二次 100 不再被当重复丢弃）
    const id = crypto.createHash('sha256').update(`${input.software}|${input.provider}|${input.balance}|${input.unit}|${input.source}|${time}`).digest('hex');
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

  /** 全部积分快照（按时间新到旧，不去重；导出用）。 */
  allCreditSnapshots(): CreditSnapshotRow[] {
    const result = this.db.exec('SELECT id, time, software, provider, balance, unit, source, note FROM credit_snapshots ORDER BY time DESC');
    const rows: CreditSnapshotRow[] = [];
    for (const table of result) for (const row of table.values) {
      rows.push({
        id: String(row[0]), time: String(row[1]), software: String(row[2]), provider: String(row[3]),
        balance: Number(row[4]), unit: String(row[5]), source: String(row[6]) as CreditSnapshotInput['source'],
        note: row[7] === null ? null : String(row[7]),
      });
    }
    return rows;
  }

  /** 积分变动明细（新到旧，默认 200 条；limit=0 表示全部，导出用）。 */
  creditEvents(limit = 200): CreditEventRow[] {
    const lim = limit <= 0 ? '' : ` LIMIT ${Math.min(Math.max(limit, 1), 1000)}`;
    const result = this.db.exec(
      `SELECT id, time, software, provider, delta, reason, ref_event_id, basis FROM credit_events ORDER BY time DESC${lim}`,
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
    if (this.deferDepth > 0) return;           // 延迟落盘期间不写盘（由 flushPersist 统一写一次）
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
