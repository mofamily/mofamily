// renderer 共享：window.mokb 类型化访问 + 双模式 API。
// 模式一（Electron 开发壳）：preload 桥 window.mokb（IPC）。
// 模式二（墨忆 iframe 嵌入，T5.5）：window.mokb 不存在 → HTTP 走墨库服务
// （127.0.0.1 + registry 实际端口，Bearer 令牌由墨忆宿主通过同源 postMessage 注入，
// 不进入 URL，不落任何渲染层存储）。
// 参数净化在 renderer 侧做——contextBridge 参数走结构化克隆，Vue reactive Proxy
// 在 renderer→preload 边界就抛 "An object could not be cloned"（家族实测坑）。

export interface ZgHitView {
  rank: number;
  doc_path: string;
  line_start: number;
  line_end: number;
  heading: string;
  heading_level: number;
  scope: string;
  preview: string;
}

export interface AnswerChunk {
  doc_path: string;
  heading: string;
  section: string | null;
  content: string;
  line_start: number;
  line_end: number;
  project: string;
  score_rank: number;
}

export interface TimelineEventView { chunk_id: string; event: string; time: string; source: string; summary: string; doc_path?: string; batch_id?: string | null }

/** V21：git 版本历史（独立轨道——git 提交记录；与墨库变更史不是一回事）。 */
export interface GitVersionView {
  sha: string; short: string; time: string; author: string; subject: string; repo: string;
  doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }>;
}
export interface GitHistoryView {
  doc_path: string;
  reason?: string;
  versions: GitVersionView[];
}

/** V22：近似重复族（向量识别——精确指纹认不出的那类重复）。 */
export interface NearGroupView {
  id: string;
  members: Array<{ chunk_id: string; doc_path: string }>;
  docs: string[];
  similarity: number;
  created_at: string;
}
/** V22：向量运行时状态。 */
export interface VectorStatusView {
  enabled: boolean;
  indexed: number | null;
  collection: string;
  runtime: string;
  modulesAbi: string | null;
  reason?: string;
  embedding: { model: string; dimension: number; local: true };
}

/** V21：受管目录的 git 状态。 */export interface ManagedRepoStatusView {
  dir: string; managed: boolean; isRepo: boolean; dirty: boolean;
  pending: string[]; headSha: string | null;
  lastCommit: { sha: string; short: string; time: string; subject: string } | null;
}
/** V21：版本提交结果。 */
export interface ManagedCommitView { ok: boolean; sha: string | null; short: string | null; committed: number; reason?: string }

export interface AssembledAnswer {
  query: string;
  latest: AnswerChunk[];
  timeline: TimelineEventView[];
  related: Array<{ doc_path: string; project: string; chunks: number }>;
  /** V22：混合检索状态（两路命中数 + 是否降级）。 */
  search?: { degraded: boolean; note: string; vectorHits: number; keywordHits: number };
  /** V18：逐命中文档的同项目关联（分屏按所选文档展示对应关联段）。 */
  relatedByDoc?: Record<string, Array<{ doc_path: string; project: string; chunks: number }>>;
  paths: Array<{ doc_path: string; line_start: number; line_end: number }>;
}

export interface KbStats { chunks: number; docs: number; byProject: Record<string, number> }
export interface DocSummary { doc_path: string; project: string; chunks: number; updated_at: string }

export interface GraphNodeView { id: string; kind: string; title: string; path: string; depth: number }
export interface GraphEdgeView { from_id: string; to_id: string; kind: string }
export interface GraphSubgraphView {
  center: string;
  hops: number;
  nodes: GraphNodeView[];
  edges: GraphEdgeView[];
  engine: 'duckpgq' | 'js-bfs';
}
export interface GraphStatsView { nodes: number; edges: number; byKind: Record<string, number> }
export interface ProjectView {
  project: string;
  docs: number;
  chunks: number;
  items: Array<{ doc_path: string; chunks: number; updated_at: string }>;
}
export interface MemoHitView {
  id: string;
  software: string;
  project: string;
  content: string;
  time: string;
  confidence: string;
  source_path: string;
}

