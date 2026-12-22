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
  summary: (days: number) => invoke('molens:summary', days),
  events: (filter: unknown) => invoke('molens:events', filter),
  failures: (days: number) => invoke('molens:failures', days),
  stats: () => invoke('molens:stats'),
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
