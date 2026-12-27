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
  cacheTokens: number;
  cacheHitRate: number | null;
  bySource?: Array<{ key: string; calls: number; tokensIn: number; tokensOut: number; costTotal: number }>;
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
  cacheTokens: number;
  cacheHitRate: number | null;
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
  timePrecision: 'day' | 'minute';
  followCurrentTime: boolean;
  ingestIntervalSec: 15 | 60 | 300;
  showLatency: boolean;
  colorSlots: Record<string, number | string>;
  calendarFollowWindow: boolean;
  calendarIntensityMetric: 'tokens' | 'calls' | 'cost';
  sourceSort: 'calls' | 'name';
  sourceRailWidth: number;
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
  settingsSave: (patch: Partial<Pick<SettingsView, 'retentionDays' | 'defaultPricingMode' | 'sourceNavLayout' | 'priceUnit' | 'timePrecision' | 'followCurrentTime' | 'ingestIntervalSec' | 'showLatency' | 'colorSlots' | 'calendarFollowWindow' | 'calendarIntensityMetric' | 'sourceSort' | 'sourceRailWidth'>>) => Promise<SettingsView & { cleanup?: CleanupView }>;
  cleanupPreview: (retentionDays?: number) => Promise<CleanupPreviewView>;
  cleanup: () => Promise<CleanupView>;
  themeGet: () => Promise<'system' | 'light' | 'dark'>;
  setTheme: (choice: 'system' | 'light' | 'dark') => Promise<{ ok: boolean }>;
  onNativeThemeChanged: (listener: (dark: boolean) => void) => () => void;
  bridgeLedger: () => Promise<BridgeLedgerView>;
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
};

/** 展示辅助：百分比 / token 数 / 延迟 / 金额。 */
export function fmtPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function fmtTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function fmtInt(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

export function fmtLatency(value: number | null): string {
  return value === null ? '—' : `${value}ms`;
}

export function fmtTime(iso: string): string {
  // 本地时间显示（账本按日本地聚合，明细页必须同口径）
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function fmtCost(amount: number | null, currency?: string | null): string {
  if (amount === null) return '—';
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : currency === 'points' ? '' : `${currency ?? ''} `;
  return `${symbol}${amount.toFixed(amount < 1 ? 4 : 2)}`;
}
