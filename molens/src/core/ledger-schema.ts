// ledger.db 的**存储契约**：建表 DDL、扩展列迁移清单、列清单与「行 → EventRow」映射。
// 从 ledger.ts 拆出：改表结构只动这一处；聚合查询走 summaryColumnList()（不读 raw_payload），
// 明细查询走 columnList()，两者同序同形（列位不变，行结构照旧）。

import type { EventRow } from './ledger-types.ts';

/** 建表 DDL：events 主表 + 各索引 + 积分快照/变动两表（新库初始化与老库补表共用）。 */
export const DDL = `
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
-- 按软件/来源过滤是界面的常用动作（表格按来源切换、按软件看账）⇒ 补这两个索引，
-- 免得「时间窗口内全表扫一遍再过滤」。复合索引让「某软件的某段时间」直接走索引。
CREATE INDEX IF NOT EXISTS idx_events_software ON events(software);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source);
CREATE INDEX IF NOT EXISTS idx_events_software_time ON events(software, time);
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
-- 账本元数据（ledger_id 等）：账本身份随库走，源指纹靠它判断「还是不是同一个账本」
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 采集历史：一次采集 = ingest_runs 一行 + 逐来源 ingest_run_sources 一行。
-- 手动全部 / 手动单采 / 自动采集都记（自动只在有新增或失败时记，避免 15 秒一轮的无变化噪声）。
CREATE TABLE IF NOT EXISTS ingest_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_source TEXT,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  source_count INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  duplicates INTEGER NOT NULL DEFAULT 0,
  bad_lines INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  ledger_total INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ingest_runs_started ON ingest_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_runs_trigger ON ingest_runs(trigger_type, started_at DESC);
CREATE TABLE IF NOT EXISTS ingest_run_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  label TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  inserted INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ingest_run_sources_run ON ingest_run_sources(run_id);
CREATE INDEX IF NOT EXISTS idx_ingest_run_sources_status ON ingest_run_sources(run_id, status);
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
  // 导出→导入要能复算主键：主键 = hash(列 + dedupeKey/stableKey)，不存下来就还原不出原 id
  ['dedupe_key', 'TEXT'],
  ['stable_key', 'TEXT'],
  // 成本快照（入库即定价）：命中规则身份 / 价目版本 / 定价时刻
  ['cost_rule_id', 'TEXT'],
  ['cost_price_version', 'TEXT'],
  ['cost_priced_at', 'TEXT'],
];

const EVENT_COLUMNS = 'id, software, model, upstream, tokens_in, tokens_out, latency_ms, ok, category, time, source';

/** 明细查询列清单，列序与 toEventRow 一一对应。 */
export function columnList(): string {
  return `${EVENT_COLUMNS}, ${EXTENSION_COLUMNS.map(([name]) => name).join(', ')}`;
}

/**
 * 聚合用的列清单：与 columnList() **同序同形**，但原始负载置 NULL。
 * 聚合/分位数/按日分组根本不用 raw_payload，读它等于把整库原始负载（本机实测 189MB）
 * 拖进内存——全量汇总 1,490ms 的元凶。置 NULL 后列位不变，行结构照旧。
 */
export function summaryColumnList(): string {
  return columnList().replace('raw_payload', 'NULL AS raw_payload');
}

/** 单行查询结果（按 columnList() 列序）→ EventRow。 */
export function toEventRow(row: unknown[]): EventRow {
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
    dedupe_key: txtOrNull(row[22]),
    stable_key: txtOrNull(row[23]),
    cost_rule_id: txtOrNull(row[24]),
    cost_price_version: txtOrNull(row[25]),
    cost_priced_at: txtOrNull(row[26]),
  };
}

/** 老账本缺哪些扩展列（migrate 用）：返回 [列名, 类型] 列表，按清单顺序 ALTER TABLE 补齐。 */
export function missingExtensionColumns(existing: Set<string>): Array<[string, string]> {
  return EXTENSION_COLUMNS.filter(([name]) => !existing.has(name));
}

/** 聚合用的空行骨架（health 快照只关心 token/latency/cost 几列，其余列置空占位）。 */
export function blankRow(): EventRow {
  return {
    id: '', software: '', model: '', upstream: '',
    tokens_in: null, tokens_out: null, latency_ms: null, ok: 0, category: null, time: '', source: '',
    http_status: null, error_text: null, tokens_cache_read: null, tokens_cache_write: null,
    tokens_reasoning: null, session_id: null, calls_reported: null,
    cost_amount: null, cost_currency: null, cost_basis: null, raw_payload: null,
    dedupe_key: null, stable_key: null,
    cost_rule_id: null, cost_price_version: null, cost_priced_at: null,
  };
}
