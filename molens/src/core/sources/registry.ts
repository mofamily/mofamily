// 来源能力注册表 + 本机只读扫描器 + 自定义来源配置（2026-12-24 重构）。
// 四层采集架构：L1 通用入站（inbound JSONL）/ L2 本机只读扫描 / L3 专用适配器 / L4 自定义配置。
// 红线：扫描严格只读、候选默认关闭、须用户显式启用、不上传任何扫描结果。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import { homeOf, appDataOf, localAppDataOf } from './env-paths.ts';
import { discoverTraeCacheRoots, traeArchiveDir, traeDataDirOf } from './trae-archive.ts';

export type Granularity = 'single' | 'daily' | 'delta';
export type AgentType = 'cli' | 'desktop' | 'web';
export type Capability = 'latency' | 'cost' | 'httpStatus' | 'errorText' | 'cacheTokens'
  | 'reasoningTokens' | 'sessionId' | 'calls' | 'backfill';

export interface SourceDescriptor {
  id: string;
  label: string;
  kind: 'inbound' | 'adapter' | 'custom';
  /** agent 形态：CLI 命令行 / 桌面端应用 / Web 版 / 通路（非 agent）。 */
  agentType: AgentType;
  /** CLI 类 Agent 的启动命令（桌面端/Web/通路为 undefined）。 */
  startupCommand?: string;
  granularity: Granularity;
  capabilities: Capability[];
  readOnly: true;
  enabled: boolean;
  paths: string[];
  note?: string;
  lastCollected?: string | null;
  adapterImplemented?: boolean;
  noUsage?: boolean;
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
    id: 'bridge', label: '墨桥 MoBridge', kind: 'inbound', agentType: 'desktop', granularity: 'single',
    capabilities: ['latency', 'httpStatus', 'errorText', 'cacheTokens'],
    readOnly: true, enabled: true, paths: ['inbound/bridge/*.jsonl'],
    note: '桌面端应用（Electron），数据面通路；每次转发由 ledger-hook 上报',
  },
  {
    id: 'mofang', label: '墨坊 MoForge', kind: 'adapter', agentType: 'desktop', granularity: 'delta',
    capabilities: ['sessionId', 'cacheTokens'],
    readOnly: true, enabled: true, paths: ['~/.moforge/sessions.db'],
    note: 'usage_stats 累计差额，无单次延迟与成本',
  },
  {
    id: 'dsh', label: 'DSH', kind: 'adapter', agentType: 'desktop', granularity: 'daily',
    capabilities: ['cost', 'calls', 'cacheTokens', 'reasoningTokens', 'backfill'],
    readOnly: true, enabled: true, paths: ['~/.dsh/dsh-usage/usage-ledger.json'],
    note: '按日聚合，含真实 cost 与 calls，无单次延迟',
  },
  {
    id: 'workbuddy', label: 'WorkBuddy', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.workbuddy/projects/*/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl providerData.rawUsage 精确统计，毫秒时间戳与 prompt_tokens_details.cached_tokens；实测本机 39,177 条）',
  },
  {
    id: 'claude', label: 'Claude Code', kind: 'adapter', agentType: 'cli', startupCommand: 'claude', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.claude/projects/*/sessions-index.json'],
    note: '专用只读适配器已实现（会话 jsonl message.usage 四字段）；本机检测到数据后自动采集',
  },
  {
    id: 'codex', label: 'Codex', kind: 'adapter', agentType: 'cli', startupCommand: 'codex', granularity: 'single',
    capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.codex/sessions/**/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl payload.usage 精确 usage，含缓存读/写与推理 token）；本机检测到数据后自动采集',
  },
  {
    id: 'atomcode', label: 'AtomCode', kind: 'adapter', agentType: 'cli', startupCommand: 'atomcode', granularity: 'single',
    capabilities: ['latency', 'cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['~/.atomcode/sessions/*/*.events', '~/.atomcode/sessions/*/*.index', '~/.atomcode/sessions/*/*.jsonl', '~/.atomcode/sessions/*/*.meta', '~/.atomcode/sessions/*/*.snapshot'],
    note: '专用只读适配器已实现（.events 每轮 usage：prompt/completion/cached 精确计量，prompt 含 cached；events 被压缩时回退 .index turn_stats + bill 文件名时间戳；旧会话 .meta turn_stats / .snapshot meta.tokens；含模型/耗时，历史可全量回填）',
  },
  {
    id: 'qoder', label: 'Qoder', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qoder/shared_client/cache/db/local.db'],
    note: '专用只读适配器已实现（chat_message.token_info 精确 prompt/completion/cached_tokens）',
  },
  {
    id: 'qoder-cn', label: 'Qoder CN', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qoder-cn/projects/**/*.jsonl'],
    note: '专用只读适配器已实现（会话 jsonl message.usage：input/output/cache_read/cache_creation）；已排除同目录下的 QoderWork CN 会话',
  },
  {
    id: 'qoderwork-cn', label: 'QoderWork CN', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: [], readOnly: true, enabled: false, adapterImplemented: false,
    paths: ['~/.qoder-cn/projects/*qoderworkcn-workspace*/*.jsonl'],
    note: '会话只有积分（usage.credits）、四项 token 全为 0；按 token-first 暂不采集，单列来源避免混入 Qoder CN',
  },
  {
    id: 'codearts', label: 'CodeArts', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.codearts/kernel/sessions/*/*/history.jsonl'],
    note: '专用只读适配器已实现（token_usage：prompt/completion/reasoning/cached_tokens），本机检测到数据后自动采集',
  },
  {
    id: 'qwen', label: '千问 CLI', kind: 'adapter', agentType: 'cli', startupCommand: 'qwen', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.qwen/projects/*/chats/*.jsonl'],
    note: '专用只读适配器已实现（Qwen Code CLI：input/output/cached/thoughts_token_count 与 duration_ms；input_token_count 已含缓存读，INCLUSIVE 口径）',
  },
  {
    id: 'qianwen', label: '千问客户端', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['%LOCALAPPDATA%/Qianwen/User Data/qwen-agent/*/projects/*/sessions/*/thread-events.jsonl'],
    note: '专用只读适配器已实现（千问 PC 客户端 qwen-agent 会话 thread-events.jsonl 的 usage 项：input/output/cache_read_input_tokens/cache_creation_input_tokens 与 model；input_tokens 不含缓存读/写，EXCLUSIVE 口径；普通网页问答不落本地 token，故本来源只覆盖客户端 agent 会话）',
  },
  {
    id: 'zcode', label: 'ZCode', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.zcode/cli/db/db.sqlite'],
    note: '专用只读适配器已实现（model_usage 表逐次精确 input/output/缓存读）',
  },
  {
    id: 'minimax', label: 'MiniMax Code', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.minimax/v2/sessions/**/messages.jsonl'],
    note: '专用只读适配器已实现（message.usage：input/output/cacheRead/cacheWrite）',
  },
  {
    id: 'lingxi', label: 'WPS 灵犀', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['%APPDATA%/WPS 灵犀/app-server-data/state/accounts/*/sessions/*/rollout.jsonl'],
    note: '专用只读适配器已实现（rollout.jsonl llm.response.data.usage 精确用量）；2026-12-28 起只管 WPS 灵犀自己',
  },
  {
    id: 'xiaohuanxiong', label: '商汤小浣熊', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['~/.office-raccoon/agent/sessions/*/session.jsonl'],
    note: '专用只读适配器已实现（assistant/message 的 usage：prompt/completion 精确用量；口径同它自己「用量监控」面板的「主流程」）；模型名取自 request/header 行；俗称「番茄小浣熊」（搜「番茄」也能找到本行）',
  },
  {
    id: 'autoclaw', label: 'AutoClaw', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['%APPDATA%/AutoClaw-official/accounts/*/runtime/traces/*/transcript-*.jsonl', '~/.openclaw-autoclaw/agents/*/sessions/*.jsonl'],
    note: '专用只读适配器已实现：官方版读 transcript-*.jsonl（payload.data.usage，input/cacheRead 为累计值 ⇒ 换算成当次增量；trace-*.jsonl 与 answer 汇总行不取）；旧版 message.usage 照读',
  },
  {
    id: 'cagent', label: 'cagent', kind: 'adapter', agentType: 'cli', startupCommand: 'cagent', granularity: 'single',
    capabilities: ['sessionId', 'cost', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.cagent/session.db'],
    note: '专用只读适配器已实现（sessions 表会话级 input/output/cost 汇总，非逐次请求计量）',
  },
  {
    id: 'marvis', label: 'Marvis', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.marvis/database/data.db'],
    note: '专用只读适配器已实现（llm_token_usage 表逐日精确 input/output/thinking/cached）',
  },
  {
    id: 'lingma', label: '灵码 Lingma', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact', paths: ['~/.lingma/cache/db/local.db'],
    note: '专用只读适配器已实现（chat_message.token_info 精确 prompt/completion/cached_tokens）',
  },
  {
    id: 'pi', label: 'Pi', kind: 'adapter', agentType: 'cli', startupCommand: 'pi', granularity: 'single',
    capabilities: ['cacheTokens', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.pi/agent/sessions/**/*.jsonl'],
    note: '专用只读适配器已实现（message.usage：input/output/cacheRead/cacheWrite/totalTokens/cost，provider+model 逐条）',
  },
  {
    id: 'iflow', label: 'iFlow', kind: 'adapter', agentType: 'cli', startupCommand: 'iflow', granularity: 'single',
    capabilities: ['backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, paths: ['~/.iflow/projects/**/session-*.jsonl'],
    note: '专用只读适配器已实现（message.usage：input_tokens/output_tokens，含 model/stop_reason）',
  },
  {
    id: 'teleagent', label: 'TeleAgent', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['latency', 'cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['~/.local/share/TeleAgent/users/*/teleagent.db'],
    note: '专用只读适配器已实现（message 表 assistant 行 tokens：input 已含 cache.read、output 含 reasoning，逐次调用精确计量；含模型/耗时/会话；WAL 帧合并读取最新写入）',
  },
  {
    id: 'trae', label: 'Trae', kind: 'adapter', agentType: 'desktop', granularity: 'single',
    capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true,
    paths: ['~/.trae-cn/hub_event_cache/TraeCode/*/*.jsonl', '~/.trae-cn/hub_event_cache/TraeWork/*/*.jsonl', '<数据目录>/trae-archive/**/*.jsonl'],
    note: '专用只读适配器已实现（hub_event_cache 的 token_usage 事件：prompt/completion/reasoning/cache_read/cache_creation；⚠️ 临时缓存任务结束会被 Trae 删除 ⇒ 主进程常驻归档器只复制完整行到 <dataDir>/trae-archive，删除后仍可回读；源目录按当前用户 home 动态发现，可换机）',
  },
  {
    id: 'deveco', label: '华为 DevEco Code', kind: 'adapter', agentType: 'cli', startupCommand: 'deveco', granularity: 'single',
    capabilities: ['latency', 'cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
    readOnly: true, enabled: false, adapterImplemented: true, usageKind: 'exact',
    paths: ['~/.local/share/deveco/deveco.db'],
    note: '专用只读适配器已实现（DevEco Code CLI 0.1.7 的 SQLite message 表 assistant 行 tokens：input 不含缓存读/写 EXCLUSIVE；tokensOut=output+reasoning 与 tokens.total 对齐；WAL 帧合并读取最新写入；cost 实测恒 0 不当作已计价）',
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
  { id: 'trae', label: 'Trae', dirs: ['.trae-cn', '.trae', 'Trae CN'], files: ['hub_event_cache/TraeCode/*/*.jsonl（token_usage）'] },
  { id: 'chatbox', label: 'Chatbox', dirs: ['xyz.chatboxapp.app'] },
  { id: 'ollama', label: 'Ollama', dirs: ['.ollama', 'Ollama'], files: ['(本地模型服务，非用量账本)'] },
  { id: 'anythingllm', label: 'AnythingLLM', dirs: ['anythingllm-desktop'] },
  { id: 'codearts', label: 'CodeArts', dirs: ['.codearts', 'codearts'], files: ['kernel/sessions/.session-repair.v1'] },
  { id: 'deepseek-harness', label: 'DeepSeek Harness', dirs: ['@deepseek-ai', '@deepseek-aidsh-desktop-updater'] },
  { id: 'qwen', label: '千问 CLI', dirs: ['.qwen', '.qwen-agent'] },
  { id: 'qianwen', label: '千问客户端', dirs: ['Qianwen'], files: ['User Data/qwen-agent/*/projects/*/sessions/*/thread-events.jsonl（usage 项）'] },
  { id: 'zcode', label: 'ZCode', dirs: ['.zcode', 'ZCode'], files: ['backup/*/tables.sqlite'] },
  { id: 'doubao', label: '豆包', dirs: ['Doubao', 'DoubaoLinkRouter'],
    files: ['User Data/Default/.doubao/agent_mode/workspace/.sessions/*/agents/*/system/trajectory.jsonl（只有对话内容，无 usage）',
            'User Data/Default/AhaDatabase/…/im/data.sqlite（加密库）'] },
  { id: 'monkeycode', label: 'MonkeyCode', dirs: ['com.chaitin.baizhi.monkeycode'] },
  { id: 'marvis', label: 'Marvis', dirs: ['.marvis', 'marvis', 'Marvis'] },
  { id: 'lingxi', label: 'WPS 灵犀', dirs: ['WPS 灵犀', 'lingxi'], files: ['app-server-data/state/accounts/**/rollout.jsonl'] },
  { id: 'xiaohuanxiong', label: '商汤小浣熊', dirs: ['.office-raccoon'], files: ['agent/sessions/*/session.jsonl'] },
  { id: 'autoclaw', label: 'AutoClaw', dirs: ['.openclaw-autoclaw', '.openclaw', 'AutoClaw-official', 'AutoClaw'], files: ['memory/main.sqlite', 'state/openclaw.sqlite'] },
  { id: 'minimax', label: 'MiniMax Code', dirs: ['.minimax', 'MiniMax'], files: ['bunny/data/bunny.sqlite', 'v2/sqlite/runtime-state.sqlite'] },
  { id: 'teleagent', label: 'TeleAgent', dirs: ['TeleAgent', '.local/share/TeleAgent'], files: ['users/*/teleagent.db'] },
  { id: 'claude', label: 'Claude Code', dirs: ['.claude'], files: ['projects/*/*.jsonl'] },
  { id: 'codex', label: 'Codex', dirs: ['.codex'], files: ['sessions/**/*.jsonl'] },
  { id: 'atomcode', label: 'AtomCode', dirs: ['.atomcode', 'AtomCode'], files: ['sessions/*/*.events', 'sessions/*/*.jsonl'] },
  { id: 'cagent', label: 'cagent', dirs: ['.cagent'], files: ['session.db', 'tui_state.db'] },
  { id: 'joycode', label: 'JoyCode', dirs: ['.joycode', '.joycode-editor', 'joyCoder'] },
  { id: 'gemini', label: 'Gemini CLI', dirs: ['.gemini'] },
  { id: 'kimi', label: 'Kimi', dirs: ['.kimi', '.kimi-webbridge'] },
  { id: 'workbuddy-ai', label: 'WorkBuddy AI', dirs: ['.workbuddy-ai'] },
  { id: 'opencode', label: 'OpenCode', dirs: ['.opencode', 'opencode'] },
  { id: 'lingma', label: '灵码 Lingma', dirs: ['.lingma', 'Tongyi Lingma'], files: ['cache/db/local.db'] },
  { id: 'codebuddy', label: 'CodeBuddy', dirs: ['.codebuddy'] },
  { id: 'copilot', label: 'Copilot', dirs: ['.copilot'] },
  { id: 'agents', label: 'Agents 目录', dirs: ['.agents'] },
  { id: 'air', label: 'Air', dirs: ['.air'] },
  { id: 'iflow', label: 'iFlow', dirs: ['.iflow'] },
  { id: 'qmind', label: 'QMind', dirs: ['.qmind'] },
  { id: 'pi', label: 'Pi', dirs: ['.pi'], files: ['agent/sessions/**/*.jsonl（message.usage：input/output/cacheRead/cacheWrite/totalTokens/cost）'] },
  { id: 'deveco', label: '华为 DevEco Code', dirs: ['.local/share/deveco'], files: ['deveco.db（message 表 assistant tokens，WAL 合并读取）'] },
  { id: 'xinliu', label: '心流', dirs: ['.xinliu', '.flow'], files: ['sessions/*.jsonl'] },
  { id: 'xiaomi', label: '小米 CLI', dirs: ['.xiaomi', '.miai'], files: ['sessions/*.jsonl'] },
  { id: 'deepseek-harness-web', label: 'DeepSeek Harness Web', dirs: ['.deepseek-harness-web'], files: ['usage-ledger.json'] },
  { id: 'cursor', label: 'Cursor', dirs: ['.cursor', 'Cursor'], files: ['sessions/*.jsonl'] },
  { id: 'windsurf', label: 'Windsurf', dirs: ['.windsurf', '.codeium'], files: ['sessions/*.jsonl'] },
  { id: 'aider', label: 'Aider', dirs: ['.aider'], files: ['sessions/*.jsonl'] },
  { id: 'continue', label: 'Continue', dirs: ['.continue'], files: ['sessions/*.jsonl'] },
  { id: 'cody', label: 'Cody', dirs: ['.cody'], files: ['sessions/*.jsonl'] },
  { id: 'codegpt', label: 'CodeGPT', dirs: ['.codegpt'], files: ['sessions/*.jsonl'] },
  { id: 'bito', label: 'Bito', dirs: ['.bito'], files: ['sessions/*.jsonl'] },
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
  'ollama', 'doubao', 'lingma-ide', 'joycode', 'gemini', 'codebuddy', 'copilot', 'air', 'qmind',
  'chatbox', 'anythingllm', 'agents', 'workbuddy-ai',
]);

/**
 * 逐软件的「为什么本机没有用量」说明（**实测取证**，不是泛泛而谈）。
 * 设置页来源表的「口径说明」列直接显示它 ⇒ 用户看到的是证据与下一步，不是「没适配」。
 */
const NO_USAGE_REASONS: Record<string, string> = {
  doubao: '本机实测（豆包 PC 2.42.14，%LOCALAPPDATA%\\Doubao）：逐次模型调用用量**不落盘**——'
    + 'agent 模式轨迹只有对话内容（无 usage）；IM/消息库是**加密**的 SQLite；运行日志、IndexedDB、HTTP 缓存里都没有 token 字段；'
    + '豆包展示的**每日免费额度/剩余次数**来自云端接口 quota/summary（墨镜不上云，取不到）。'
    + '⇒ 不造 token 事件；但豆包把**账户积分余额与会员等级**缓存在自己的 Chromium 配置里（只读，不解密）'
    + '⇒ 墨镜每轮读一次，**余额变了才**记一条积分快照（积分消耗 = 余额差分，不等于逐次消耗）。',
};

/** 用量口径单一真源：驱动「用量状态」列。 */
const USAGE_KIND: Record<string, 'exact' | 'estimated' | 'none'> = {
  bridge: 'exact', mofang: 'estimated', dsh: 'exact', workbuddy: 'exact', claude: 'exact',
  codex: 'exact', atomcode: 'exact', qoder: 'exact', 'qoder-cn': 'exact', codearts: 'exact', qwen: 'exact', qianwen: 'exact',
  zcode: 'exact', minimax: 'exact', lingxi: 'exact', autoclaw: 'exact',
  cagent: 'exact', marvis: 'exact', lingma: 'exact', xiaohuanxiong: 'exact', teleagent: 'exact',
  pi: 'exact', iflow: 'exact', trae: 'exact', deveco: 'exact',
};

/** 候选 CLI Agent 的启动命令（仅 CLI 类有值；桌面端/Web/通路无）。 */
const CANDIDATE_STARTUP_COMMANDS: Record<string, string> = {
  gemini: 'gemini',
  kimi: 'kimi',
  opencode: 'opencode',
  codebuddy: 'codebuddy',
  copilot: 'gh copilot',
  air: 'air',
  qmind: 'qmind',
  trae: 'trae',
  deveco: 'deveco',
  xinliu: 'xinliu',
  xiaomi: 'xiaomi',
  aider: 'aider',
  continue: 'continue',
  cody: 'cody',
  codegpt: 'codegpt',
  bito: 'bito',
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
      id: c.id, label: c.label, kind: 'custom', agentType: 'cli', startupCommand: CANDIDATE_STARTUP_COMMANDS[c.id],
      granularity: 'single',
      capabilities: [], readOnly: true, enabled: doc.enabledCandidates.includes(c.id),
      paths: [c.path], note: NO_USAGE_REASONS[c.id] ?? (NO_USAGE_IDS.has(c.id) ? '本机只读探测未发现 token 用量字段，不造事件' : '本机只读扫描发现，默认关闭，须手动启用'),
      noUsage: NO_USAGE_IDS.has(c.id),
      usageKind: USAGE_KIND[c.id] ?? 'none',
      adapterImplemented: false,
    });
  }
  for (const custom of doc.custom) {
    list.push({
      id: custom.id, label: custom.label, kind: 'custom', agentType: 'cli', granularity: custom.granularity,
      capabilities: [], readOnly: true, enabled: custom.enabled,
      paths: [custom.path], note: `自定义来源（${custom.format}）`, noUsage: false, usageKind: 'exact', adapterImplemented: false,
    });
  }
  return list;
}

type SourceDetail = { id: string; label: string; paths: string[]; files: string[] };

async function statKind(p: string): Promise<'dir' | 'file' | null> {
  const stat = await fs.stat(p).catch(() => null);
  if (!stat) return null;
  return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
}

/**
 * 已实现适配器/内置来源的「真实采集路径」表（2026-12-30 全量审计）：
 * 之前来源表直接展示候选目录泛扫结果 ⇒ 会出现 ~/.workbuddy 顶层、%APPDATA%\Trae CN 配置目录、
 * 甚至用户主目录下同名的无关目录（C:\Users\xxx\lingxi / Qianwen）。这里按各适配器实际读取的
 * 根目录 / 数据库文件给出准确路径，文件列给对应匹配模式；不存在则不生成（回退内置模板）。
 */
async function buildBuiltinSourceDetails(env: NodeJS.ProcessEnv): Promise<Map<string, SourceDetail>> {
  const home = homeOf(env);
  const appData = appDataOf(env);
  const localAppData = localAppDataOf(env);
  const out = new Map<string, SourceDetail>();
  const put = (id: string, label: string, paths: string[], files: string[]): void => {
    const clean = [...new Set(paths.filter(Boolean))];
    if (clean.length) out.set(id, { id, label, paths: clean, files });
  };
  const dirIf = async (p: string): Promise<string[]> => (await statKind(p) === 'dir' ? [p] : []);
  const fileIf = async (p: string): Promise<string[]> => (await statKind(p) === 'file' ? [p] : []);

  // 墨桥（L1 入站 JSONL 落在墨镜数据目录）
  const dataDir = env.MOLENS_DATA_DIR ? path.resolve(env.MOLENS_DATA_DIR) : path.join(appData, 'MoFamily', 'molens');
  put('bridge', '墨桥 MoBridge', await dirIf(path.join(dataDir, 'inbound', 'bridge')), ['*.jsonl']);

  // 墨坊：现名 ~/.moforge，兼容旧目录与数据目录覆盖
  let mofangDir = '';
  const mofangOverride = (env.MOFORGE_DATA_DIR || env.MOFANG_DATA_DIR || '').trim();
  if (mofangOverride) mofangDir = path.resolve(mofangOverride);
  else {
    for (const cand of [path.join(home, '.moforge'), path.join(home, '.mofang'), path.join(home, '.ai-coding-tool')]) {
      if (await statKind(path.join(cand, 'sessions.db')) === 'file' || await statKind(path.join(cand, 'config.json')) === 'file') {
        mofangDir = cand;
        break;
      }
    }
    if (!mofangDir) mofangDir = path.join(home, '.moforge');
  }
  put('mofang', '墨坊 MoForge', await dirIf(mofangDir), ['sessions.db']);

  // DSH：~/.dsh/dsh-usage/usage-ledger.json（DSH_DATA_DIR 覆盖与适配器 locateDshDir 同口径）
  const dshRoot = env.DSH_DATA_DIR ? path.resolve(env.DSH_DATA_DIR) : path.join(home, '.dsh');
  put('dsh', 'DSH', await dirIf(dshRoot), ['dsh-usage/usage-ledger.json（日聚合）', 'storages/cost-meter/ledger.json']);

  // 专用适配器：全部按各自 locate/roots 的真实路径（不再展示顶层 AppData 配置目录）
  put('workbuddy', 'WorkBuddy', await dirIf(path.join((env.WORKBUDDY_DATA_DIR || home).trim(), '.workbuddy', 'projects')), ['*/*.jsonl（rawUsage 精确统计）']);
  put('claude', 'Claude Code', await dirIf(env.CLAUDE_DATA_DIR ? path.join(path.resolve(env.CLAUDE_DATA_DIR), 'projects') : path.join(home, '.claude', 'projects')), ['*/*.jsonl（message.usage）']);
  put('codex', 'Codex', await dirIf(env.CODEX_DATA_DIR ? path.join(path.resolve(env.CODEX_DATA_DIR), 'sessions') : path.join(home, '.codex', 'sessions')), ['**/*.jsonl（payload.usage）']);
  put('atomcode', 'AtomCode', await dirIf(env.ATOMCODE_DATA_DIR ? path.join(path.resolve(env.ATOMCODE_DATA_DIR), 'sessions') : path.join(home, '.atomcode', 'sessions')), ['*/*.events', '*/*.jsonl', '*/*.index', '*/*.meta', '*/*.snapshot']);
  put('qoder', 'Qoder', await fileIf(path.join(home, '.qoder', 'shared_client', 'cache', 'db', 'local.db')), ['chat_message.token_info（SQLite 表列）']);
  put('qoder-cn', 'Qoder CN', await dirIf(env.QODER_CN_DATA_DIR ? path.join(path.resolve(env.QODER_CN_DATA_DIR), 'projects') : path.join(home, '.qoder-cn', 'projects')), ['**/*.jsonl（message.usage）']);
  put('codearts', 'CodeArts', await dirIf(path.join(home, '.codearts', 'kernel', 'sessions')), ['*/*/history.jsonl（token_usage）']);
  put('qwen', '千问 CLI', await dirIf(path.join(home, '.qwen', 'projects')), ['*/chats/*.jsonl（qwen-code.api_response）']);

  // 千问客户端：%LOCALAPPDATA%\Qianwen\User Data\qwen-agent（不是主目录下同名无关目录 Qianwen）
  const qianwenRoots: string[] = [];
  const qianwenOverride = (env.MOLENS_QIANWEN_DIR || '').trim();
  if (qianwenOverride) {
    qianwenRoots.push(...await dirIf(path.resolve(qianwenOverride)));
  } else {
    for (const cand of [
      path.join(localAppData, 'Qianwen', 'User Data', 'qwen-agent'),
      path.join(home, 'Library', 'Application Support', 'Qianwen', 'User Data', 'qwen-agent'),
      path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Qianwen', 'User Data', 'qwen-agent'),
    ]) qianwenRoots.push(...await dirIf(cand));
  }
  put('qianwen', '千问客户端', qianwenRoots, ['*/projects/*/sessions/*/thread-events.jsonl（usage 项）']);

  put('zcode', 'ZCode', await fileIf(path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')), ['model_usage 表（逐次精确 usage）']);
  put('minimax', 'MiniMax Code', await dirIf(path.join(home, '.minimax', 'v2', 'sessions')), ['**/messages.jsonl（message.usage）']);
  put('lingxi', 'WPS 灵犀', await dirIf(path.join(appData, 'WPS 灵犀', 'app-server-data', 'state', 'accounts')), ['*/sessions/*/rollout.jsonl（component.end usage）']);
  put('xiaohuanxiong', '商汤小浣熊', await dirIf(path.join(home, '.office-raccoon', 'agent', 'sessions')), ['*/session.jsonl（assistant/message usage）']);

  // AutoClaw：官方 traces 按账号展开 + 旧版 agents
  const autoclawPaths: string[] = [];
  const acAccounts = path.join(appData, 'AutoClaw-official', 'accounts');
  const acEntries = await fs.readdir(acAccounts, { withFileTypes: true }).catch(() => []);
  for (const entry of acEntries) {
    if (!entry.isDirectory()) continue;
    autoclawPaths.push(...await dirIf(path.join(acAccounts, entry.name, 'runtime', 'traces')));
  }
  autoclawPaths.push(...await dirIf(path.join(home, '.openclaw-autoclaw', 'agents')));
  put('autoclaw', 'AutoClaw', autoclawPaths, ['transcript-*.jsonl（官方 traces）', '*/sessions/*.jsonl（旧版 agents）']);

  put('cagent', 'cagent', await fileIf(env.CAGENT_DATA_DIR ? path.join(path.resolve(env.CAGENT_DATA_DIR), 'session.db') : path.join(home, '.cagent', 'session.db')), ['sessions 表（会话级汇总）']);
  put('marvis', 'Marvis', await fileIf(path.join(home, '.marvis', 'database', 'data.db')), ['llm_token_usage 表（逐日 input/output/thinking/cached）']);
  put('lingma', '灵码 Lingma', await fileIf(path.join(home, '.lingma', 'cache', 'db', 'local.db')), ['chat_message.token_info（prompt/completion/cached）']);
  put('pi', 'Pi', await dirIf(env.PI_DATA_DIR ? path.join(path.resolve(env.PI_DATA_DIR), 'agent', 'sessions') : path.join(home, '.pi', 'agent', 'sessions')), ['**/*.jsonl（message.usage）']);
  put('iflow', 'iFlow', await dirIf(env.IFLOW_DATA_DIR ? path.join(path.resolve(env.IFLOW_DATA_DIR), 'projects') : path.join(home, '.iflow', 'projects')), ['**/session-*.jsonl（message.usage）']);

  // TeleAgent：~/.local/share/TeleAgent/users/<owner>/teleagent.db
  const teleUsers: string[] = [];
  teleUsers.push(...await dirIf(path.join(home, '.local', 'share', 'TeleAgent', 'users')));
  teleUsers.push(...await dirIf(path.join(localAppData, 'TeleAgent', 'users')));
  put('teleagent', 'TeleAgent', teleUsers, ['*/teleagent.db（assistant 行 tokens）']);

  // Trae：临时缓存 + 墨镜归档副本
  const traeRoots = await discoverTraeCacheRoots(env);
  const archiveDir = traeArchiveDir(traeDataDirOf(env));
  const traePaths = [...new Set(traeRoots.map(r => r.root))];
  if (traePaths.length > 0 || await statKind(archiveDir) === 'dir') traePaths.push(archiveDir);
  put('trae', 'Trae', traePaths, ['TraeCode/*/*.jsonl（token_usage）', 'TraeWork/*/*.jsonl（token_usage）', '归档副本 trae-archive/**/*.jsonl']);

  // 华为 DevEco Code CLI：~/.local/share/deveco/deveco.db（WAL 模式）
  const devOverride = (env.MOLENS_DEVECO_DIR || '').trim();
  const devDb = devOverride
    ? (path.resolve(devOverride).toLowerCase().endsWith('.db') ? path.resolve(devOverride) : path.join(path.resolve(devOverride), 'deveco.db'))
    : path.join(home, '.local', 'share', 'deveco', 'deveco.db');
  put('deveco', '华为 DevEco Code', await fileIf(devDb), ['message 表 assistant 行 tokens（-wal 合并读取）']);

  return out;
}

/** 只读探测全部命中路径与候选数据文件模板（用于设置页展示本机真实路径）。 */
export async function discoverLocalSourcesDetailed(extraRoots: string[] = [], env: NodeJS.ProcessEnv = process.env): Promise<Array<{ id: string; label: string; paths: string[]; files: string[] }>> {
  const home = homeOf(env);
  const appData = appDataOf(env);
  const localAppData = localAppDataOf(env);
  const roots = [home, appData, localAppData, ...extraRoots];
  const out: Array<{ id: string; label: string; paths: string[]; files: string[] }> = [];
  const builtin = await buildBuiltinSourceDetails(env);
  const emitted = new Set<string>();
  for (const pattern of CANDIDATE_PATTERNS) {
    const fixed = builtin.get(pattern.id);
    if (fixed) {
      // 已实现适配器：只展示真实采集来源（temp/archive/db 等），不再泛扫顶层目录。
      emitted.add(pattern.id);
      out.push(fixed);
      continue;
    }
    const paths: string[] = [];
    for (const root of roots) {
      if (!root) continue;
      for (const dir of pattern.dirs) {
        const candidate = path.join(root, dir);
        if (await statKind(candidate) === 'dir') { paths.push(candidate); break; }
      }
    }
    if (paths.length) out.push({ id: pattern.id, label: pattern.label, paths, files: pattern.files ?? [] });
  }
  for (const [id, detail] of builtin) {
    if (!emitted.has(id)) out.push(detail);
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
