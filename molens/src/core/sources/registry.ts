// 来源能力注册表 + 本机只读扫描器 + 自定义来源配置（2026-12-24 重构）。
// 四层采集架构：L1 通用入站（inbound JSONL）/ L2 本机只读扫描 / L3 专用适配器 / L4 自定义配置。
// 红线：扫描严格只读、候选默认关闭、须用户显式启用、不上传任何扫描结果。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

export type Granularity = 'single' | 'daily' | 'delta';
export type Capability = 'latency' | 'cost' | 'httpStatus' | 'errorText' | 'cacheTokens'
  | 'reasoningTokens' | 'sessionId' | 'calls' | 'backfill';

export interface SourceDescriptor {
  id: string;
  label: string;
  kind: 'inbound' | 'adapter' | 'custom';
  granularity: Granularity;
  capabilities: Capability[];
  readOnly: true;
  enabled: boolean;
  /** 仅用于展示与诊断；永不写入。 */
  paths: string[];
  note?: string;
  lastCollected?: string | null;
  /** 专用只读适配器已实现并注册（本机检测到数据时自动采集）。 */
  adapterImplemented?: boolean;
  /** 实测本机无 token 用量字段。 */
  noUsage?: boolean;
  /** 用量口径：精确 usage / 估算上下文 / 无用量。 */
  usageKind?: 'exact' | 'estimated' | 'none';
}

export interface CustomSourceConfig {
  id: string;
  label: string;
  format: 'jsonl' | 'json' | 'sqlite';
  path: string;
  /** 字段映射：标准 CallEvent 字段 → 源文件字段名。 */
  mapping?: Record<string, string>;
  /** 复用的适配器行解析模板 id（如 codearts / qwen / zcode / minimax / lingxi / autoclaw）。 */
  adapterId?: string;
  granularity: Granularity;
  enabled: boolean;
}

export interface SourceDoc {
  version: number;
  custom: CustomSourceConfig[];
  /** 用户显式启用的候选来源 id（扫描器发现的默认不启用）。 */
  enabledCandidates: string[];
}

