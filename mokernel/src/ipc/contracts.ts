// 家族接口定义：接口写在内核，实现落在各产品。
// 每个产品对外暴露什么（路径、入参、返回结果）只在这里声明一次——
// 提供方路由匹配引用同一路径常量，调用方用同一份类型化的客户端函数，
// 一端改了另一端在编译期就能发现（而不是运行时静默降级）。
// 约定：除墨桥的 OpenAI 兼容端点外，所有家族端点都返回版本信封（见 familyCall）。

import { list } from '../capability/registry.ts';
import { familyCall, familyRequest } from './family-call.ts';

/** 各产品对外端点的路径常量（提供方路由与调用方客户端共用）。 */
export const FAMILY_API = {
  mobridge: {
    health: '/family/health',
    models: '/family/models',
    /** OpenAI 兼容补全口（非信封响应）。 */
    chat: '/v1/chat/completions',
  },
  /** 墨忆只读检索服务：MCP 运行时优先走这里，未运行时才本地只读快照。 */
  momemo: {
    health: '/api/health',
    search: '/api/search',
    stats: '/api/stats',
  },
  mofang: {
    health: '/family/health',
    refine: '/family/refine',
    /** 通用模型调用口（家族统一通道，2026-12-07 用户定案：家族产品运行时模型调用一律走墨坊；墨桥只负责把免费模型写入墨坊）。 */
    chat: '/family/chat',
    /** 家族会话（2026-12-08 用户定案：一个数据源=一个工作目录=一个会话，多次分片分析上下文延续）。
     * :id 为会话 id 占位——提供方用 express 参数路由匹配，调用方用 sessionMessage 客户端替换。 */
    sessions: '/family/sessions',
    sessionMessages: '/family/sessions/:id/messages',
  },
  mokb: {
    health: '/api/health',
    settingsGet: '/api/settings-get',
    settingsSet: '/api/settings-set',
    scan: '/api/scan',
    search: '/api/search',
    stats: '/api/stats',
    /** 家族沉淀（V23）：把产物（文件）交进墨库沉淀层 → 分片/索引/版本/图谱。 */
    deposit: '/api/deposit',
    /** MCP 专用统计（kb + graph 两份概览）：与既有 /api/stats 返回值保持兼容，互不干扰。 */
    mcpStats: '/api/mcp-stats',
    graph: '/api/graph',
    timeline: '/api/timeline',
    duplicates: '/api/duplicates',
    gitHistory: '/api/git-history',
  },
  molens: {
    health: '/ledger/health',
    summary: '/ledger/summary',
  },
  mochannel: {
    health: '/channel/health',
    ingest: '/channel/ingest',
  },
} as const;

export type FamilyProductId = keyof typeof FAMILY_API;

const FAMILY_NAMES: Record<FamilyProductId, string> = {
  mobridge: '墨桥', momemo: '墨忆', mofang: '墨坊', mokb: '墨库', molens: '墨镜', mochannel: '墨渠',
};

export interface FamilyClientOptions {
  env?: NodeJS.ProcessEnv;
  /** 默认 8s；重操作（扫描、模型补全）由调用方显式放宽。 */
  timeoutMs?: number;
  /** 调用方的取消信号（任务硬中断）。 */
  signal?: AbortSignal;
  maxAgeMs?: number;
  /** 替换底层传输（单元测试注入用）；生产调用不传，走真实 HTTP。 */
  fetchImpl?: typeof fetch;
}

export type FamilyResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

type OmitProduct<T> = Omit<T, 'productId' | 'path' | 'method' | 'body'>;

/** 默认超时只在不被调用方覆盖时生效（调用方传 undefined 也不该把重操作的超时打回 8s）。 */
function budget(opts: FamilyClientOptions, timeoutMs: number): FamilyClientOptions {
  return { ...opts, timeoutMs: opts.timeoutMs ?? timeoutMs };
}