export interface ScanResultView {
  files: number; docs: number; chunks: number; events: number; removedDocs: number; aborted?: boolean;
  perSource?: Array<{ source: string; root: string; files: number; docs: number; chunks: number; error?: string }>;
  graph: { nodes: number; edges: number }; stats: KbStats;
}

/** 扫描进度（U-18 动态感知——不定态反馈，不做百分比）。 */
export interface ScanProgressView {
  phase: 'scan' | 'graph' | 'index' | 'done';
  source: string;
  doc?: string;
  docs: number;
  files: number;
  chunks: number;
  elapsedMs: number;
}

/** 扫描源（V19：dir/file 两型 + 源级分片覆盖）。 */
export interface KbSourceView {
  name: string; root: string; type: 'dir' | 'file'; ignores: string[]; enabled: boolean; prefix: string;
  chunking?: Partial<ChunkingConfigView>;
}
/** 分片配置（V19 专业化：字符片长/重叠/最小片长）。 */
export interface ChunkingConfigView {
  extensions: string[]; maxChunkChars: number; overlapChars: number; minChunkChars: number; headingLevel: number;
}
/** 完整配置（源 + 全局分片默认 + 通知开关）；agent 标注无开关——墨坊在线状态见 agentStatus。 */
export interface KbSettingsView { sources: KbSourceView[]; chunking: ChunkingConfigView; notifyEnabled: boolean }
/** 墨坊在线状态（2026-12-08 用户定案：实时探测非开关，agent 标注据它自动启停）。 */
export interface MofangStatusView { online: boolean; detail: string }
/** 文件树（V19 浏览：一源一棵）。 */
export interface TreeNodeView { name: string; path: string; chunks: number; children?: TreeNodeView[] }
export interface TreeSourceView { name: string; prefix: string; type: 'dir' | 'file'; root: string; docs: number; chunks: number; tree: TreeNodeView }
/** 操作历史（V19：所有用户操作一条流水；id=操作唯一标识，旧库行为 null）。 */
export interface OpView { id: string | null; time: string; kind: string; text: string; detail: string | null }
/** 时间线分页。 */
export interface TimelinePageView { events: TimelineEventView[]; total: number }
/** 全局图谱（V17 主视图）。 */
export interface GraphAllView {
  nodes: Array<{ id: string; kind: string; title: string; path: string }>;
  edges: Array<{ from_id: string; to_id: string; kind: string }>;
  hubs: Array<{ id: string; title: string; degree: number }>;
}
export interface ChunkRowView { id: string; doc_path: string; section: string | null; content: string; line_start: number; line_end: number }

