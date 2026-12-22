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
}

export interface SummaryView {
  windowDays: number;
  calls: number;
  okCalls: number;
  successRate: number;
  tokensIn: number;
  tokensOut: number;
  missingTokens: number;
  p50: number | null;
  p95: number | null;
  byDay: DimAggregateView[];
  byUpstream: DimAggregateView[];
  byModel: DimAggregateView[];
  bySoftware: DimAggregateView[];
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
}

export interface StatsView {
  events: number;
  firstTime: string | null;
  lastTime: string | null;
  upstreams: string[];
  softwares: string[];
  dataDir: string;
  inboundDir: string;
}

export interface EventFilterView {
  days: number;
  upstream?: string;
  software?: string;
  status: 'all' | 'ok' | 'failed';
  limit?: number;
}

export interface SettingsView {
  retentionDays: number;
  bounds: { default: number; min: number; max: number };
  lastCleanup: { at: string; removedEvents: number } | null;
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
  summary: (days: number) => Promise<SummaryView>;
  events: (filter: EventFilterView) => Promise<EventRowView[]>;
  failures: (days: number) => Promise<EventRowView[]>;
  stats: () => Promise<StatsView>;
  settingsGet: () => Promise<SettingsView>;
  settingsSave: (patch: { retentionDays: number }) => Promise<SettingsView & { cleanup?: CleanupView }>;
  cleanupPreview: (retentionDays?: number) => Promise<CleanupPreviewView>;
  cleanup: () => Promise<CleanupView>;
  themeGet: () => Promise<'system' | 'light' | 'dark'>;
  setTheme: (choice: 'system' | 'light' | 'dark') => Promise<{ ok: boolean }>;
  onNativeThemeChanged: (listener: (dark: boolean) => void) => () => void;
  bridgeLedger: () => Promise<BridgeLedgerView>;
} }).molens;

export const molensApi = {
  ingest: () => bridge.ingest(),
  summary: (days: number) => bridge.summary(days),
  events: (filter: EventFilterView) => bridge.events(clean(filter)),
  failures: (days: number) => bridge.failures(days),
  stats: () => bridge.stats(),
  settingsGet: () => bridge.settingsGet(),
  settingsSave: (patch: { retentionDays: number }) => bridge.settingsSave(clean(patch)),
  cleanupPreview: (retentionDays?: number) => bridge.cleanupPreview(retentionDays),
  cleanup: () => bridge.cleanup(),
  themeGet: () => bridge.themeGet(),
  setTheme: (choice: 'system' | 'light' | 'dark') => bridge.setTheme(choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => bridge.onNativeThemeChanged(listener),
  bridgeLedger: () => bridge.bridgeLedger(),
};

/** 展示辅助：百分比 / token 数 / 延迟。 */
export function fmtPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function fmtTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function fmtLatency(value: number | null): string {
  return value === null ? '—' : `${value}ms`;
}

export function fmtTime(iso: string): string {
  // 本地时间显示（此前切 UTC ISO 串，东八区差 8 小时——账本按日本地聚合，明细页必须同口径）
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}
