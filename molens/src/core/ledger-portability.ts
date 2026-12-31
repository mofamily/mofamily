// 账本导出 / 导入（P3-3）：换机、重装不丢历史数据。
//
// 格式：JSONL，首行 manifest，其后每行一条记录（type 区分事件/积分快照/积分变动）。
//   { "schema": "molens-ledger-export/v1", "exportedAt": "...", "counts": {...}, "options": {...} }
//   { "type": "event", "id": "<账本主键>", "software": "...", ... 22 列 ... }
//   { "type": "creditSnapshot", ... }
//   { "type": "creditEvent", ... }
//
// 幂等口径（设计文档 §15.3.3）：
//   账本主键 = eventIdOf(event) 的 hash，字段为 software|model|upstream|time|ok|category|
//   latencyMs|tokensIn|tokensOut。**time 是原始字符串**（适配器存什么就存什么，未必是规范 ISO），
//   而内核 normalizeCallEvent 会用 asISO() 改写 time ⇒ 导入若走 normalizeCallEvent，hash 会变、
//   同一批数据会被当成新数据重复入账。
//   所以：导入**不走** normalizeCallEvent，按表列直接映射；再校验「导出的 id === 按列还原后
//   算出的 id」，不一致的行按坏行跳过（账本自洽不被外部文件带偏）；一致则按原 id 入账，
//   ⇒ 重复导入天然幂等（新增 0）。
//
// 隐私（§15.3.5）：raw_payload 是未归一化的原始上报，可能含提示词/回复片段 ⇒ 导出**默认不含**。

import type { CallEvent } from '@mofamily/kernel';
import { eventIdOf, type EventRow } from './ledger.ts';
import type { PricingSnapshot } from './ledger-types.ts';

/** 账本导出文件 schema 标识（molens-ledger-export/v1）。 */
export const EXPORT_SCHEMA = 'molens-ledger-export/v1';

export interface ExportManifest {
  schema: string;
  exportedAt: string;
  app: string;
  appVersion: string;
  counts: { events: number; creditSnapshots: number; creditEvents: number };
  options: { includeRawPayload: boolean; days: number };
  /**
   * 本文件里**可能含「算不出主键的老行」**（2026-12-28 新增）。
   * 背景：dedupe_key / stable_key 两列是后来才加的，老库走 ALTER TABLE 补列 ⇒ 历史行这两列是 NULL，
   * 而它们的主键是「内容 hash + 当时的 dedupeKey」⇒ 凭导出的列**算不出**那个 id。
   * 导出方在写 manifest 时如实声明（账本里只要还有一行缺 key 就置 true），
   * 导入方据此对这些行**信任导出的 id**（而不是判成坏行丢掉）——否则换机/重装会静默丢整段历史。
   */
  mayContainLegacyIds?: boolean;
}

export interface ExportedEventRow {
  type: 'event';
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
  /** 幂等键（v1 新增的可选字段；老导出文件没有 ⇒ 导入按无 key 规则校验）。 */
  dedupe_key?: string | null;
  /** 稳定行键（同上，可选）。 */
  stable_key?: string | null;
  /** 成本快照（v1 新增的可选字段）：命中规则身份 / 价目版本 / 定价时刻。 */
  cost_rule_id?: string | null;
  cost_price_version?: string | null;
  cost_priced_at?: string | null;
}

export interface ExportedCreditSnapshot {
  type: 'creditSnapshot';
  id: string;
  time: string;
  software: string;
  provider: string;
  balance: number;
  unit: string;
  source: string;
  note: string | null;
}

export interface ExportedCreditEvent {
  type: 'creditEvent';
  id: string;
  time: string;
  software: string;
  provider: string;
  delta: number;
  reason: string;
  ref_event_id: string | null;
  basis: string | null;
}

export type ExportRecord = ExportedEventRow | ExportedCreditSnapshot | ExportedCreditEvent;

/** 账本行 → 导出行（raw_payload 可选剔除）。 */
export function toExportEventRow(row: EventRow, includeRawPayload: boolean): ExportedEventRow {
  return {
    type: 'event',
    id: row.id,
    software: row.software,
    model: row.model,
    upstream: row.upstream,
    tokens_in: row.tokens_in,
    tokens_out: row.tokens_out,
    latency_ms: row.latency_ms,
    ok: row.ok,
    category: row.category,
    time: row.time,
    source: row.source,
    http_status: row.http_status,
    error_text: row.error_text,
    tokens_cache_read: row.tokens_cache_read,
    tokens_cache_write: row.tokens_cache_write,
    tokens_reasoning: row.tokens_reasoning,
    session_id: row.session_id,
    calls_reported: row.calls_reported,
    cost_amount: row.cost_amount,
    cost_currency: row.cost_currency,
    cost_basis: row.cost_basis,
    raw_payload: includeRawPayload ? row.raw_payload : null,
    dedupe_key: row.dedupe_key ?? null,
    stable_key: row.stable_key ?? null,
    cost_rule_id: row.cost_rule_id ?? null,
    cost_price_version: row.cost_price_version ?? null,
    cost_priced_at: row.cost_priced_at ?? null,
  };
}

/** 积分快照行 → 导出记录。 */
export function toExportCreditSnapshot(row: {
  id: string; time: string; software: string; provider: string; balance: number;
  unit: string; source: string; note: string | null;
}): ExportedCreditSnapshot {
  return {
    type: 'creditSnapshot', id: row.id, time: row.time, software: row.software,
    provider: row.provider, balance: row.balance, unit: row.unit, source: row.source, note: row.note,
  };
}

