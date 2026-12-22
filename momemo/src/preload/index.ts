// preload：contextBridge 暴露墨忆 API 给 renderer。
// invoke 参数净化：IPC 结构化克隆不接受 Vue reactive Proxy（实测报
// "An object could not be cloned"）——preload 是跨上下文边界，统一 JSON 净化。

import { contextBridge, ipcRenderer } from 'electron';

/** IPC 参数净化：对象（含 Proxy）→ 纯 JSON 结构；原始值原样。 */
function sanitize<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args.map(sanitize));

const api = {
  collect: () => invoke('momemo:collect'),
  collectCancel: () => invoke('momemo:collect-cancel'),
  collectProgress: () => invoke('momemo:collect-progress'),
  onCollectProgress: (listener: (progress: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: unknown) => listener(progress);
    ipcRenderer.on('momemo:collect-progress', handler);
    return () => ipcRenderer.removeListener('momemo:collect-progress', handler);
  },
  list: (query?: unknown) => invoke('momemo:list', query ?? {}),
  stats: () => invoke('momemo:stats'),
  sourcesStatus: () => invoke('momemo:sources-status'),
  pendingCount: () => invoke('momemo:pending-count'),
  settingsGet: () => invoke('momemo:settings-get'),
  settingsSet: (patch: unknown) => invoke('momemo:settings-set', patch),
  exportPack: (payload: unknown) => invoke('momemo:export-pack', payload),
  exportsList: () => invoke('momemo:exports-list'),
  exportsRead: (file: string) => invoke('momemo:exports-read', file),
  searchSemantic: (query: string, opts?: unknown) => invoke('momemo:search-semantic', query, opts ?? {}),
  skillsList: (target?: 'workbuddy' | 'mofang') => invoke('momemo:skills-list', target),
  skillsInstall: (id: string, target?: 'workbuddy' | 'mofang') => invoke('momemo:skills-install', id, target),
  skillsUninstall: (id: string, target?: 'workbuddy' | 'mofang') => invoke('momemo:skills-uninstall', id, target),
  kbEmbed: () => invoke('momemo:kb-embed'),
  writeback: (ids: unknown) => invoke('momemo:writeback', ids),
  conflictsList: () => invoke('momemo:conflicts-list'),
  conflictsResolve: (payload: unknown) => invoke('momemo:conflicts-resolve', payload),
  mcpDiscovery: () => invoke('momemo:mcp-discovery'),
  mcpFamilyStatus: () => invoke('momemo:mcp-family-status'),
  themeGet: () => invoke('momemo:theme-get'),
  setTheme: (choice: 'system' | 'light' | 'dark') => invoke('momemo:set-theme', choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, dark: boolean) => listener(dark);
    ipcRenderer.on('momemo:native-theme', handler);
    return () => ipcRenderer.removeListener('momemo:native-theme', handler);
  },
};

contextBridge.exposeInMainWorld('momemo', api);

export type MomemoApi = typeof api;