export type MokbApi = {
  remote?: { port: number; token: string } | null;
  scan: (prefixes?: string[], mode?: 'incremental' | 'full') => Promise<ScanResultView>;
  scanStop: () => Promise<{ ok: boolean; error?: string }>;
  onScanProgress: (cb: (p: ScanProgressView) => void) => () => void;
  onSettingsChanged?: (cb: () => void) => () => void;
  onScanFinished?: (cb: () => void) => () => void;
  setTheme: (choice: 'system' | 'light' | 'dark') => Promise<{ ok: boolean; error?: string }>;
  onNativeThemeChanged?: (listener: (dark: boolean) => void) => void;
  search: (query: string, limit?: number, prefixes?: string[]) => Promise<AssembledAnswer>;
  timeline: (docPath?: string) => Promise<TimelineEventView[]>;
  timelinePage: (offset: number, limit?: number, docPath?: string) => Promise<TimelinePageView>;
  docs: () => Promise<DocSummary[]>;
  /** V21：git 版本历史（独立轨道——git 的事，不是墨库变更史）。 */
  gitHistory: (docPath: string) => Promise<GitHistoryView>;
  /** V22：近似重复族（向量层面"差一行"的同一份内容）。 */
  nearDuplicates: (limit?: number) => Promise<{ groups: NearGroupView[] }>;
  /** V22：向量运行时状态（原生模块/ABI/集合规模）。 */
  vectorStatus: () => Promise<VectorStatusView>;
  /** V21：受管目录（墨库自己管的落库目录——只有这些目录才建仓与版本提交）。 */
  managedDirs: () => Promise<{ managedDirs: string[] }>;
  managedDirsSet: (dirs: string[]) => Promise<{ managedDirs: string[] }>;
  managedRepoStatus: (dir?: string) => Promise<ManagedRepoStatusView | { managedDirs: string[]; repos: ManagedRepoStatusView[] }>;
  managedRepoCommit: (dir: string, message?: string) => Promise<ManagedCommitView>;
  docChunks: (docPath: string) => Promise<ChunkRowView[]>;
  tree: () => Promise<TreeSourceView[]>;
  ops: (limit?: number) => Promise<OpView[]>;
  graph: (docPath: string) => Promise<GraphSubgraphView>;
  graphAll: () => Promise<GraphAllView>;
  graphStats: () => Promise<GraphStatsView>;
  settingsGet: () => Promise<KbSettingsView>;
  settingsSet: (settings: { sources?: KbSourceView[]; chunking?: ChunkingConfigView; notifyEnabled?: boolean }) => Promise<KbSettingsView>;
  agentStatus: () => Promise<MofangStatusView>;
  sourceDelete: (prefix: string, mode: 'disable' | 'keep-data' | 'purge') => Promise<KbSettingsView>;
  sourceReset: (prefix: string) => Promise<{ purged: number }>;
  notify: (title: string, body?: string) => Promise<{ ok: boolean; error?: string }>;
  projects: () => Promise<ProjectView[]>;
  memoSearch: (keyword: string, limit?: number) => Promise<MemoHitView[]>;
  reindex: () => Promise<{ output: string[] }>;
  stats: () => Promise<KbStats>;
  openDoc: (docPath: string) => Promise<{ ok: boolean; error?: string }>;
  openSourceDir: (prefix: string) => Promise<{ ok: boolean; error?: string }>;
  pickPath: (kind: 'dir' | 'file') => Promise<{ path: string }>;
};

function clean<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

let embeddedToken: string | null = (window as unknown as { mokb?: { remote?: { token?: unknown } | null } }).mokb?.remote?.token as string | undefined ?? null;
let resolveEmbeddedAuth: (token: string) => void = () => {};
let rejectEmbeddedAuth: (error: Error) => void = () => {};
const embeddedAuth = new Promise<string>((resolve, reject) => {
  resolveEmbeddedAuth = resolve;
  rejectEmbeddedAuth = reject;
  if (typeof window !== 'undefined' && window.parent !== window) {
    const timer = setTimeout(() => reject(new Error('墨忆宿主认证超时，请重新打开知识库页签')), 15_000);
    const onAuth = (event: MessageEvent) => {
      // Electron 宿主是 file://（部分 Chromium 序列化为 'null'）；令牌仍只由宿主主动发送。
      if (event.source !== window.parent || (event.origin !== window.location.origin && event.origin !== 'file://' && event.origin !== 'null')) return;
      const data = event.data as { type?: unknown; token?: unknown } | null;
      if (data?.type !== 'mokb:auth' || typeof data.token !== 'string' || !data.token) return;
      embeddedToken = data.token;
      clearTimeout(timer);
      window.removeEventListener('message', onAuth);
      resolve(data.token);
    };
    window.addEventListener('message', onAuth);
    // ready 不含秘密；父页面可能是 file://，不能用子页面自身 origin 作为 targetOrigin。
    window.parent.postMessage({ type: 'mokb:ready' }, '*');
  } else {
    reject(new Error('非 iframe 嵌入模式'));
  }
});

