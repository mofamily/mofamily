// renderer 共享：window.molens 类型化访问 + 展示层类型。
// 参数净化在 renderer 侧做——Vue reactive Proxy 在 contextBridge 边界会抛
// "An object could not be cloned"（家族实测坑）。

export interface EventRowView {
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

export interface DimAggregateView {
  key: string;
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
  bySource?: Array<{ key: string; calls: number; tokensIn: number; tokensOut: number; costTotal: number; costByCurrency?: Record<string, number> }>;
}

export interface SummaryView {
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
  byDay: DimAggregateView[];
  byUpstream: DimAggregateView[];
  byModel: DimAggregateView[];
  bySoftware: DimAggregateView[];
  bySource: DimAggregateView[];
  bySession: DimAggregateView[];
}

export interface SummaryFilterView {
  days?: number;
  from?: string;
  to?: string;
  upstream?: string;
  software?: string;
  model?: string;
  source?: string;
  status?: 'all' | 'ok' | 'failed';
  fillDays?: boolean;
  /** 按来源分解（byDay.bySource）——默认关闭，不增开销。 */
  breakdownBySource?: boolean;
  /** 缓存命中率口径：all=全部来源 / cached-only=仅上报过缓存的来源。 */
  cacheMode?: 'all' | 'cached-only';
}

/** 重算历史成本的结果（预览与执行同口径）：before / after 按币种分别合计。 */
export interface PricingRecalcSummaryView {
  scanned: number;
  changed: number;
  missing: number;
  before: Record<string, number>;
  after: Record<string, number>;
}

export interface IngestResultView {
  ok: boolean;
  files?: number;
  completeLines?: number;
  inserted?: number;
  duplicates?: number;
  badLines?: number;
  error?: string;
  mofang?: { ok: boolean; error?: string; emitted?: number; inserted?: number; rows?: number };
  dsh?: { ok: boolean; error?: string; emitted?: number; inserted?: number; rows?: number };
  custom?: { sources: number; inserted: number; duplicates: number; badLines: number; errors: Array<{ id: string; error: string }> };
  /** 逐来源采集报告（全部采集时由主进程生成）。 */
  report?: IngestReportView;
  /** 采集完成后账本里的事件总数。 */
  ledgerTotal?: number;
  /** 本次采集在采集历史里的 run id（用于「查看详情」跳转定位）。 */
  runId?: string | null;
}

export interface IngestReportSourceView {
  id: string;
  label: string;
  kind: 'bridge' | 'mofang' | 'dsh' | 'custom' | 'adapter';
  ok: boolean;
  inserted: number;
  rows: number;
  skipped: boolean;
  error?: string;
}

export interface IngestReportView {
  totalInserted: number;
  totalDuplicates: number;
  totalBadLines: number;
  sourceCount: number;
  failed: number;
  sources: IngestReportSourceView[];
}

/** 采集历史：一次采集（手动全部 / 手动单采 / 自动）。 */
export type IngestTriggerTypeView = 'manual-all' | 'manual-one' | 'auto';
export type IngestSourceStatusView = 'changed' | 'unchanged' | 'failed';

export interface IngestRunView {
  id: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  trigger_type: IngestTriggerTypeView;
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

export interface IngestRunSourceView {
  id: number;
  run_id: string;
  source_id: string;
  label: string;
  kind: 'bridge' | 'mofang' | 'dsh' | 'custom' | 'adapter';
  status: IngestSourceStatusView;
  inserted: number;
  rows: number;
  skipped: number;
  error: string | null;
  created_at: string;
}

export interface IngestRunWithSourcesView extends IngestRunView {
  sources: IngestRunSourceView[];
}

export interface IngestHistoryFilterView {
  triggerType?: IngestTriggerTypeView | 'all';
  status?: 'all' | 'changed' | 'failed' | 'unchanged';
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface IngestHistoryPageView {
  rows: IngestRunView[];
  total: number;
  limit: number;
  offset: number;
}

export interface StatsView {
  events: number;
  firstTime: string | null;
  lastTime: string | null;
  upstreams: string[];
  softwares: string[];
  sources: string[];
  dataDir: string;
  inboundDir: string;
}

export interface EventFilterView extends SummaryFilterView {
  days: number;
  status: 'all' | 'ok' | 'failed';
  limit?: number;
}

export interface PriceRuleView {
  upstream: string;
  model: string;
  software?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  currency: string;
  inputPer1K: number;
  outputPer1K: number;
  cacheReadPer1K?: number;
  cacheWritePer1K?: number;
  reasoningPer1K?: number;
  pointsPer1K?: number;
}

export interface PricingDocView {
  version: number;
  rules: PriceRuleView[];
}

export interface CreditSnapshotView {
  id: string;
  time: string;
  software: string;
  provider: string;
  balance: number;
  unit: string;
  source: 'manual' | 'adapter' | 'points-rule';
  note: string | null;
}

export interface CreditEventView {
  id: string;
  time: string;
  software: string;
  provider: string;
  delta: number;
  reason: 'grant' | 'consume' | 'reset';
  refEventId: string | null;
  basis: 'reported' | 'priced' | 'estimated' | null;
}

export interface CreditsView {
  snapshots: CreditSnapshotView[];
  events: CreditEventView[];
}

export interface CustomSourceView {
  id: string;
  label: string;
  format: 'jsonl' | 'json';
  path: string;
  mapping?: Record<string, string>;
  adapterId?: string;
  granularity: 'single' | 'daily' | 'delta';
  enabled: boolean;
}

export interface SourceDocView {
  version: number;
  custom: CustomSourceView[];
  enabledCandidates: string[];
}

export interface SourceView {
  id: string;
  label: string;
  kind: 'inbound' | 'adapter' | 'custom';
  /** agent 形态：CLI 命令行 / 桌面端应用 / Web 版。 */
  agentType?: 'cli' | 'desktop' | 'web';
  /** CLI 类 Agent 的启动命令（桌面端/Web/通路为 undefined）。 */
  startupCommand?: string;
  granularity: 'single' | 'daily' | 'delta';
  capabilities: string[];
  readOnly: true;
  enabled: boolean;
  paths: string[];
  note?: string;
  adapterImplemented?: boolean;
  noUsage?: boolean;
  usageKind?: 'exact' | 'estimated' | 'none';
}

export interface PricingTemplateView {
  schema: 'molens-pricing/v1';
  version: number;
  unit: 'per1K';
  currency: string;
  exportedAt?: string;
  scope: 'defaults' | 'user' | 'merged';
  rules: PriceRuleView[];
}

export interface ImportPreviewView {
  added: number;
  overwritten: number;
  skipped: number;
}

export interface PricingValidateView {
  ok: boolean;
  errors?: string[];
  doc?: PricingTemplateView;
  preview?: { skip: ImportPreviewView; overwrite: ImportPreviewView };
}

export interface PricingImportResultView {
  ok: boolean;
  errors?: string[];
  added?: number;
  overwritten?: number;
  skipped?: number;
  version?: number;
}

export interface IngestStatusView {
  at: string;
  ok: boolean;
  inserted: number;
  duplicates: number;
  badLines: number;
  error?: string;
  adapters?: Array<{ id: string; ok: boolean; inserted: number; rows: number }>;
}

export interface SettingsView {
  retentionDays: number;
  defaultPricingMode: 'builtin' | 'missing';
  sourceNavLayout: 'left' | 'top';
  priceUnit: 'per1K' | 'per1M';
  tokenNumberUnit: 'cn' | 'si';
  /** day=到日；minute=到时分秒（历史值名保留兼容）。 */
  timePrecision: 'day' | 'minute';
  followCurrentTime: boolean;
  ingestIntervalSec: 30 | 60 | 300;
  showLatency: boolean;
  colorSlots: Record<string, number | string>;
  calendarFollowWindow: boolean;
  calendarIntensityMetric: 'tokens' | 'calls' | 'cost';
  sourceSort: 'calls' | 'name';
  sourceRailWidth: number;
  /** 关闭窗口行为：tray=最小化到托盘继续后台采集（默认）/ quit=关窗即退出。 */
  closeBehavior: 'tray' | 'quit';
  uiScale: number;
  /** health 降级阈值（成功率低于此值标 degraded，默认 0.9）。 */
  healthDegradedThreshold: number;
  /** 是否在账本里保留原始负载（源文件原文，默认关——实测占账本 70%）。 */
  keepRawPayload: boolean;
  /** 首启引导是否已完成。 */
  onboarded: boolean;
  /** 成本展示币种：all=分币种并列 / CNY / USD / points。 */
  costCurrency: 'all' | 'CNY' | 'USD' | 'points';
  /** 采集历史自动清理开关（默认开）。 */
  ingestHistoryAutoClean: boolean;
  /** 采集历史保留天数（默认 30 天）。 */
  ingestHistoryRetentionDays: number;
  /** 缓存命中率口径：all=全部来源 / cached-only=仅上报过缓存的来源。 */
  cacheHitRateMode: 'all' | 'cached-only';
  /** Trae 临时缓存归档授权（默认 false）：同意后才启动归档器把临时缓存复制到 dataDir/trae-archive。 */
  traeArchiveConsent: boolean;
  bounds: { default: number; min: number; max: number };
  lastCleanup: { at: string; removedEvents: number } | null;
  lastIngest: IngestStatusView | null;
}

export interface PricingInitModel {
  upstream: string;
  model: string;
  calls: number;
  tokens: number;
  cost: number;
  suggested: PriceRuleView | null;
}

export interface PricingInitView {
  models: PricingInitModel[];
  snapshots: CreditSnapshotView[];
  mode: 'builtin' | 'missing';
}

export interface BridgeLedgerView {
  found: boolean;
  ledgerEnabled: boolean | null;
  path: string;
}

/** 通知条目（墨桥踩坑手册 U-13：关键事件要告知使用者，并且留历史可回看）。 */
export interface NotificationView {
  id: string;
  kind: 'ingest' | 'pricing' | 'system';
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  at: string;
  read: boolean;
  /** 合并次数：同一事件在合并窗口内累计发生了几次。 */
  count: number;
}
export interface NotificationPayloadView {
  list: NotificationView[];
  unread: number;
}

/** 采集进度（首启全量回填时给 UI 实时反馈）。 */
export interface IngestProgressView {
  phase: 'read' | 'insert' | 'done';
  done: number;
  total: number;
  source?: string;
  inserted: number;
  backfill: boolean;
}

export interface CleanupPreviewView {
  retentionDays: number;
  removedEvents: number;
  removedFiles: string[];
}

export interface CleanupView {
  ok: boolean;
  removedEvents?: number;
  removedFiles?: string[];
  skippedFiles?: string[];
  error?: string;
}

function clean<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const bridge = (window as unknown as { molens: {
  ingest: () => Promise<IngestResultView>;
  summary: (options: number | SummaryFilterView) => Promise<SummaryView>;
  events: (filter: EventFilterView) => Promise<EventRowView[]>;
  failures: (days: number) => Promise<EventRowView[]>;
  stats: () => Promise<StatsView>;
  pricingGet: () => Promise<PricingDocView>;
  pricingSave: (doc: PricingDocView) => Promise<PricingDocView>;
  pricingInit: () => Promise<PricingInitView>;
  pricingExport: (scope: 'defaults' | 'user' | 'merged') => Promise<PricingTemplateView>;
  pricingValidate: (jsonText: string) => Promise<PricingValidateView>;
  pricingImport: (input: { jsonText: string; strategy: 'skip' | 'overwrite' }) => Promise<PricingImportResultView>;
  /** 首次使用：一键导入墨镜自己的内置默认价目表（与「导入本地模板」同一条校验→预览→写入路径）。 */
  pricingImportDefaults: (input: { strategy: 'skip' | 'overwrite' }) => Promise<PricingImportResultView & { total?: number }>;
  /** 重算历史成本：预览（只算不写）与执行（按当前费率表、以事件时间重算）。 */
  pricingRecalcPreview: (days: number) => Promise<PricingRecalcSummaryView>;
  pricingRecalc: (days: number) => Promise<PricingRecalcSummaryView>;
  ingestStatus: () => Promise<IngestStatusView | null>;
  sourceStates: () => Promise<Record<string, { status: 'collecting' | 'collected' | 'failed'; at: string; inserted: number; error?: string }>>;
  ingestSource: (id: string) => Promise<{ ok: boolean; inserted?: number; duplicates?: number; rows?: number; status?: string; at?: string; error?: string }>;
  adaptersProbe: () => Promise<Array<{ id: string; label: string; found: boolean; paths: string[]; sampleKeys: string[]; verdict: string; note: string }>>;
  envPaths: () => Promise<{ home: string; appData: string; dataDir: string }>;
  creditsGet: () => Promise<CreditsView>;
  creditSnapshot: (input: Record<string, unknown>) => Promise<CreditSnapshotView>;
  creditEvent: (input: Record<string, unknown>) => Promise<CreditEventView>;
  sourcesGet: () => Promise<SourceDocView>;
  sourcesList: () => Promise<SourceView[]>;
  sourcesDiscover: () => Promise<Array<{ id: string; label: string; path: string }>>;
  sourcesDetailed: () => Promise<Array<{ id: string; label: string; paths: string[]; files: string[] }>>;
  sourcesSave: (doc: Record<string, unknown>) => Promise<SourceView[]>;
  settingsGet: () => Promise<SettingsView>;
  settingsSave: (patch: Partial<Pick<SettingsView, 'retentionDays' | 'defaultPricingMode' | 'sourceNavLayout' | 'priceUnit' | 'tokenNumberUnit' | 'timePrecision' | 'followCurrentTime' | 'ingestIntervalSec' | 'showLatency' | 'colorSlots' | 'calendarFollowWindow' | 'calendarIntensityMetric' | 'sourceSort' | 'sourceRailWidth' | 'closeBehavior' | 'uiScale' | 'healthDegradedThreshold' | 'keepRawPayload' | 'onboarded' | 'costCurrency' | 'cacheHitRateMode' | 'traeArchiveConsent'>>) => Promise<SettingsView & { cleanup?: CleanupView }>;
  cleanupPreview: (retentionDays?: number) => Promise<CleanupPreviewView>;
  cleanup: () => Promise<CleanupView>;
  themeGet: () => Promise<'system' | 'light' | 'dark'>;
  setTheme: (choice: 'system' | 'light' | 'dark') => Promise<{ ok: boolean }>;
  onNativeThemeChanged: (listener: (dark: boolean) => void) => () => void;
  bridgeLedger: () => Promise<BridgeLedgerView>;
  /** 账本导出（P3-3）：days=0 表示全部；includeRawPayload 默认 false（原始负载可能含提示词）；file 给了就直接写（脚本化用）。 */
  ledgerExport: (opts: { days: number; includeRawPayload?: boolean; file?: string }) => Promise<{ ok: boolean; canceled?: boolean; file?: string; count?: number; credits?: number; error?: string }>;
  ledgerImport: (opts?: { file?: string }) => Promise<{ ok: boolean; canceled?: boolean; added?: number; duplicates?: number; badLines?: number; credits?: number; file?: string; error?: string }>;
  onLedgerPortabilityProgress: (listener: (payload: { phase: 'export' | 'import'; done: number; total: number }) => void) => () => void;
  /** 采集进度（首启全量回填的实时反馈）：phase=read/insert/done，done/total=适配器进度，inserted=已入账条数。 */
  ingestProgressGet: () => Promise<IngestProgressView | null>;
  onIngestProgress: (listener: (payload: IngestProgressView) => void) => () => void;
  /** 账本原始负载占用（字节）与是否保留。 */
  ledgerRawUsage: () => Promise<{ bytes: number; keepRawPayload: boolean }>;
  /** 瘦身：清除已存的原始负载（先备份账本）。 */
  ledgerSlim: () => Promise<{ ok: boolean; freed?: number; changed?: number; backup?: string | null; error?: string }>;
  notificationsList: () => Promise<NotificationPayloadView>;
  notificationsRead: (id?: string) => Promise<NotificationPayloadView>;
  notificationsClear: () => Promise<NotificationPayloadView>;
  onNotificationsChanged: (listener: (payload: NotificationPayloadView) => void) => () => void;
  /** 采集历史列表（分页 + 筛选）。 */
  ingestHistory: (filter: IngestHistoryFilterView) => Promise<IngestHistoryPageView>;
  /** 单次采集详情（含逐来源明细）。 */
  ingestHistoryDetail: (id: string) => Promise<IngestRunWithSourcesView | null>;
  /** 清理采集历史：保留最近 days 天，返回删除的 run 条数。 */
  ingestHistoryClean: (days?: number) => Promise<{ ok: boolean; removed: number; days: number }>;
  /** 运行日志（主进程关键事件）：目录/今天的文件、最近 N 行、在资源管理器里打开日志目录。 */
  logsInfo: () => Promise<{ dir: string; file: string; bootAt: string; pid: number }>;
  logsRecent: (lines: number) => Promise<string>;
  logsOpen: () => Promise<{ ok: boolean; error?: string }>;
} }).molens;

export const molensApi = {
  ingest: () => bridge.ingest(),
  summary: (options: number | SummaryFilterView) => bridge.summary(clean(options)),
  events: (filter: EventFilterView) => bridge.events(clean(filter)),
  failures: (days: number) => bridge.failures(days),
  stats: () => bridge.stats(),
  pricingGet: () => bridge.pricingGet(),
  pricingSave: (doc: PricingDocView) => bridge.pricingSave(clean(doc)),
  pricingInit: () => bridge.pricingInit(),
  pricingExport: (scope: 'defaults' | 'user' | 'merged') => bridge.pricingExport(scope),
  pricingValidate: (jsonText: string) => bridge.pricingValidate(jsonText),
  pricingImport: (input: { jsonText: string; strategy: 'skip' | 'overwrite' }) => bridge.pricingImport(clean(input)),
  pricingImportDefaults: (input: { strategy: 'skip' | 'overwrite' }) => bridge.pricingImportDefaults(clean(input)),
  pricingRecalcPreview: (days: number) => bridge.pricingRecalcPreview(days),
  pricingRecalc: (days: number) => bridge.pricingRecalc(days),
  ingestStatus: () => bridge.ingestStatus(),
  sourceStates: () => bridge.sourceStates(),
  ingestSource: (id: string) => bridge.ingestSource(id),
  adaptersProbe: () => bridge.adaptersProbe(),
  envPaths: () => bridge.envPaths(),
  creditsGet: () => bridge.creditsGet(),
  creditSnapshot: (input: Record<string, unknown>) => bridge.creditSnapshot(clean(input)),
  creditEvent: (input: Record<string, unknown>) => bridge.creditEvent(clean(input)),
  sourcesGet: () => bridge.sourcesGet(),
  sourcesList: () => bridge.sourcesList(),
  sourcesDiscover: () => bridge.sourcesDiscover(),
  sourcesDetailed: () => bridge.sourcesDetailed(),
  sourcesSave: (doc: Record<string, unknown>) => bridge.sourcesSave(clean(doc)),
  settingsGet: () => bridge.settingsGet(),
  settingsSave: (patch: Parameters<typeof bridge.settingsSave>[0]) => bridge.settingsSave(clean(patch)),
  cleanupPreview: (retentionDays?: number) => bridge.cleanupPreview(retentionDays),
  cleanup: () => bridge.cleanup(),
  themeGet: () => bridge.themeGet(),
  setTheme: (choice: 'system' | 'light' | 'dark') => bridge.setTheme(choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => bridge.onNativeThemeChanged(listener),
  bridgeLedger: () => bridge.bridgeLedger(),
  ledgerExport: (opts: { days: number; includeRawPayload?: boolean }) => bridge.ledgerExport(clean(opts)),
  ledgerImport: (opts?: { file?: string }) => bridge.ledgerImport(opts ? clean(opts) : undefined),
  onLedgerPortabilityProgress: (listener: (payload: { phase: 'export' | 'import'; done: number; total: number }) => void) => bridge.onLedgerPortabilityProgress(listener),
  ingestProgressGet: () => bridge.ingestProgressGet(),
  onIngestProgress: (listener: (payload: IngestProgressView) => void) => bridge.onIngestProgress(listener),
  ledgerRawUsage: () => bridge.ledgerRawUsage(),
  ledgerSlim: () => bridge.ledgerSlim(),
  notificationsList: () => bridge.notificationsList(),
  notificationsRead: (id?: string) => bridge.notificationsRead(id),
  notificationsClear: () => bridge.notificationsClear(),
  onNotificationsChanged: (listener: (payload: NotificationPayloadView) => void) => bridge.onNotificationsChanged(listener),
  ingestHistory: (filter: IngestHistoryFilterView) => bridge.ingestHistory(clean(filter)),
  ingestHistoryDetail: (id: string) => bridge.ingestHistoryDetail(id),
  ingestHistoryClean: (days?: number) => bridge.ingestHistoryClean(days),
  logsInfo: () => bridge.logsInfo(),
  logsRecent: (lines: number) => bridge.logsRecent(lines),
  logsOpen: () => bridge.logsOpen(),
};

// 展示格式化（百分比 / token / 延迟 / 金额）已拆到 format.ts，这里再导出保持既有 import 不变。
export { fmtPercent, fmtTokens, fmtTokensCn, fmtTokensByUnit, fmtInt, fmtLatency, fmtTime, fmtCost, type TokenNumberUnit } from './format.ts';
