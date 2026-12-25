// renderer 共享：window.momemo 类型化访问（App 与组件共用，避免多处重复声明）。
// 参数净化在 renderer 侧（这里）做——contextBridge 暴露函数的参数本身走结构化克隆，
// Vue reactive Proxy 在 renderer→preload 边界就会抛 "An object could not be cloned"，
// preload 内部救不了，必须在调用前转纯 JSON。

export interface EntryView {
  id: string; software: string; project: string; content: string;
  time: string; confidence: string; source_path: string;
  /** 可读项目名（采集时能确定才有；展示回退 project）。 */
  project_label?: string | null;
}
export interface Stats {
  total: number; archived?: number;
  bySoftware: Record<string, number>;
  /** 按项目计数（检索页的项目下拉用；store.stats() 运行时返回）。 */
  byProject: Record<string, number>;
}
/** 源状态（V17 多源总览源卡片）。 */
export interface SourceStatus {
  id: string; name: string; enabled: boolean; available: boolean;
  count: number; lastCollectedAt: string | null;
}
/** 单源采集明细（collect 返回的 perSource）。 */
export interface SourceRun { source: string; collected: number; added: number; updated: number; indexed: number; error?: string }
export interface CollectProgress { stage: string; source?: string; completed: number; total?: number }
export interface PackSummary { file: string; name: string; project: string; count: number; exportedAt: string }
export interface ListQuery {
  project?: string; software?: string; timeFrom?: string; timeTo?: string;
  keyword?: string; includeArchived?: boolean; limit?: number; offset?: number;
}
export interface SkillStateView {
  pack: {
    id: string; name: string; description: string; version: string;
    targets: string[]; sourceDir: string; checksum: string;
  };
  target: string;
  state: 'available' | 'synced' | 'drift' | 'removed';
  note?: string;
}
export interface SemanticHit {
  id: string; score: number; content: string; project: string;
  software: string; time: string; confidence: string; source_path: string;
  project_label?: string | null;
}
export interface WritebackResultView {
  ok: boolean; error?: string; files: string[]; entryCount: number;
  skipped: Array<{ id: string; reason: string }>; backedUp: string[];
}
export interface ConflictView {
  id: string; project: string; score: number; status: string; createdAt: string;
  keep: EntryView | null; dup: EntryView | null;
}
export interface McpServerView {
  name: string; command?: string; args: string[]; transport: string; url?: string;
  sourcePath: string; scope: string; source: string; complete: boolean;
}
export interface McpDiscoveryView {
  servers: McpServerView[];
  diagnostics: Array<{ code: string; message: string; sourcePath: string; source: string; scope: string; serverName?: string }>;
}
/** 家族 MCP 服务状态（注册表里声明了 MCP 入口的产品）。 */
export interface FamilyMcpService {
  id: string; name: string; online: boolean; port: number;
  command: string; args: string[]; capabilities: string[];
}
/** 运行设置（与主进程 MomemoSettings 同形）。 */
export interface SettingsView {
  autoCollect: boolean; collectIntervalMinutes: number;
  collectSources: Record<string, boolean>;
  /** 双写墨库开关（默认 false；核心已实现，采集链路尚未接线）。 */
  mokbDualWrite: boolean;
}

/** 参数净化：对象（含 Vue reactive Proxy）→ 纯 JSON 结构；原始值原样。 */
function clean<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const bridge = (window as unknown as { momemo: {
  collect: () => Promise<{ collected: number; added: number; updated: number; indexed: number; pendingAfter: number; perSource?: SourceRun[]; canceled?: boolean }>;
  collectCancel: () => Promise<{ ok: boolean }>;
  collectProgress: () => Promise<{ active: boolean; progress: CollectProgress | null }>;
  onCollectProgress: (listener: (progress: CollectProgress) => void) => () => void;
  list: (query?: unknown) => Promise<EntryView[]>;
  stats: () => Promise<Stats & { pending?: number }>;
  sourcesStatus: () => Promise<SourceStatus[]>;
  pendingCount: () => Promise<number>;
  settingsGet: () => Promise<SettingsView>;
  settingsSet: (patch: unknown) => Promise<SettingsView>;
  exportPack: (payload: unknown) => Promise<{ file: string; project: string; count: number }>;
  exportsList: () => Promise<PackSummary[]>;
  exportsRead: (file: string) => Promise<string>;
  searchSemantic: (query: string, opts?: unknown) => Promise<SemanticHit[]>;
  skillsList: (target?: 'workbuddy' | 'mofang') => Promise<SkillStateView[]>;
  skillsInstall: (id: string, target?: 'workbuddy' | 'mofang') => Promise<SkillStateView[]>;
  skillsUninstall: (id: string, target?: 'workbuddy' | 'mofang') => Promise<SkillStateView[]>;
  kbEmbed: () => Promise<{ ok: boolean; url?: string; token?: string; error?: string }>;
  writeback: (ids: string[]) => Promise<WritebackResultView>;
  conflictsList: () => Promise<ConflictView[]>;
  conflictsResolve: (payload: { id: string; action: 'merged' | 'discarded' }) => Promise<{ resolved: boolean }>;
  mcpDiscovery: () => Promise<McpDiscoveryView>;
  mcpFamilyStatus: () => Promise<FamilyMcpService[]>;
  themeGet: () => Promise<'system' | 'light' | 'dark'>;
  setTheme: (choice: 'system' | 'light' | 'dark') => Promise<'system' | 'light' | 'dark'>;
  onNativeThemeChanged: (listener: (dark: boolean) => void) => () => void;
} }).momemo;

export const momemoApi = {
  collect: () => bridge.collect(),
  collectCancel: () => bridge.collectCancel(),
  collectProgress: () => bridge.collectProgress(),
  onCollectProgress: (listener: (progress: CollectProgress) => void) => bridge.onCollectProgress(listener),
  list: (query?: ListQuery) => bridge.list(clean(query ?? {})),
  stats: () => bridge.stats(),
  sourcesStatus: () => bridge.sourcesStatus(),
  pendingCount: () => bridge.pendingCount(),
  settingsGet: () => bridge.settingsGet(),
  settingsSet: (patch: unknown) => bridge.settingsSet(clean(patch)),
  exportPack: (payload: { ids?: string[]; project?: string }) => bridge.exportPack(clean(payload)),
  exportsList: () => bridge.exportsList(),
  exportsRead: (file: string) => bridge.exportsRead(file),
  searchSemantic: (query: string, opts?: { topk?: number; project?: string; software?: string; includeArchived?: boolean }) => bridge.searchSemantic(query, clean(opts ?? {})),
  skillsList: (target?: 'workbuddy' | 'mofang') => bridge.skillsList(target),
  skillsInstall: (id: string, target?: 'workbuddy' | 'mofang') => bridge.skillsInstall(id, target),
  skillsUninstall: (id: string, target?: 'workbuddy' | 'mofang') => bridge.skillsUninstall(id, target),
  kbEmbed: () => bridge.kbEmbed(),
  writeback: (ids: string[]) => bridge.writeback(clean(ids)),
  conflictsList: () => bridge.conflictsList(),
  conflictsResolve: (payload: { id: string; action: 'merged' | 'discarded' }) => bridge.conflictsResolve(clean(payload)),
  mcpDiscovery: () => bridge.mcpDiscovery(),
  mcpFamilyStatus: () => bridge.mcpFamilyStatus(),
  themeGet: () => bridge.themeGet(),
  setTheme: (choice: 'system' | 'light' | 'dark') => bridge.setTheme(choice),
  onNativeThemeChanged: (listener: (dark: boolean) => void) => bridge.onNativeThemeChanged(listener),
};
