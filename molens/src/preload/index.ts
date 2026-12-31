// preload：contextBridge 暴露墨镜 API 给 renderer（contextIsolation 安全模型）。

import { contextBridge, ipcRenderer } from 'electron';

/** IPC 参数净化：对象（含 Vue reactive Proxy）→ 纯 JSON 结构；原始值原样。 */
function sanitize<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args.map(sanitize));

/** 通知条目（墨桥踩坑手册 U-13：关键事件必须告知使用者并留历史）。 */
export interface NotificationView {
  id: string;
  kind: 'ingest' | 'pricing' | 'system';
  level: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail: string;
  at: string;
  read: boolean;
  count: number;
}
export interface NotificationPayloadView {
  list: NotificationView[];
  unread: number;
}

const api = {
  ingest: () => invoke('molens:ingest'),
  summary: (options: unknown) => invoke('molens:summary', options),
  events: (filter: unknown) => invoke('molens:events', filter),
  failures: (days: number) => invoke('molens:failures', days),
  stats: () => invoke('molens:stats'),
  pricingGet: () => invoke('molens:pricing-get'),
  pricingSave: (doc: unknown) => invoke('molens:pricing-save', doc),
  pricingInit: () => invoke('molens:pricing-init'),
  pricingExport: (scope: unknown) => invoke('molens:pricing-export', scope),
  pricingValidate: (jsonText: unknown) => invoke('molens:pricing-validate', jsonText),
  pricingImport: (input: unknown) => invoke('molens:pricing-import', input),
  pricingImportDefaults: (input: unknown) => invoke('molens:pricing-import-defaults', input),
  pricingRecalcPreview: (days: number) => invoke('molens:pricing-recalc-preview', { days }),
  pricingRecalc: (days: number) => invoke('molens:pricing-recalc', { days }),
  ingestStatus: () => invoke('molens:ingest-status'),
  sourceStates: () => invoke('molens:source-states'),
  ingestSource: (id: string) => invoke('molens:ingest-source', id),
  adaptersProbe: () => invoke('molens:adapters-probe'),
  envPaths: () => invoke('molens:env-paths'),
  creditsGet: () => invoke('molens:credits-get'),
  creditSnapshot: (input: unknown) => invoke('molens:credit-snapshot', input),
  creditEvent: (input: unknown) => invoke('molens:credit-event', input),
  sourcesGet: () => invoke('molens:sources-get'),
  sourcesList: () => invoke('molens:sources-list'),
  sourcesDiscover: () => invoke('molens:sources-discover'),
  sourcesDetailed: () => invoke('molens:sources-detailed'),
  sourcesSave: (doc: unknown) => invoke('molens:sources-save', doc),
  settingsGet: () => invoke('molens:settings-get'),
  settingsSave: (patch: unknown) => invoke('molens:settings-save', patch),
  cleanupPreview: (retentionDays?: number) => invoke('molens:cleanup-preview', retentionDays),
  cleanup: () => invoke('molens:cleanup'),
  logsInfo: () => invoke('molens:logs-info'),
  logsRecent: (lines: number) => invoke('molens:logs-recent', lines),
  logsOpen: () => invoke('molens:logs-open'),
  themeGet: () => invoke('molens:theme-get'),
  setTheme: (choice: string) => invoke('molens:set-theme', choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: boolean) => listener(dark);
    ipcRenderer.on('molens:native-theme', handler);
    return () => ipcRenderer.removeListener('molens:native-theme', handler);
  },
  bridgeLedger: () => invoke('molens:bridge-ledger'),
  // ── 账本导出 / 导入（P3-3）──
  ledgerExport: (opts: { days: number; includeRawPayload?: boolean; file?: string }) => invoke('molens:ledger-export', opts),
  ledgerImport: (opts?: { file?: string }) => invoke('molens:ledger-import', opts),
  onLedgerPortabilityProgress: (listener: (payload: { phase: 'export' | 'import'; done: number; total: number }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { phase: 'export' | 'import'; done: number; total: number }) => listener(payload);
    ipcRenderer.on('molens:ledger-portability-progress', handler);
    return () => ipcRenderer.removeListener('molens:ledger-portability-progress', handler);
  },
  // ── 采集进度（首启全量回填的实时反馈）──
  ingestProgressGet: () => invoke('molens:ingest-progress-get'),
  onIngestProgress: (listener: (payload: { phase: 'read' | 'insert' | 'done'; done: number; total: number; source?: string; inserted: number; backfill: boolean }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { phase: 'read' | 'insert' | 'done'; done: number; total: number; source?: string; inserted: number; backfill: boolean }) => listener(payload);
    ipcRenderer.on('molens:ingest-progress', handler);
    return () => ipcRenderer.removeListener('molens:ingest-progress', handler);
  },
  // ── 账本瘦身（清除已存的原始负载）──
  ledgerRawUsage: () => invoke('molens:ledger-raw-usage'),
  ledgerSlim: () => invoke('molens:ledger-slim'),
  // ── 通知中心 ──
  notificationsList: () => invoke('molens:notifications-list'),
  notificationsRead: (id?: string) => invoke('molens:notifications-read', id),
  notificationsClear: () => invoke('molens:notifications-clear'),
  onNotificationsChanged: (listener: (payload: NotificationPayloadView) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: NotificationPayloadView) => listener(payload);
    ipcRenderer.on('molens:notifications-changed', handler);
    return () => ipcRenderer.removeListener('molens:notifications-changed', handler);
  },
  // ── 采集历史 ──
  ingestHistory: (filter: unknown) => invoke('molens:ingest-history', filter),
  ingestHistoryDetail: (id: string) => invoke('molens:ingest-history-detail', id),
  ingestHistoryClean: (days?: number) => invoke('molens:ingest-history-clean', days),
};

contextBridge.exposeInMainWorld('molens', api);

export type MolensApi = typeof api;
