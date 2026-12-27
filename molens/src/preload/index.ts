// preload：contextBridge 暴露墨镜 API 给 renderer（contextIsolation 安全模型）。

import { contextBridge, ipcRenderer } from 'electron';

/** IPC 参数净化：对象（含 Vue reactive Proxy）→ 纯 JSON 结构；原始值原样。 */
function sanitize<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args.map(sanitize));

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
  themeGet: () => invoke('molens:theme-get'),
  setTheme: (choice: string) => invoke('molens:set-theme', choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: boolean) => listener(dark);
    ipcRenderer.on('molens:native-theme', handler);
    return () => ipcRenderer.removeListener('molens:native-theme', handler);
  },
  bridgeLedger: () => invoke('molens:bridge-ledger'),
};

contextBridge.exposeInMainWorld('molens', api);

export type MolensApi = typeof api;
