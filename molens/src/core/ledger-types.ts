// 账本对外**类型契约**：行结构、筛选条件、汇总/多维聚合、健康快照、积分账本入参与行。
// 从 ledger.ts 拆出（类型与实现分离）：调用方只关心契约时不必读 Ledger 实现；
// ledger.ts 统一 `export type *` 再导出，既有 `from './ledger.ts'` 的导入保持不变。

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
  /** 幂等键（适配器上报，决定 eventIdOf 的哈希）；无则 NULL。 */
  dedupe_key: string | null;
  /** 稳定行键（来源自己的行身份，优先于 dedupeKey）；无则 NULL。 */
  stable_key: string | null;
  /** 成本快照：命中的规则身份（ruleIdOf）；NULL = 未命中规则 / 上游上报成本 / 从未定价。 */
  cost_rule_id: string | null;
  /** 成本快照：计算时 pricing.json 的版本（vN）。 */
  cost_price_version: string | null;
  /** 成本快照：定价时刻（ISO）；NULL = 从未定价（老行 / 未注入费率表时入库）。 */
  cost_priced_at: string | null;
}

/** 成本快照（入库即定价：算过一次就定下来，改价 / 过期只影响之后入库的事件）。 */
export interface PricingSnapshot {
  amount: number | null;
  currency: string | null;
  basis: string | null;
  ruleId: string | null;
  priceVersion: string | null;
  pricedAt: string | null;
}

/** 重算历史成本的结果（预览与执行同一口径）。 */
export interface PricingRecalcSummary {
  scanned: number;
  changed: number;
  /** 重算后仍缺成本（没命中任何规则）的行数。 */
  missing: number;
  before: Record<string, number>;
  after: Record<string, number>;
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
  /** 缓存命中率口径：all=全部来源 / cached-only=仅上报过缓存的来源（默认 all）。 */
  cacheMode?: 'all' | 'cached-only';
}

export interface SourceBreakdown {
  key: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costTotal: number;
  /** 按币种分别合计（不同币种不相加）。 */
  costByCurrency: Record<string, number>;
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
  /** 含缓存输入总量（按各来源缓存口径换算：exclusive 源 = tokensIn + 缓存，inclusive 源 = max(tokensIn, 缓存)）。 */
  inputWithCache: number;
  /** 缓存读+写 token 合计（仅含缓存字段的来源有值）。 */
  cacheTokens: number;
  /** 缓存命中率 = cacheTokens / inputWithCache（按来源缓存口径，分母为 0 返回 null）。 */
  cacheHitRate: number | null;
  /** 缓存命中率·全部来源口径（未上报缓存的来源按命中 0 计入分母）。 */
  cacheHitRateAll: number | null;
  /** 缓存命中率·仅上报缓存的来源口径（未上报的来源不参与）。 */
  cacheHitRateCached: number | null;
  /** cached-only 口径的含缓存输入（分子分母配套，只给命中率用）。 */
  inputWithCacheCached: number;
  /** cached-only 口径的缓存读+写合计。 */
  cacheTokensCached: number;
  /** 上报过缓存字段（读或写至少一列非 null）的事件数。 */
  cacheReportedRows: number;
  /** 当前生效的缓存命中率口径。 */
  cacheMode: 'all' | 'cached-only';
  /** 成本按币种分别合计（CNY / USD / points …），不同币种绝不相加。 */
  costByCurrency: Record<string, number>;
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
  inputWithCache: number;
  cacheTokens: number;
  cacheHitRate: number | null;
  cacheHitRateAll: number | null;
  cacheHitRateCached: number | null;
  inputWithCacheCached: number;
  cacheTokensCached: number;
  cacheReportedRows: number;
  cacheMode: 'all' | 'cached-only';
  costByCurrency: Record<string, number>;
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

/** 采集历史：一次采集（手动全部 / 手动单采 / 自动）。 */
export type IngestTriggerType = 'manual-all' | 'manual-one' | 'auto';

export interface IngestRunRow {
  id: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  trigger_type: IngestTriggerType;
  trigger_source: string | null;
  ok: number;
  error: string | null;
  source_count: number;
  inserted: number;
  duplicates: number;
  bad_lines: number;
  failed: number;
  ledger_total: number | null;
  created_at: string;
}

/** 采集历史：某个来源在这一次采集里的结果。 */
export type IngestSourceStatus = 'changed' | 'unchanged' | 'failed';

export interface IngestRunSourceRow {
  id: number;
  run_id: string;
  source_id: string;
  label: string;
  kind: 'bridge' | 'mofang' | 'dsh' | 'custom' | 'adapter';
  status: IngestSourceStatus;
  inserted: number;
  rows: number;
  skipped: number;
  error: string | null;
  created_at: string;
}

export interface IngestRunWithSources extends IngestRunRow {
  sources: IngestRunSourceRow[];
}

/** 采集历史查询条件（分页 + 筛选）。 */
export interface IngestHistoryFilter {
  triggerType?: IngestTriggerType | 'all';
  status?: 'all' | 'changed' | 'failed' | 'unchanged';
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}
