// renderer 共享：window.mohub 类型化访问（App 与视图组件共用）。

export interface ProbeResult { installed: boolean; dataDir: string | null; dispatchChannels: string[]; note?: string }
export interface SessionSummary { id: string; project: string; title: string; time: string; active: boolean }
export interface AgentStatus { running: boolean; quotaLevel: string }
export interface QuotaDoc { [software: string]: { level: string; time: string } }
export interface PackSummary { file: string; name: string; project: string; count: number; exportedAt: string }
export interface BoardEntry { time: string; software: string; project: string; instruction: string; channel: string; state: string; error?: string; pack?: string }
/** 墨镜健康（T3.3 余量感知：消费墨镜 /ledger/health）。 */
export interface MolensHealthView {
  available: boolean;
  status?: 'healthy' | 'degraded' | 'no_data';
  successRate?: number;
  calls?: number;
  windowHours?: number;
  lastTime?: string | null;
  suggestedLevel: 'tight' | null;
  fetchedAt: string;
  error?: string;
}
export interface TaskTemplate { id: string; name: string; instruction: string; created_at: string }
export interface MemoryEntry { id: string; software: string; project: string; content: string; time: string; collected_at: string; confidence: string; tags: string[]; source_path: string; owner: string; schema_version: number }
export interface SkillPack { id: string; name: string; description: string; version: string; targets: string[]; sourceDir: string; checksum: string; owner: string; updated_at: string; schema_version: number }
export interface WriteResult { ok: boolean; written: number; backupPath?: string; error?: string }
export interface Recommendation { software: string | null; project: string | null; reasons: string[]; matched: boolean }

/** 轻/重分类启发式：指令较长或含开发类关键词 → heavy；其余 → light。 */
export function classifyTaskType(instruction: string): 'light' | 'heavy' {
  const text = instruction.toLowerCase();
  const heavyKeywords = ['重构', '实现', '开发', '架构', '设计', '迁移', 'rewrite', 'implement', 'refactor', 'build', 'develop'];
  if (instruction.length > 200) return 'heavy';
  if (heavyKeywords.some(kw => text.includes(kw))) return 'heavy';
  return 'light';
}

export const SOFTWARE_LABELS: Record<string, string> = { workbuddy: 'WorkBuddy', mofang: '墨坊', qoder: 'Qoder' };
export const SOFTWARE_KEYS = ['workbuddy', 'mofang', 'qoder'];

/** 参数净化：对象（含 Vue reactive Proxy）→ 纯 JSON 结构。
 * contextBridge 暴露函数的参数本身走结构化克隆——Proxy 在 renderer→preload 边界就抛
 * "An object could not be cloned"，净化必须在 renderer 侧调用前做。 */
function clean<T>(value: T): T {
  return (value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value) as T;
}

const bridge = (window as unknown as { mohub: {
  probeAll: () => Promise<Record<string, ProbeResult>>;
  sessionsAll: () => Promise<Record<string, SessionSummary[]>>;
  statusAll: () => Promise<Record<string, AgentStatus>>;
  dispatch: (software: string, command: unknown) => Promise<{ ok: boolean; channel?: string; error?: string }>;
  board: () => Promise<BoardEntry[]>;
  recommend: (instruction: string, ctx: unknown) => Promise<Recommendation>;
  molensHealth: () => Promise<MolensHealthView>;
  packs: () => Promise<PackSummary[]>;
  templatesGet: () => Promise<TaskTemplate[]>;
  templatesAdd: (name: string, instruction: string) => Promise<TaskTemplate[]>;
  templatesRemove: (id: string) => Promise<TaskTemplate[]>;
  quotaGet: () => Promise<QuotaDoc>;
  quotaSet: (software: string, level: string) => Promise<QuotaDoc>;
  memoryRead: (software: string) => Promise<MemoryEntry[]>;
  memoryWrite: (software: string, entries: MemoryEntry[]) => Promise<WriteResult>;
  skillsList: (software: string) => Promise<SkillPack[]>;
  skillsInstall: (software: string, pack: SkillPack, target: string) => Promise<WriteResult>;
  skillsUninstall: (software: string, pack: SkillPack, target: string) => Promise<WriteResult>;
} }).mohub;

export const mohubApi = {
  probeAll: () => bridge.probeAll(),
  sessionsAll: () => bridge.sessionsAll(),
  statusAll: () => bridge.statusAll(),
  dispatch: (software: string, command: { project: string; instruction: string; packFile?: string }) => bridge.dispatch(software, clean(command)),
  board: () => bridge.board(),
  recommend: (instruction: string, ctx: unknown) => bridge.recommend(instruction, clean(ctx)),
  molensHealth: () => bridge.molensHealth(),
  packs: () => bridge.packs(),
  templatesGet: () => bridge.templatesGet(),
  templatesAdd: (name: string, instruction: string) => bridge.templatesAdd(name, instruction),
  templatesRemove: (id: string) => bridge.templatesRemove(id),
  quotaGet: () => bridge.quotaGet(),
  quotaSet: (software: string, level: string) => bridge.quotaSet(software, level),
  memoryRead: (software: string) => bridge.memoryRead(software),
  memoryWrite: (software: string, entries: MemoryEntry[]) => bridge.memoryWrite(software, clean(entries)),
  skillsList: (software: string) => bridge.skillsList(software),
  skillsInstall: (software: string, pack: SkillPack, target: string) => bridge.skillsInstall(software, clean(pack), target),
  skillsUninstall: (software: string, pack: SkillPack, target: string) => bridge.skillsUninstall(software, clean(pack), target),
};

/** 相对时间文案（会话活动流）。 */
export function timeText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diff = Date.now() - date.getTime();
  if (diff < 5 * 60_000) return '刚刚';
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 24 * 60 * 60_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  return `${Math.floor(diff / 86400_000)} 天前`;
}