/** 积分变动行 → 导出记录（refEventId → ref_event_id）。 */
export function toExportCreditEvent(row: {
  id: string; time: string; software: string; provider: string; delta: number;
  reason: string; refEventId: string | null; basis: string | null;
}): ExportedCreditEvent {
  return {
    type: 'creditEvent', id: row.id, time: row.time, software: row.software, provider: row.provider,
    delta: row.delta, reason: row.reason, ref_event_id: row.refEventId, basis: row.basis,
  };
}

/**
 * 导出行 → 事件（按表列直接映射，**不走 normalizeCallEvent**：保住 time 原字符串，否则 hash 会变）。
 * 返回 null = 坏行（缺关键字段）。
 */
export function eventFromExportRow(row: ExportedEventRow): CallEvent | null {
  if (typeof row?.software !== 'string' || !row.software) return null;
  if (typeof row?.model !== 'string' || !row.model) return null;
  if (typeof row?.upstream !== 'string' || !row.upstream) return null;
  if (typeof row?.time !== 'string' || !row.time) return null;
  return {
    software: row.software,
    model: row.model,
    upstream: row.upstream,
    tokensIn: numOrNull(row.tokens_in),
    tokensOut: numOrNull(row.tokens_out),
    latencyMs: numOrNull(row.latency_ms),
    ok: row.ok === 1,
    category: typeof row.category === 'string' ? row.category : null,
    time: row.time,
    source: typeof row.source === 'string' && row.source ? row.source : 'unknown',
    httpStatus: numOrNull(row.http_status),
    errorText: typeof row.error_text === 'string' ? row.error_text : null,
    tokensCacheRead: numOrNull(row.tokens_cache_read),
    tokensCacheWrite: numOrNull(row.tokens_cache_write),
    tokensReasoning: numOrNull(row.tokens_reasoning),
    sessionId: typeof row.session_id === 'string' ? row.session_id : null,
    callsReported: numOrNull(row.calls_reported),
    costAmount: numOrNull(row.cost_amount),
    costCurrency: typeof row.cost_currency === 'string' ? row.cost_currency : null,
    costBasis: row.cost_basis === 'reported' || row.cost_basis === 'priced' || row.cost_basis === 'estimated' ? row.cost_basis : null,
    rawPayload: typeof row.raw_payload === 'string' ? row.raw_payload : null,
    dedupeKey: typeof row.dedupe_key === 'string' && row.dedupe_key ? row.dedupe_key : undefined,
    stableKey: typeof row.stable_key === 'string' && row.stable_key ? row.stable_key : undefined,
    schema_version: 1,
  };
}

/**
 * 导入前的自洽校验：导出的 id 必须等于按列还原后算出的 id，否则这行不可信（按坏行跳过）。
 *
 *  例外（2026-12-28 修）：**升级前入库的老行没有 dedupe_key / stable_key**（那两列是后来才加的，
 *  老库走 ALTER TABLE 补列 ⇒ 全是 NULL）。这类行的主键是「内容 hash + 当时的 dedupeKey」，
 *  凭导出的列**算不出**那个 id ⇒ 拿重算值去判它「不自洽」＝ 把整段历史当坏行丢掉（导出→导入静默丢数据）。
 *
 *  怎么区分「老行」与「被篡改的行」：由**导出方**在 manifest 里声明（mayContainLegacyIds）
 *  —— 只有账本里真的还有缺 key 的行时才会声明；声明为真时，这些行信任导出的 id
 *  （导入按导出的 id 入账、不覆盖，天然幂等）。没声明时仍按内容哈希严格校验（老导出文件的行也能算出来）。
 */
export function exportedEventIsConsistent(row: ExportedEventRow, opts?: { trustLegacyIds?: boolean }): boolean {
  const event = eventFromExportRow(row);
  if (!event) return false;
  if (event.dedupeKey || event.stableKey) return eventIdOf(event) === row.id;   // 有 key ⇒ 严格复算
  if (eventIdOf(event) === row.id) return true;                              // 无 key 的内容哈希（老导出文件）⇒ 自洽
  return opts?.trustLegacyIds === true;                                      // 老库行：算不出原 id，信任导出 id
}

/** 导出行里的成本快照；老导出文件没有 `cost_priced_at` ⇒ null（导入后视为未定价，可走「重算历史成本」）。 */
export function snapshotFromExportRow(row: ExportedEventRow): PricingSnapshot | null {
  if (typeof row.cost_priced_at !== 'string' || !row.cost_priced_at) return null;
  return {
    amount: numOrNull(row.cost_amount),
    currency: typeof row.cost_currency === 'string' ? row.cost_currency : null,
    basis: typeof row.cost_basis === 'string' ? row.cost_basis : null,
    ruleId: typeof row.cost_rule_id === 'string' && row.cost_rule_id ? row.cost_rule_id : null,
    priceVersion: typeof row.cost_price_version === 'string' && row.cost_price_version ? row.cost_price_version : null,
    pricedAt: row.cost_priced_at,
  };
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 解析一行导出记录（坏 JSON / 未知 type 返回 null）。 */
export function parseExportRecord(line: string): ExportRecord | null {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.type === 'event') return parsed as unknown as ExportedEventRow;
    if (parsed.type === 'creditSnapshot') return parsed as unknown as ExportedCreditSnapshot;
    if (parsed.type === 'creditEvent') return parsed as unknown as ExportedCreditEvent;
    return null;
  } catch {
    return null;
  }
}

/** 解析 manifest 行（首行）。 */
export function parseExportManifest(line: string): ExportManifest | null {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schema !== EXPORT_SCHEMA) return null;
    return parsed as unknown as ExportManifest;
  } catch {
    return null;
  }
}