/** 信封端点：familyCall 已校验版本信封并解出 payload，这里统一成 data 字段。 */
async function call<T>(productId: string, path: string, init: { method?: 'GET' | 'POST'; body?: unknown }, opts: FamilyClientOptions): Promise<FamilyResult<T>> {
  const result = await familyCall({ productId, path, ...init, ...opts });
  return result.ok ? { ok: true, data: result.json as T } : { ok: false, status: result.status, error: result.error ?? '未知错误' };
}

/** 非信封端点（墨桥 OpenAI 兼容口）：原样返回 JSON。 */
async function callRaw<T>(productId: FamilyProductId, path: string, init: { method?: 'GET' | 'POST'; body?: unknown }, opts: FamilyClientOptions): Promise<FamilyResult<T>> {
  const result = await familyRequest({ productId, path, ...init, ...opts });
  return result.ok ? { ok: true, data: result.json as T } : { ok: false, status: result.status, error: result.error ?? '未知错误' };
}

// ── 家族在线状态 ──

export interface FamilyMemberStatus {
  id: FamilyProductId;
  name: string;
  online: boolean;
  version: string | null;
  /** 给用户看的一句说明：在线 / 未运行 / 无响应的原因。 */
  detail: string;
}

/** 逐个探测家族成员的健康端点（registry 发现 + 真实请求；不缓存、不猜测）。 */
export async function familyStatus(
  ids: readonly FamilyProductId[] = Object.keys(FAMILY_API) as FamilyProductId[],
  opts: FamilyClientOptions = {},
): Promise<FamilyMemberStatus[]> {
  const entries = await list({ env: opts.env, maxAgeMs: opts.maxAgeMs }).catch(() => [] as Array<{ id: string; port: number; name?: string; version?: string }>);
  return Promise.all(ids.map(async id => {
    const name = FAMILY_NAMES[id];
    const manifest = entries.find(entry => entry.id === id && entry.port > 0);
    if (!manifest) return { id, name, online: false, version: null, detail: `${name}未运行` };
    const result = await call<Record<string, unknown>>(id, FAMILY_API[id].health, {}, budget(opts, 3000));
    return result.ok
      ? { id, name, online: true, version: manifest.version ?? null, detail: `${name}在线` }
      : { id, name, online: false, version: manifest.version ?? null, detail: `${name}无响应：${result.error}` };
  }));
}

// ── 墨桥 MoBridge：模型目录与 OpenAI 兼容补全 ──

export interface BridgeChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface BridgeModel {
  id: string;
  name?: string;
}

