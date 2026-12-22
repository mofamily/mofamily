// preload：contextBridge 暴露墨库 API 给 renderer（contextIsolation 安全模型）。

import { contextBridge, ipcRenderer } from 'electron';

/** IPC 参数净化：对象（含 Vue reactive Proxy）→ 纯 JSON 结构；原始值原样。 */
function sanitize<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args.map(sanitize));

const remote = ipcRenderer.sendSync('mokb:remote-info') as { port: number; token: string } | null;

const api = {
  /** 非 null = 本窗口复用墨忆/独立 service 的 HTTP API；token 不进入 URL。 */
  remote,
  scan: (prefixes?: string[], mode?: 'incremental' | 'full') => ipcRenderer.invoke('mokb:scan', prefixes ?? [], mode ?? 'incremental'),
  scanStop: () => ipcRenderer.invoke('mokb:scan-stop'),
  /** 扫描进度订阅（onState 广播模式：主进程节流推送，返回退订函数）。 */
  onScanProgress: (cb: (p: unknown) => void) => {
    const listener = (_event: unknown, p: unknown): void => cb(p);
    ipcRenderer.on('mokb:scan-progress', listener);
    return () => { ipcRenderer.removeListener('mokb:scan-progress', listener); };
  },
  /** 家族 HTTP 侧改了配置：渲染层重新拉取，避免显示旧源列表。 */
  onSettingsChanged: (cb: () => void) => {
    const listener = (): void => cb();
    ipcRenderer.on('mokb:settings-changed', listener);
    return () => { ipcRenderer.removeListener('mokb:settings-changed', listener); };
  },
  /** 家族 HTTP 侧扫描结束：源卡/文件树/统计刷新。 */
  onScanFinished: (cb: () => void) => {
    const listener = (): void => cb();
    ipcRenderer.on('mokb:scan-finished', listener);
    return () => { ipcRenderer.removeListener('mokb:scan-finished', listener); };
  },
  /** 三态主题同步（T-04）：启动时广播一次 + 切换时同步——主进程据此调 WCO 底色。 */
  setTheme: (choice: 'system' | 'light' | 'dark') => invoke('mokb:set-theme', choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => { ipcRenderer.on('mokb:native-theme', (_e, dark) => listener(dark)); },
  search: (query: string, limit?: number, prefixes?: string[]) => invoke('mokb:search', query, limit ?? 7, prefixes ?? []),
  timeline: (docPath?: string) => invoke('mokb:timeline', docPath ?? ''),
  timelinePage: (offset: number, limit?: number, docPath?: string) => invoke('mokb:timeline-page', offset, limit ?? 50, docPath ?? ''),
  docs: () => invoke('mokb:docs'),
  /** V21：git 版本历史（独立轨道——不是墨库变更史） */
  gitHistory: (docPath: string) => invoke('mokb:git-history', docPath),
  /** V22：近似重复族 + 向量运行时状态 */
  nearDuplicates: (limit?: number) => invoke('mokb:near-duplicates', limit ?? 50),
  vectorStatus: () => invoke('mokb:vector-status'),
  /** V21：受管目录（只有这些目录才由墨库建仓与版本提交；外部目录一律只读） */
  managedDirs: () => invoke('mokb:managed-dirs'),
  managedDirsSet: (dirs: string[]) => invoke('mokb:managed-dirs', dirs),
  managedRepoStatus: (dir?: string) => invoke('mokb:managed-repo-status', dir ?? ''),
  managedRepoCommit: (dir: string, message?: string) => invoke('mokb:managed-repo-commit', dir, message ?? ''),
  docChunks: (docPath: string) => invoke('mokb:doc-chunks', docPath),
  tree: () => invoke('mokb:tree'),
  ops: (limit?: number) => invoke('mokb:ops', limit ?? 50),
  graph: (docPath: string) => invoke('mokb:graph', docPath),
  graphAll: () => invoke('mokb:graph-all'),
  graphStats: () => invoke('mokb:graph-stats'),
  settingsGet: () => invoke('mokb:settings-get'),
  settingsSet: (settings: unknown) => invoke('mokb:settings-set', settings),
  /** 墨坊在线状态探测（agent 标注状态卡）：健康端点探测，非模型请求。 */
  agentStatus: () => invoke('mokb:agent-status'),
  sourceDelete: (prefix: string, mode: string) => invoke('mokb:source-delete', prefix, mode),
  sourceReset: (prefix: string) => invoke('mokb:source-reset', prefix),
  notify: (title: string, body?: string) => invoke('mokb:notify', title, body ?? ''),
  projects: () => invoke('mokb:projects'),
  memoSearch: (keyword: string, limit?: number) => invoke('mokb:memo-search', keyword, limit ?? 10),
  reindex: () => invoke('mokb:reindex'),
  stats: () => invoke('mokb:stats'),
  openDoc: (docPath: string) => invoke('mokb:open-doc', docPath),
  openSourceDir: (prefix: string) => invoke('mokb:open-source-dir', prefix),
  pickPath: (kind: 'dir' | 'file') => invoke('mokb:pick-path', kind),
};

contextBridge.exposeInMainWorld('mokb', api);

export type MokbApi = typeof api;