void embeddedAuth.catch(() => { /* 非嵌入模式没有宿主；调用时仍会得到明确错误 */ });

/** 模式判定：preload 桥优先（开发壳）；同源 iframe 走宿主 postMessage 认证。 */
export const mokbMode: 'bridge' | 'http' | 'none' =
  typeof window !== 'undefined' && (window as unknown as { mokb?: { remote?: { port: number; token: string } | null } }).mokb?.remote
    ? 'http'
    : typeof window !== 'undefined' && (window as unknown as { mokb?: unknown }).mokb
      ? 'bridge'
      : typeof window !== 'undefined' && window.parent !== window
        ? 'http'
        : 'none';

const rawBridge = (window as unknown as { mokb: MokbApi }).mokb;

/** 桥参数 plain 化：Vue reactive proxy（ref 数组/对象）无法过 IPC structured clone
 * ——报 "An object could not be cloned"。统一在桥边界 JSON 往返一次；
 * main 返回值均为 plain 构造，无需反向处理。 */
const bridge: MokbApi = {
  ...rawBridge,
  scan: (prefixes, mode) => rawBridge.scan(prefixes ? clean(prefixes) : prefixes, mode ?? 'incremental'),
  search: (query, limit, prefixes) => rawBridge.search(query, limit, prefixes ? clean(prefixes) : prefixes),
  settingsSet: settings => rawBridge.settingsSet(clean(settings)),
};