export interface BridgeChatInput {
  messages: BridgeChatMessage[];
  /** 省略时取墨桥当前第一个可用模型。 */
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface BridgeChatResult {
  content: string;
  model: string;
}

// ── 墨坊：内容梳理 ──

export interface ContentRefinePoint {
  anchor: string;
  content: string;
  verify_state?: string;
  verify_url?: string | null;
}

/** 墨坊内容梳理入参：只允许重排已有知识点与生成摘要，不得新增事实。 */
export interface ContentRefineRequest {
  title: string;
  source_url: string;
  points: ContentRefinePoint[];
}

export interface ContentRefineReference {
  title: string;
  url: string;
}

export interface ContentRefineResult {
  summary: string;
  /** 重排后的锚点顺序（只会出现入参里已有的锚点）。 */
  point_anchors: string[];
  /** 引用（只会出现入参知识点或来源链接里已有的 URL）。 */
  references: ContentRefineReference[];
  model: string;
  provider: string;
}

/** 墨坊通用模型调用（家族统一通道）：消息原样进出，墨坊不注入额外系统提示词；只用墨坊当前启用模型。 */
export interface FamilyChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface FamilyChatRequest {
  messages: FamilyChatMessage[];
  temperature?: number;
  max_tokens?: number;
  /** 调用方归属（2026-12-08 用户定案：墨坊侧按工作目录/来源记账）——家族产品 id，墨坊用它把
   * 家族调用与某个产品（及其工作上下文）关联留痕；不改变「messages 原样进出」的无状态纪律。 */
  source?: FamilyProductId;
}

export interface FamilyChatResult {
  content: string;
  model: string;
  provider: string;
}

// ── 墨坊：家族会话（一个数据源一个会话，多次对话上下文延续）──

/** 墨坊侧会话记录（家族视图）：墨坊不关心调用者是谁——对它而言只是工作目录 + 会话 + 消息。 */
export interface FamilySessionRecord {
  id: string;
  title: string;
  workdir: string;
  /** 用户消息轮次（多次分片分析会在同一会话里累积） */
  message_count: number;
  created_at: string;
  updated_at: string;
}

export interface FamilySessionListResult {
  sessions: FamilySessionRecord[];
}

/** 幂等创建（2026-12-08 定案：杜绝每次分析新建工作空间）——同 workdir+title 已存在则返回现有。 */
export interface FamilySessionCreateInput {
  workdir: string;
  title: string;
}

export interface FamilySessionCreateResult {
  session: FamilySessionRecord;
  existed: boolean;
}

/** 会话内追加一条用户内容并得到模型回复：上下文取自会话历史（多次对话延续）。 */
export interface FamilySessionMessageInput {
  content: string;
  temperature?: number;
  max_tokens?: number;
  /** 调用方归属（记账留痕，不改变语义） */
  source?: FamilyProductId;
}

export interface FamilySessionMessageResult {
  content: string;
  model: string;
  provider: string;
  /** token 用量（墨坊侧尽力返回；免费模型限流场景用户需要知道消耗） */
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  session: { id: string; title: string; workdir: string; message_count: number };
}

// ── 墨库：扫描源、扫描、检索 ──

export interface KbSourceSetting {
  name?: string;
  root?: string;
  prefix?: string;
  enabled?: boolean;
  type?: string;
  ignores?: string[];
  [key: string]: unknown;
}

export interface KbSettings {
  sources: KbSourceSetting[];
  chunking?: unknown;
  notifyEnabled?: boolean;
  // agent 增强标注（2026-12-08 用户定案）：无手拨开关——墨库扫描收尾探测墨坊在线状态，
  // 在线即自动增强标注、离线跳过留痕；状态实时反映墨坊，不是配置项。
}

export interface KbScanInput {
  /** 只扫指定前缀的源；省略为全部启用源。 */
  prefixes?: string[];
  mode?: 'incremental' | 'full';
}

/**
 * 家族沉淀（V23，2026-12-09 用户定案）：墨库是**家族产品的共同沉淀层**——
 * 记忆/账本/产物本质都是文件，交给墨库就能分片、索引、检索、版本化、连图谱。
 */
export interface KbDepositInput {
  /** 来源产品 id（momemo / molens / mochannel …）。 */
  product: string;
  /** 待沉淀文件（绝对路径）。 */
  files: string[];
  /** 可选标题/备注（写进沉淀账本，便于回溯来源）。 */
  title?: string;
  note?: string;
}

export interface KbDepositResult {
  product: string;
  library_dir: string;
  deposited: Array<{ source_path: string; stored_path: string; content_hash: string }>;
  skipped: Array<{ source_path: string; reason: string }>;
  errors: Array<{ source_path: string; reason: string }>;
  sources?: unknown[];
  scan?: { docs: number; chunks: number; events: number };
}

export interface KbScanResult {
  output?: string;
  [key: string]: unknown;
}

export interface KbSearchInput {
  q: string;
  limit?: number;
  /** 逗号分隔的源前缀；省略为全部启用源。 */
  prefixes?: string;
}

export interface KbStats {
  [key: string]: unknown;
}

// ── 墨忆：只读检索（MCP 在线态走 HTTP） ──

export interface MomemoSearchInput {
  query: string;
  topk?: number;
  project?: string;
  software?: string;
  includeArchived?: boolean;
}

export interface MomemoSearchResult {
  query: string;
  count: number;
  results: Array<{
    id: string;
    score: number;
    project: string;
    project_label: string | null;
    software: string;
    time: string;
    confidence: string;
    content: string;
    source_path: string;
  }>;
}

export interface MomemoStats {
  total: number;
  archived: number;
  bySoftware: Record<string, number>;
  byProject: Record<string, number>;
  pendingIndex: number;
  pendingConflicts: number;
}

// ── 墨镜：调用账本（只读） ──

export type LedgerHealth = Record<string, unknown> & { status?: string };
export type LedgerSummary = Record<string, unknown>;

// ── 墨渠：内容接入 ──

export interface ChannelIngestResult {
  taskId: string;
  taskIds: string[];
  queued?: boolean;
  [key: string]: unknown;
}

// ── 能力路由通用调用（§10）──

/** resolveCapability 返回的提供方，或直接给出产品 id。 */
export type CapabilityProviderRef = string | { id: string };

export interface CapabilityCallOptions extends FamilyClientOptions {
  /** 缺省：有 body 走 POST，无 body 走 GET。 */
  method?: 'GET' | 'POST';
}

export const familyApi = {
  /** 按能力路由选出的提供方直接调用端点（仍走 registry 发现 + Bearer + 信封 + 预算）。 */
  capability: {
    async call<T>(provider: CapabilityProviderRef, endpoint: string, body?: unknown, opts: CapabilityCallOptions = {}): Promise<FamilyResult<T>> {
      const productId = typeof provider === 'string' ? provider : provider?.id;
      if (!productId?.trim()) return { ok: false, status: 0, error: '缺少能力提供方 id' };
      if (!endpoint?.startsWith('/') || endpoint.startsWith('//')) return { ok: false, status: 0, error: '端点必须是本机路径（以 / 开头）' };
      const { method = body === undefined ? 'GET' : 'POST', ...clientOpts } = opts;
      return call<T>(productId, endpoint, { method, ...(body !== undefined ? { body } : {}) }, clientOpts);
    },
  },
  momemo: {
    /** 语义检索：墨忆主进程持写锁并负责命中计数；这里只读消费结果。 */
    search(input: MomemoSearchInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<MomemoSearchResult>> {
      return call('momemo', FAMILY_API.momemo.search, { method: 'POST', body: input }, budget(opts, 30_000));
    },
    stats(opts: FamilyClientOptions = {}): Promise<FamilyResult<MomemoStats>> {
      return call('momemo', FAMILY_API.momemo.stats, {}, opts);
    },
  },
  mobridge: {
    /** 墨桥当前发布的可用模型。 */
    async listModels(opts: FamilyClientOptions = {}): Promise<FamilyResult<BridgeModel[]>> {
      const result = await call<{ data?: unknown }>('mobridge', FAMILY_API.mobridge.models, {}, opts);
      if (!result.ok) return result;
      const rows = Array.isArray(result.data?.data) ? result.data.data as Array<Record<string, unknown>> : null;
      if (!rows) return { ok: false, status: 200, error: '墨桥模型列表格式不符（缺 data 数组）' };
      const data = rows.flatMap(row => typeof row?.id === 'string' && row.id
        ? [{ id: row.id, ...(typeof row.name === 'string' ? { name: row.name } : {}) }]
        : []);
      if (!data.length) return { ok: false, status: 200, error: '墨桥当前没有可用模型（先在墨桥里点「检测全部」）' };
      return { ok: true, data };
    },
    /** OpenAI 兼容文本补全（非流式）。 */
    async chat(input: BridgeChatInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<BridgeChatResult>> {
      let model = input.model;
      if (!model) {
        // 显式走 familyApi（不依赖 this）：被解构成 const { chat } = familyApi.mobridge 时也能工作
        const models = await familyApi.mobridge.listModels(opts);
        if (!models.ok) return models;
        model = models.data[0].id;
      }
      const result = await callRaw<{ choices?: Array<{ message?: { content?: string } }> }>('mobridge', FAMILY_API.mobridge.chat, {
        method: 'POST',
        body: {
          model,
          messages: input.messages,
          temperature: input.temperature ?? 0,
          ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
        },
      }, budget(opts, 120_000));
      if (!result.ok) return result;
      const content = result.data.choices?.[0]?.message?.content ?? '';
      if (!content) return { ok: false, status: 200, error: '墨桥返回了空内容' };
      return { ok: true, data: { content, model: model! } };
    },
  },

  mofang: {
    /** 用墨坊当前启用的模型梳理已有知识点（摘要 + 重排 + 引用过滤）。 */
    refine(input: ContentRefineRequest, opts: FamilyClientOptions = {}): Promise<FamilyResult<ContentRefineResult>> {
      return call('mofang', FAMILY_API.mofang.refine, { method: 'POST', body: input }, budget(opts, 180_000));
    },
    /** 通用模型调用（家族统一通道）：家族产品的模型步骤一律经墨坊，墨坊只用自己当前启用的模型。 */
    chat(input: FamilyChatRequest, opts: FamilyClientOptions = {}): Promise<FamilyResult<FamilyChatResult>> {
      return call('mofang', FAMILY_API.mofang.chat, { method: 'POST', body: input }, budget(opts, 150_000));
    },
    /** 列出某工作目录下的全部会话（同目录多对话可切换，2026-12-08 定案）。 */
    async listSessions(workdir: string, opts: FamilyClientOptions = {}): Promise<FamilyResult<FamilySessionListResult>> {
      const result = await call<{ sessions?: unknown }>('mofang', FAMILY_API.mofang.sessions, {}, opts);
      if (!result.ok) return result;
      const rows = Array.isArray(result.data?.sessions) ? result.data.sessions as Array<Record<string, unknown>> : null;
      if (!rows) return { ok: false, status: 200, error: '墨坊会话列表格式不符（缺 sessions 数组）' };
      const wanted = workdir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const sessions = rows.flatMap(row => {
        const dir = String(row.workdir ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
        if (dir.toLowerCase() !== wanted) return [];
        return [{
          id: String(row.id ?? ''),
          title: String(row.title ?? ''),
          workdir: String(row.workdir ?? ''),
          message_count: Number(row.message_count ?? 0) || 0,
          created_at: String(row.created_at ?? ''),
          updated_at: String(row.updated_at ?? ''),
        }];
      });
      return { ok: true, data: { sessions } };
    },
    /** 幂等创建会话：同 workdir+title 已存在返回现有（existed=true），杜绝重复建工作空间。 */
    async createSession(input: FamilySessionCreateInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<FamilySessionCreateResult>> {
      return call('mofang', FAMILY_API.mofang.sessions, { method: 'POST', body: input }, opts);
    },
    /** 会话内追加一条用户内容并得到模型回复（上下文取自会话历史——一个数据源多次分析在同一会话延续）。 */
    sessionMessage(sessionId: string, input: FamilySessionMessageInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<FamilySessionMessageResult>> {
      const path = FAMILY_API.mofang.sessionMessages.replace(':id', encodeURIComponent(sessionId));
      return call('mofang', path, { method: 'POST', body: input }, budget(opts, 150_000));
    },
  },

  mokb: {
    getSettings(opts: FamilyClientOptions = {}): Promise<FamilyResult<KbSettings>> {
      return call('mokb', FAMILY_API.mokb.settingsGet, {}, opts);
    },
    async setSettings(settings: Partial<KbSettings>, opts: FamilyClientOptions = {}): Promise<FamilyResult<KbSettings>> {
      // 墨库的 settings-set 是整体覆盖：未传入的字段按当前值回补，避免把分片参数、通知开关冲掉。
      const current = await familyApi.mokb.getSettings(opts);
      if (!current.ok) return current;
      const merged = {
        sources: settings.sources ?? current.data.sources,
        chunking: settings.chunking ?? current.data.chunking,
        notifyEnabled: settings.notifyEnabled ?? current.data.notifyEnabled,
      };
      return call('mokb', FAMILY_API.mokb.settingsSet, { method: 'POST', body: merged }, opts);
    },
    /** 触发扫描（增量或全量）；扫描是重活，默认给 30s——超时后墨库侧扫描仍在后台进行。 */
    scan(input: KbScanInput = {}, opts: FamilyClientOptions = {}): Promise<FamilyResult<KbScanResult>> {
      return call('mokb', FAMILY_API.mokb.scan, { method: 'POST', body: { ...(input.prefixes ? { prefixes: input.prefixes } : {}), ...(input.mode ? { mode: input.mode } : {}) } }, budget(opts, 30_000));
    },
    search(input: KbSearchInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<Record<string, unknown>>> {
      const query = new URLSearchParams({ q: input.q });
      if (input.limit) query.set('limit', String(input.limit));
      if (input.prefixes) query.set('prefixes', input.prefixes);
      return call('mokb', `${FAMILY_API.mokb.search}?${query}`, {}, opts);
    },
    stats(opts: FamilyClientOptions = {}): Promise<FamilyResult<KbStats>> {
      return call('mokb', FAMILY_API.mokb.stats, {}, opts);
    },
    /** MCP 概览：kb + graph 两份，独立于既有 /api/stats 的兼容口径。 */
    mcpStats(opts: FamilyClientOptions = {}): Promise<FamilyResult<Record<string, unknown>>> {
      return call('mokb', FAMILY_API.mokb.mcpStats, {}, opts);
    },
    graph(docPath: string, hops: 1 | 2 = 2, opts: FamilyClientOptions = {}): Promise<FamilyResult<Record<string, unknown>>> {
      const query = new URLSearchParams({ docPath, hops: String(hops) });
      return call('mokb', `${FAMILY_API.mokb.graph}?${query}`, {}, opts);
    },
    timeline(docPath: string, opts: FamilyClientOptions = {}): Promise<FamilyResult<unknown>> {
      const query = new URLSearchParams({ docPath });
      return call('mokb', `${FAMILY_API.mokb.timeline}?${query}`, {}, opts);
    },
    duplicates(docPath?: string, opts: FamilyClientOptions = {}): Promise<FamilyResult<unknown>> {
      const query = new URLSearchParams();
      if (docPath) query.set('docPath', docPath);
      const suffix = query.toString();
      return call('mokb', `${FAMILY_API.mokb.duplicates}${suffix ? `?${suffix}` : ''}`, {}, opts);
    },
    gitHistory(docPath: string, opts: FamilyClientOptions = {}): Promise<FamilyResult<unknown>> {
      const query = new URLSearchParams({ docPath });
      return call('mokb', `${FAMILY_API.mokb.gitHistory}?${query}`, {}, opts);
    },
    /**
     * 家族沉淀（V23）：把本产品的产物（记忆/账本/产物——都是文件）复制进墨库的沉淀层，
     * 墨库随即分片、索引、入版本、连图谱。**这是墨库从"墨忆的附属"变成"家族共同沉淀层"的入口。**
     * 幂等：同产品同内容重复调用不制造副本（墨库侧按内容指纹判定）。
     */
    deposit(input: KbDepositInput, opts: FamilyClientOptions = {}): Promise<FamilyResult<KbDepositResult>> {
      return call('mokb', FAMILY_API.mokb.deposit, { method: 'POST', body: input }, budget(opts, 60_000));
    },
  },

  molens: {
    /** 账本健康：status = healthy | degraded | no_data。 */
    health(windowHours?: number, opts: FamilyClientOptions = {}): Promise<FamilyResult<LedgerHealth>> {
      const query = windowHours ? `?windowHours=${Math.round(windowHours)}` : '';
      return call('molens', `${FAMILY_API.molens.health}${query}`, {}, opts);
    },
    summary(days?: number, opts: FamilyClientOptions = {}): Promise<FamilyResult<LedgerSummary>> {
      const query = days ? `?days=${Math.round(days)}` : '';
      return call('molens', `${FAMILY_API.molens.summary}${query}`, {}, opts);
    },
  },

  mochannel: {
    /** 把链接或本地路径交给墨渠（接入后进入墨渠自己的管线，决策门仍由用户在墨渠里完成）。 */
    ingest(sources: string | string[], opts: FamilyClientOptions = {}): Promise<FamilyResult<ChannelIngestResult>> {
      return call('mochannel', FAMILY_API.mochannel.ingest, { method: 'POST', body: { sources: Array.isArray(sources) ? sources : [sources] } }, opts);
    },
  },
};