export const BUILTIN_SOURCES: SourceDescriptor[] = [
  {
    id: 'bridge', label: '墨桥（模型通路）', kind: 'inbound', granularity: 'single',
    capabilities: ['latency', 'httpStatus', 'errorText', 'cacheTokens'],
    readOnly: true, enabled: true, paths: ['inbound/bridge/*.jsonl'],
    note: '墨桥是数据面通路，非 Agent；每次转发由 ledger-hook 上报',
  },
  {
    id: 'mofang', label: '墨坊 MoForge', kind: 'adapter', granularity: 'delta',
    capabilities: ['sessionId', 'cacheTokens'],
    readOnly: true, enabled: true, paths: ['~/.mofang/sessions.db'],
    note: 'usage_stats 累计差额，无单次延迟与成本',
  },
  {
    id: 'dsh', label: 'DSH', kind: 'adapter', granularity: 'daily',
    capabilities: ['cost', 'calls', 'cacheTokens', 'reasoningTokens', 'backfill'],
    readOnly: true, enabled: true, paths: ['~/.dsh/dsh-usage/usage-ledger.json'],
    note: '按日聚合，含真实 cost 与 calls，无单次延迟',
  },
  {
    id: 'workbuddy', label: 'WorkBuddy', kind: 'adapter', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.workbuddy/projects/*/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl providerData.rawUsage 精确统计，毫秒时间戳与 prompt_tokens_details.cached_tokens；实测本机 39,177 条）',
  },
  {
    id: 'claude', label: 'Claude Code', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.claude/projects/*/sessions-index.json'],
    note: '专用只读适配器已实现（会话 jsonl message.usage 四字段）；本机检测到数据后自动采集',
  },
  {
    id: 'codex', label: 'Codex', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.codex/sessions/**/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl payload.usage 精确 usage，含缓存读/写与推理 token）；本机检测到数据后自动采集',
  },
  {
    id: 'atomcode', label: 'AtomCode', kind: 'adapter', granularity: 'delta',
    capabilities: ['sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.atomcode/datalog/bill-*/*.jsonl'],
    note: '专用只读适配器已实现（estimated_tokens 累计差额）；口径为上下文估算，非精确 API usage，输入/输出未拆分',
  },
  {
    id: 'qoder', label: 'Qoder', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qoder/shared_client/cache/db/local.db'],
    note: '专用只读适配器已实现（chat_message.token_info 精确 prompt/completion/cached_tokens）',
  },
  {
    id: 'qoder-cn', label: 'Qoder CN', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qoder-cn/projects/**/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl message.usage：input/output/cache_read/cache_creation）；已排除同目录下的 QoderWork CN 会话',
  },
  {
    id: 'qoderwork-cn', label: 'QoderWork CN', kind: 'adapter', granularity: 'single',
    capabilities: [], readOnly: true, enabled: false, adapterImplemented: false,
    paths: ['~/.qoder-cn/projects/*qoderworkcn-workspace*/*.jsonl'],
    note: '会话只有积分（usage.credits）、四项 token 全为 0；按 token-first 暂不采集，单列来源避免混入 Qoder CN',
  },
  {
    id: 'codearts', label: 'CodeArts', kind: 'adapter', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.codearts/kernel/sessions/*/*/history.jsonl'],
    note: '专用只读适配器已实现（token_usage：prompt/completion/reasoning/cached_tokens），本机检测到数据后自动采集',
  },
  {
    id: 'qwen', label: '千问', kind: 'adapter', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qwen/projects/*/chats/*.jsonl'],
    note: '专用只读适配器已实现（input/output/cached/thoughts_token_count 与 duration_ms）',
  },
  {
    id: 'zcode', label: 'ZCode', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.zcode/cli/db/db.sqlite'],
    note: '专用只读适配器已实现（model_usage 表逐次精确 input/output/缓存读）',
  },
  {
    id: 'minimax', label: 'MiniMax Code', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.minimax/v2/sessions/**/messages.jsonl'],
    note: '专用只读适配器已实现（message.usage：input/output/cacheRead/cacheWrite）',
  },
  {
    id: 'lingxi', label: 'WPS 灵犀', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['%APPDATA%/WPS 灵犀/app-server-data/state/accounts/*/sessions/*/rollout.jsonl'],
    note: '专用只读适配器已实现（rollout.jsonl llm.response.data.usage 精确用量）；2026-12-28 起只管 WPS 灵犀自己',
  },
  {
    id: 'xiaohuanxiong', label: '商汤小浣熊', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['~/.office-raccoon/agent/sessions/*/session.jsonl'],
    note: '专用只读适配器已实现（assistant/message 的 usage：prompt/completion 精确用量；口径同它自己「用量监控」面板的「主流程」）；模型名取自 request/header 行',
  },
  {
    id: 'autoclaw', label: 'AutoClaw', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.openclaw-autoclaw/agents/*/sessions/*.jsonl'],
    note: '专用只读适配器已实现（message.usage：input/output/cacheRead/cacheWrite），零用量错误行不造事件',
  },
  {
    id: 'cagent', label: 'cagent', kind: 'adapter', granularity: 'single',
    capabilities: ['sessionId', 'cost', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.cagent/session.db'],
    note: '专用只读适配器已实现（sessions 表会话级 input/output/cost 汇总，非逐次请求计量）',
  },
  {
    id: 'marvis', label: 'Marvis', kind: 'adapter', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.marvis/database/data.db'],
    note: '专用只读适配器已实现（llm_token_usage 表逐日精确 input/output/thinking/cached）',
  },
  {
    id: 'lingma', label: '灵码 Lingma', kind: 'adapter', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.lingma/cache/db/local.db'],
    note: '专用只读适配器已实现（chat_message.token_info 精确 prompt/completion/cached_tokens）',
  },
];

export interface CandidatePattern {
  id: string;
  label: string;
  dirs: string[];
  /** 候选数据文件类型提示（只读探测展示，不自动读取内容）。 */
  files?: string[];
}

/** 本机常见 AI Agent 候选目录特征（2026-12-24 v1.1 扩至 35+，只读探测，不读取内容、不修改文件）。 */
export const CANDIDATE_PATTERNS: CandidatePattern[] = [
  { id: 'mofang', label: '墨坊 MoForge', dirs: ['.moforge', '.ai-coding-tool'], files: ['sessions.db'] },
  { id: 'dsh', label: 'DSH', dirs: ['.dsh'], files: ['dsh-usage/usage-ledger.json', 'storages/cost-meter/ledger.json'] },
  { id: 'workbuddy', label: 'WorkBuddy', dirs: ['.workbuddy', 'WorkBuddy'], files: ['projects/*/*.jsonl（rawUsage 精确统计）'] },
  { id: 'qoder', label: 'Qoder', dirs: ['.qoder', '.qoder-cli', 'Qoder'], files: ['shared_client/cache/db/local.db（chat_message.token_info）'] },
  { id: 'qoder-cn', label: 'Qoder CN', dirs: ['.qoder-cn', 'Qoder CN'], files: ['projects/*/*.jsonl（message.usage）'] },
  { id: 'trae', label: 'TRAE CN', dirs: ['.trae-cn', '.trae', 'Trae CN'] },
  { id: 'chatbox', label: 'Chatbox', dirs: ['xyz.chatboxapp.app'] },
  { id: 'ollama', label: 'Ollama', dirs: ['.ollama', 'Ollama'], files: ['(本地模型服务，非用量账本)'] },
  { id: 'anythingllm', label: 'AnythingLLM', dirs: ['anythingllm-desktop'] },
  { id: 'codearts', label: 'CodeArts', dirs: ['.codearts', 'codearts'], files: ['kernel/sessions/.session-repair.v1'] },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', dirs: ['@deepseek-ai', '@deepseek-aidsh-desktop-updater'] },
  { id: 'qwen', label: '千问', dirs: ['.qwen', '.qwen-agent'] },
  { id: 'zcode', label: 'ZCode', dirs: ['.zcode', 'ZCode'], files: ['backup/*/tables.sqlite'] },
  { id: 'doubao', label: '豆包', dirs: ['Doubao', 'DoubaoLinkRouter'] },
  { id: 'monkeycode', label: 'MonkeyCode', dirs: ['com.chaitin.baizhi.monkeycode'] },
  { id: 'marvis', label: 'Marvis', dirs: ['.marvis', 'marvis', 'Marvis'] },
  { id: 'lingxi', label: 'WPS 灵犀 / 小浣熊', dirs: ['.office-raccoon', 'WPS 灵犀', 'lingxi'], files: ['user-data/local-chat.sqlite3', 'user-data/change_history.db'] },
  { id: 'autoclaw', label: 'AutoClaw', dirs: ['.openclaw-autoclaw', '.openclaw', 'AutoClaw-official', 'AutoClaw'], files: ['memory/main.sqlite', 'state/openclaw.sqlite'] },
  { id: 'minimax', label: 'MiniMax Code', dirs: ['.minimax', 'MiniMax'], files: ['bunny/data/bunny.sqlite', 'v2/sqlite/runtime-state.sqlite'] },
  { id: 'teleagent', label: 'TeleAgent', dirs: ['TeleAgent'] },
  { id: 'claude', label: 'Claude Code', dirs: ['.claude'], files: ['projects/*/sessions-index.json'] },
  { id: 'codex', label: 'Codex', dirs: ['.codex'], files: ['sessions/**/*.jsonl'] },
  { id: 'atomcode', label: 'AtomCode', dirs: ['.atomcode', 'AtomCode'], files: ['datalog/bill-*/*.jsonl'] },
  { id: 'lingma', label: '灵码 Lingma', dirs: ['.lingma'], files: ['cache/db/local.db'] },
  { id: 'cagent', label: 'cagent', dirs: ['.cagent'], files: ['session.db', 'tui_state.db'] },
  { id: 'joycode', label: 'JoyCode', dirs: ['.joycode', '.joycode-editor', 'joyCoder'] },
  { id: 'gemini', label: 'Gemini CLI', dirs: ['.gemini'] },
  { id: 'cursor', label: 'Cursor', dirs: ['.cursor', 'Cursor'] },
  { id: 'kimi', label: 'Kimi', dirs: ['.kimi', '.kimi-webbridge'] },
  { id: 'workbuddy-ai', label: 'WorkBuddy AI', dirs: ['.workbuddy-ai'] },
  { id: 'opencode', label: 'OpenCode', dirs: ['.opencode', 'opencode'] },
  { id: 'lingma', label: '灵码 Lingma', dirs: ['.lingma', 'Tongyi Lingma'], files: ['cache/db/local.db'] },
  { id: 'codebuddy', label: 'CodeBuddy', dirs: ['.codebuddy'] },
  { id: 'copilot', label: 'Copilot', dirs: ['.copilot'] },
  { id: 'agents', label: 'Agents 目录', dirs: ['.agents', '.cagent'] },
  { id: 'air', label: 'Air', dirs: ['.air'] },
  { id: 'iflow', label: 'iFlow', dirs: ['.iflow'] },
  { id: 'qmind', label: 'QMind', dirs: ['.qmind'] },
];

/** 来源注册表落盘路径（dataDir/sources.json）。 */
export function sourcesFileOf(dataDir: string): string {
  return path.join(dataDir, 'sources.json');
}

/** 空来源文档（无自定义来源、无启用候选）。 */
export function emptySourceDoc(): SourceDoc {
  return { version: 1, custom: [], enabledCandidates: [] };
}

/** 读来源文档；缺文件/坏 JSON → 空文档，只保留 id/path 合法的自定义来源。 */
export async function loadSourceDoc(dataDir: string): Promise<SourceDoc> {
  const raw = await fs.readFile(sourcesFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return emptySourceDoc();
  try {
    const parsed = JSON.parse(raw) as Partial<SourceDoc>;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      custom: Array.isArray(parsed.custom) ? parsed.custom.filter(c => c && typeof c.path === 'string' && typeof c.id === 'string') : [],
      enabledCandidates: Array.isArray(parsed.enabledCandidates) ? parsed.enabledCandidates.filter(x => typeof x === 'string') : [],
    };
  } catch { return emptySourceDoc(); }
}

/** 写来源文档，返回实际写入的内容。 */
export async function saveSourceDoc(dataDir: string, doc: SourceDoc): Promise<SourceDoc> {
  const clean: SourceDoc = {
    version: typeof doc.version === 'number' ? doc.version : 1,
    custom: Array.isArray(doc.custom) ? doc.custom : [],
    enabledCandidates: Array.isArray(doc.enabledCandidates) ? doc.enabledCandidates : [],
  };
  await atomicWrite(sourcesFileOf(dataDir), JSON.stringify(clean, null, 2));
  return clean;
}

/** 只读扫描候选目录：只检查存在性，不读取其内部数据。 */
export async function discoverLocalSources(extraRoots: string[] = []): Promise<Array<{ id: string; label: string; path: string }>> {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const roots = [home, appData, ...extraRoots];
  const found = new Map<string, { id: string; label: string; path: string }>();
  for (const root of roots) {
    if (!root) continue;
    for (const pattern of CANDIDATE_PATTERNS) {
      if (found.has(pattern.id)) continue;
      for (const dir of pattern.dirs) {
        const candidate = path.join(root, dir);
        try {
          const stat = await fs.stat(candidate);
          if (stat.isDirectory()) { found.set(pattern.id, { id: pattern.id, label: pattern.label, path: candidate }); break; }
        } catch { /* 不存在是常态，静默跳过 */ }
      }
    }
  }
  return [...found.values()];
}

/** 汇总内置 + 自定义 + 已启用候选的来源视图。 */
/** 实测无 token 用量账本的目录（只读探测过，不臆造映射、不造事件）。 */
const NO_USAGE_IDS = new Set([
  'trae', 'ollama', 'doubao', 'lingma-ide', 'joycode', 'gemini', 'iflow',
  'chatbox', 'anythingllm', 'codebuddy', 'copilot', 'agents', 'air', 'qmind', 'workbuddy-ai',
]);

/** 用量口径单一真源：驱动「用量状态」列。 */
const USAGE_KIND: Record<string, 'exact' | 'estimated' | 'none'> = {
  bridge: 'exact', mofang: 'estimated', dsh: 'exact', workbuddy: 'exact', claude: 'exact',
  codex: 'exact', atomcode: 'estimated', qoder: 'exact', 'qoder-cn': 'exact', codearts: 'exact', qwen: 'exact',
  zcode: 'exact', minimax: 'exact', lingxi: 'exact', autoclaw: 'exact',
  cagent: 'exact', marvis: 'exact', lingma: 'exact', xiaohuanxiong: 'exact',
};

/** 内置来源 + 本机探测候选 + 自定义来源合并为设置页的来源列表（探测候选默认关闭）。 */
export function listSources(doc: SourceDoc, candidates: Array<{ id: string; label: string; path: string }> = []): SourceDescriptor[] {
  const list = BUILTIN_SOURCES.map(s => ({
    ...s, paths: [...s.paths],
    usageKind: USAGE_KIND[s.id] ?? 'none',
    noUsage: (USAGE_KIND[s.id] ?? 'none') === 'none',
  }));
  for (const c of candidates) {
    if (list.some(s => s.id === c.id)) continue;
    list.push({
      id: c.id, label: c.label, kind: 'custom', granularity: 'single',
      capabilities: [], readOnly: true, enabled: doc.enabledCandidates.includes(c.id),
      paths: [c.path], note: NO_USAGE_IDS.has(c.id) ? '本机只读探测未发现 token 用量字段，不造事件' : '本机只读扫描发现，默认关闭，须手动启用',
      noUsage: NO_USAGE_IDS.has(c.id),
      usageKind: USAGE_KIND[c.id] ?? 'none',
      adapterImplemented: false,
    });
  }
  for (const custom of doc.custom) {
    list.push({
      id: custom.id, label: custom.label, kind: 'custom', granularity: custom.granularity,
      capabilities: [], readOnly: true, enabled: custom.enabled,
      paths: [custom.path], note: `自定义来源（${custom.format}）`, noUsage: false, usageKind: 'exact', adapterImplemented: false,
    });
  }
  return list;
}

/** 只读探测全部命中路径与候选数据文件模板（用于设置页展示本机真实路径）。 */
export async function discoverLocalSourcesDetailed(extraRoots: string[] = []): Promise<Array<{ id: string; label: string; paths: string[]; files: string[] }>> {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roots = [home, appData, localAppData, ...extraRoots];
  const out: Array<{ id: string; label: string; paths: string[]; files: string[] }> = [];
  for (const pattern of CANDIDATE_PATTERNS) {
    const paths: string[] = [];
    for (const root of roots) {
      if (!root) continue;
      for (const dir of pattern.dirs) {
        const candidate = path.join(root, dir);
        try {
          const stat = await fs.stat(candidate);
          if (stat.isDirectory()) { paths.push(candidate); break; }
        } catch { /* 不存在是常态 */ }
      }
    }
    if (paths.length) out.push({ id: pattern.id, label: pattern.label, paths, files: pattern.files ?? [] });
  }
  return out;
}

/** 能力项 → 中文标签（设置页展示用）。 */
export function capabilityLabel(c: Capability): string {
  return {
    latency: '延迟', cost: '成本', httpStatus: 'HTTP 状态', errorText: '错误原文',
    cacheTokens: '缓存 Token', reasoningTokens: '推理 Token', sessionId: '会话',
    calls: '真实次数', backfill: '可回填',
  }[c];
}