/** HTTP 模式：信封解包 + 错误上抛（payload.error.message）。 */
function httpApi(): MokbApi {
  async function call<T>(pathname: string, search: Record<string, string | number | undefined> = {}, init?: RequestInit): Promise<T> {
    const token = embeddedToken ?? await embeddedAuth;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(search)) if (value !== undefined && value !== '') params.set(key, String(value));
    const query = params.toString();
    const res = await fetch(`${pathname}${query ? `?${query}` : ''}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
    const json = (await res.json()) as { payload: T & { error?: { message?: string } } };
    if (!res.ok) throw new Error(json.payload?.error?.message ?? `HTTP ${res.status}`);
    return json.payload;
  }
  const post = <T>(pathname: string, body?: Record<string, unknown>) =>
    call<T>(pathname, {}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(clean(body ?? {})) });
  let scanActive = false;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  const progressListeners = new Set<(p: ScanProgressView) => void>();
  const stopProgressPolling = (): void => {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = null;
  };
  const pollProgress = async (): Promise<void> => {
    try {
      const progress = await call<ScanProgressView | null>('/api/scan-progress');
      if (progress) progressListeners.forEach(listener => listener(progress));
      if (progress?.phase === 'done' || !scanActive) stopProgressPolling();
    } catch {
      stopProgressPolling();
    }
  };
  const startProgressPolling = (): void => {
    if (progressTimer || !progressListeners.size) return;
    progressTimer = setInterval(() => { void pollProgress(); }, 500);
  };
  return {
    scan: async (prefixes, mode) => {
      scanActive = true;
      startProgressPolling();
      try {
        return await post<ScanResultView>('/api/scan', { ...(prefixes?.length ? { prefixes } : {}), mode: mode ?? 'incremental' });
      } finally {
        scanActive = false;
      }
    },
    scanStop: () => post<{ ok: boolean; aborted?: boolean }>('/api/scan-stop'),
    onScanProgress: cb => {
      progressListeners.add(cb);
      startProgressPolling();
      return () => {
        progressListeners.delete(cb);
        if (!progressListeners.size) stopProgressPolling();
      };
    },
    // 远程顶层壳仍可使用本进程的原生主题/选路径/通知；iframe 嵌入没有这些 IPC。
    onSettingsChanged: rawBridge?.remote ? (cb => rawBridge.onSettingsChanged?.(cb) ?? (() => {})) : undefined,
    onScanFinished: rawBridge?.remote ? (cb => rawBridge.onScanFinished?.(cb) ?? (() => {})) : undefined,
    setTheme: async dark => rawBridge?.remote ? rawBridge.setTheme(dark) : { ok: false },
    search: (query, limit, prefixes) => call<AssembledAnswer>('/api/search', { q: query, limit, prefixes: prefixes?.join(',') }),
    timeline: docPath => call<TimelineEventView[]>('/api/timeline', { docPath }),
    timelinePage: (offset, limit, docPath) => call<TimelinePageView>('/api/timeline-page', { offset, limit, docPath }),
    docs: () => call<DocSummary[]>('/api/docs'),
    gitHistory: docPath => call<GitHistoryView>('/api/git-history', { docPath }),
    nearDuplicates: limit => call<{ groups: NearGroupView[] }>('/api/near-duplicates', { limit: limit ?? 50 }),
    vectorStatus: () => call<VectorStatusView>('/api/vector-status'),
    managedDirs: () => call<{ managedDirs: string[] }>('/api/managed-dirs'),
    managedDirsSet: dirs => post<{ managedDirs: string[] }>('/api/managed-dirs', { dirs }),
    managedRepoStatus: dir => call<ManagedRepoStatusView | { managedDirs: string[]; repos: ManagedRepoStatusView[] }>('/api/managed-repo-status', { dir: dir ?? '' }),
    managedRepoCommit: (dir, message) => post<ManagedCommitView>('/api/managed-repo-commit', { dir, message: message ?? '' }),
    docChunks: docPath => call<ChunkRowView[]>('/api/doc-chunks', { docPath }),
    tree: () => call<TreeSourceView[]>('/api/tree'),
    ops: limit => call<OpView[]>('/api/ops', { limit }),
    graph: docPath => call<GraphSubgraphView>('/api/graph', { docPath }),
    graphAll: () => call<GraphAllView>('/api/graph-all'),
    graphStats: () => call<GraphStatsView>('/api/graph-stats'),
    settingsGet: () => call<KbSettingsView>('/api/settings-get'),
    agentStatus: () => call<MofangStatusView>('/api/agent-status'),
    settingsSet: s => post<KbSettingsView>('/api/settings-set', {
      ...(s.sources ? { sources: clean(s.sources) } : {}),
      ...(s.chunking ? { chunking: clean(s.chunking) } : {}),
      ...(s.notifyEnabled === undefined ? {} : { notifyEnabled: s.notifyEnabled }),
    }),
    // 删除源三选（HTTP 端点在 server.ts 直处理）
    sourceDelete: (prefix, mode) => post<KbSettingsView>('/api/source-delete', { prefix, mode }),
    sourceReset: prefix => post<{ purged: number }>('/api/source-reset', { prefix }),
    notify: async (title, body) => rawBridge?.remote
      ? rawBridge.notify(title, body)
      : { ok: false, error: '嵌入形态无系统通知（页内提示兜底）' },
    // 远程顶层壳可弹原生选路径框；iframe 嵌入只能手输。
    pickPath: async kind => rawBridge?.remote ? rawBridge.pickPath(kind) : { path: '' },
    projects: () => call<ProjectView[]>('/api/projects'),
    memoSearch: (keyword, limit) => call<MemoHitView[]>('/api/memo-search', { q: keyword, limit }),
    reindex: () => post<{ output: string[] }>('/api/reindex'),
    stats: () => call<KbStats>('/api/stats'),
    openDoc: docPath => post<{ ok: boolean; error?: string }>('/api/open-doc', { docPath }),
    openSourceDir: async (prefix: string) => ({ ok: false, error: '嵌入形态无法打开目录' }),
  };
}

export const mokbApi: MokbApi = mokbMode === 'bridge'
  ? bridge
  : mokbMode === 'http'
    ? httpApi()
    : (new Proxy({} as MokbApi, {
        get: () => () => { throw new Error('墨库桥未建立：既无 preload 桥，也不是墨忆 iframe 嵌入模式'); },
      }));
