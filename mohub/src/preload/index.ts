// preload：contextBridge 暴露墨枢 API 给 renderer（contextIsolation 安全模型）。
// invoke 参数净化：IPC 结构化克隆不接受 Vue reactive Proxy——preload 是跨上下文边界，统一 JSON 净化。

import { contextBridge, ipcRenderer } from 'electron';

/** IPC 参数净化：对象（含 Proxy）→ 纯 JSON 结构；原始值原样。 */
function sanitize<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args.map(sanitize));

const api = {
  probeAll: () => invoke('mohub:probe-all'),
  sessionsAll: () => invoke('mohub:sessions-all'),
  statusAll: () => invoke('mohub:status-all'),
  molensHealth: () => invoke('mohub:molens-health'),
  dispatch: (software: string, command: unknown) => invoke('mohub:dispatch', software, command),
  board: () => invoke('mohub:board'),
  recommend: (instruction: string, ctx: unknown) => invoke('mohub:recommend', instruction, ctx),
  packs: () => invoke('mohub:packs'),
  templatesGet: () => invoke('mohub:templates-get'),
  templatesAdd: (name: string, instruction: string) => invoke('mohub:templates-add', name, instruction),
  templatesRemove: (id: string) => invoke('mohub:templates-remove', id),
  quotaGet: () => invoke('mohub:quota-get'),
  quotaSet: (software: string, level: string) => invoke('mohub:quota-set', software, level),
  memoryRead: (software: string) => invoke('mohub:memory-read', software),
  memoryWrite: (software: string, entries: unknown[]) => invoke('mohub:memory-write', software, entries),
  skillsList: (software: string) => invoke('mohub:skills-list', software),
  skillsInstall: (software: string, pack: unknown, target: string) => invoke('mohub:skills-install', software, pack, target),
  skillsUninstall: (software: string, pack: unknown, target: string) => invoke('mohub:skills-uninstall', software, pack, target),
  // T-04 主题桥：渲染层主导三态主题，主进程 nativeTheme/WCO 跟随
  setThemeSource: (choice: 'system' | 'light' | 'dark') => invoke('mohub:set-theme-source', choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => { ipcRenderer.on('mohub:native-theme', (_e, dark) => listener(dark)); },
};

contextBridge.exposeInMainWorld('mohub', api);

export type MohubApi = typeof api;
