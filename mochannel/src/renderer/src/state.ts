// 墨渠渲染层共享状态（M1）：三态主题（家族标配）+ 通知反馈桥 + 任务快照类型。
// T-04：启动向主进程广播 set-theme（WCO 跟随）；弹窗/抽屉挂 body —— 变量挂 :root（墨库 R1-1 教训）。

import { computed, ref, watch } from 'vue';

export type ThemeChoice = 'system' | 'light' | 'dark';
const saved = localStorage.getItem('mochannel-theme');
export const themeChoice = ref<ThemeChoice>(saved === 'dark' || saved === 'light' ? saved : 'system');
const media = window.matchMedia('(prefers-color-scheme: dark)');
const sysDark = ref(media.matches);
media.addEventListener('change', e => { sysDark.value = e.matches; });
// C2 修复：订阅主进程 native-theme 推送——系统主题变化时同步 sysDark
try { window.mochannel.onNativeThemeChanged((dark: boolean) => { sysDark.value = dark; }); } catch { /* 桥未建立时静默 */ }

export const isDark = computed(() => themeChoice.value === 'dark' || (themeChoice.value === 'system' && sysDark.value));
export const themeLabel = computed(() => themeChoice.value === 'system' ? '跟随系统' : themeChoice.value === 'light' ? '浅色' : '深色');

export function setThemeChoice(c: ThemeChoice): void {
  themeChoice.value = c;
  localStorage.setItem('mochannel-theme', c);
}

function applyTheme(): void {
  document.documentElement.classList.toggle('dark', isDark.value);
  try { void window.mochannel.setTheme(themeChoice.value).catch(() => { /* 桥未建立时静默 */ }); }
  catch { /* 桥未建立（none 模式）静默 */ }
}
applyTheme();
watch(isDark, applyTheme);

// ── 任务快照（M1 管线）：主进程推送 + 渲染层缓存 ──

export interface TaskSnapshot {
  id: string;
  source_type: string;
  site: string | null;
  source_url: string | null;
  title: string | null;
  verdict: 'useful' | 'leisure' | null;
  user_decision: string;
  status: 'queued' | 'extracting' | 'analyzing' | 'gating' | 'verifying' | 'refining' | 'generating' | 'done' | 'stopped' | 'failed';
  detail: string | null;
  model: string | null;
  elapsed_ms: number | null;
  created_at: string;
  batch_id: string | null;
  /** 最近一次失败停在哪一步（analyze=甄别）；不是这类失败为空。 */
  fail_step?: string | null;
  /** 那一步当时交给哪个外部 agent 做；墨坊或没有记录为空。 */
  fail_agent?: string | null;
}

/** 一个外部 agent 的档案（《外部Agent接入方案》）：它是谁、怎么接入、能做哪几步。墨坊是内置默认，不在清单里。 */
export interface AgentSnapshot {
  id: string;
  name: string;
  method: 'mcp' | 'command' | 'pull' | 'hub';
  enabled: boolean;
  steps: string[];
  config: Record<string, unknown>;
  lastTest: { at: string; ok: boolean; message: string; elapsedMs: number } | null;
  createdAt?: string;
  updatedAt?: string;
}

/** 三个可替换的步骤默认各由谁来做：'mofang' 或某个外部 agent 的标识。 */
export type AgentRoutes = { analyze: string; verify: string; source: string };

export interface PointSnapshot {
  id: string;
  task_id: string;
  content: string;
  anchor: string | null;
  verify_state: string;
  verify_url?: string | null;
  verify_note?: string | null;
}

export interface ReferenceSnapshot {
  id: string;
  target: string;
  kind: string;
  anchor: string | null;
  verify_state: string;
  note: string | null;
}

/** 调用记录一条：墨渠调用 agent（墨坊）/ 墨库的留痕（call_log 表，随快照下发）。target 里的 mobridge 只出现在旧记录中。 */
export interface CallSnapshot {
  id: number;
  task_id?: string | null;
  time: string;
  stage: string;
  target: string;
  path: string;
  model: string | null;
  request: string;
  response: string | null;
  ok: boolean;
  error: string | null;
  elapsed_ms: number;
  skill?: string | null;
}

/** 家族成员在线状态（内核 familyStatus 的结果）。 */
export interface FamilyPeer {
  name: string;
  online: boolean;
  version?: string | null;
  detail: string;
}

/** 一个技能：墨渠里一次需要 agent 处理的调用（提示词、输出约定、可用工具），带版本号。 */
export interface SkillInfo {
  id: string;
  version: string;
  purpose: string;
  tools?: string[];
}

/** 一个工具是否就绪（yt-dlp、ffmpeg、faster-whisper、PaddleOCR：随安装包一起提供）。 */
export interface ToolSnapshot {
  id: string;
  name: string;
  ready: boolean;
  source?: string | null;
}

export interface ChannelSnapshot {
  tasks: TaskSnapshot[];
  active: TaskSnapshot | null;
  points: PointSnapshot[];
  references?: ReferenceSnapshot[];
  deliverables?: Array<{ kind: string; path: string }>;
  ops?: Array<{ time: string; kind: string; text: string; task_id: string | null }>;
  calls?: CallSnapshot[];
  skills?: SkillInfo[];
  family?: FamilyPeer[];
  tools?: ToolSnapshot[];
  /** 有工具没有随程序带上时的说明；都带上时为 null。 */
  toolsNote?: string | null;
  outbox?: { out: string; archive: string } | null;
  mokbRegistered?: boolean | null;
  mokbStatusMessage?: string;
  /** 墨坊对接卡（2026-12-08 定案）：工作目录 + 模型快照 + 配置变更记录。 */
  mofangDock?: MofangDock;
  /** 外部 agent 清单与三步默认安排（2026-12-20）。 */
  agents?: AgentSnapshot[];
  agentRoutes?: AgentRoutes;
}

export const MOFANG_ID = 'mofang';
export const AGENT_STEP_LABEL: Record<string, string> = { analyze: '甄别', verify: '联网验证', source: '取正文' };
export const AGENT_METHOD_LABEL: Record<string, string> = { mcp: 'MCP 服务', command: '一次性问答命令行', pull: '领活', hub: '经墨枢派发' };

/** 某一步由谁来做，显示成名字：墨坊，或外部 agent 的名称；清单里查不到的如实显示标识。 */
export function whoDoes(routes: AgentRoutes | undefined, agents: AgentSnapshot[] | undefined, step: string): string {
  const id = routes?.[step as keyof AgentRoutes] ?? MOFANG_ID;
  if (id === MOFANG_ID) return '墨坊';
  return agents?.find(agent => agent.id === id)?.name ?? id;
}

/** 调用记录里的「对方」显示成什么：内置产品用固定名字，外部 agent 用它的名称。 */
export function callTargetName(target: string, agents: AgentSnapshot[] | undefined): string {
  if (target === 'mobridge') return '墨桥';
  if (target === 'mofang') return '墨坊';
  if (target === 'mokb') return '墨库';
  return agents?.find(agent => agent.id === target)?.name ?? target;
}

export interface MofangDock {
  workdir: string | null;
  defaultDir: string;
  modelSnapshot: { model: string; provider: string; capturedAt: string } | null;
  configChanges: Array<{ time: string; field: string; old_value: string | null; new_value: string | null; origin: string }>;
}

/** 步骤日志行（主进程 pipeline.onLog 的渲染层形状，设计稿 §7.5.1）。 */
export interface TaskLogEntryView {
  time: string;
  stage: string;
  stageLabel: string;
  pathMark: string;
  /** skipped：这一步没有做（前置条件不满足、对方没有运行）——与主进程 pipeline 的口径一致。 */
  status: 'start' | 'done' | 'failed' | 'stopped' | 'skipped';
  detail: string;
  elapsedMs?: number;
  errorCode?: string;
}

// 底部执行日志面板的实时流：主进程逐条推送，按任务累积（cap 300 行，防长任务刷爆内存）。
// 刷新后从快照恢复不了历史流——历史步骤走右栏「任务轨迹」/时间线，与设计稿一致。
export const taskLogs = ref<Array<{ taskId: string; entry: TaskLogEntryView }>>([]);

export function applyTaskLog(info: { taskId: string; entry: unknown }): void {
  const entry = info.entry as TaskLogEntryView;
  if (!entry || typeof entry.stage !== 'string') return;
  taskLogs.value.push({ taskId: info.taskId, entry });
  if (taskLogs.value.length > 300) taskLogs.value.splice(0, taskLogs.value.length - 300);
}

export const snapshot = ref<ChannelSnapshot>({ tasks: [], active: null, points: [] });

// 两类快照字段来源不同：任务数据（tasks/active/points/ops/calls…）随每次状态推送更新；
// 出口路径、墨库接入状态、家族在线状态只随 10s 一次的完整快照更新。
// 所以推送到来时缺这几项，必须沿用上次的值——否则每次推送左栏都会闪回「—」和「正在探测…」。
export function applySnapshot(next: unknown): void {
  if (!next || typeof next !== 'object' || !('tasks' in next)) return;
  const incoming = next as ChannelSnapshot;
  const prev = snapshot.value;
  // null 是合法结果（例如「墨库检测失败」），只有 undefined（这份快照没带）才沿用上次的值。
  const latest = <T>(value: T | undefined, before: T | undefined): T | undefined => (value === undefined ? before : value);
  snapshot.value = {
    ...prev,
    tasks: incoming.tasks,
    active: incoming.active,
    points: incoming.points,
    references: incoming.references,
    deliverables: incoming.deliverables,
    ops: incoming.ops,
    calls: incoming.calls,
    skills: latest(incoming.skills, prev.skills),
    family: latest(incoming.family, prev.family),
    // 工具：就绪清单随每次完整快照给出；准备进度和失败原因每次推送都带（null 是合法值）。
    tools: latest(incoming.tools, prev.tools),
    toolsNote: incoming.toolsNote ?? null,
    outbox: latest(incoming.outbox, prev.outbox),
    mokbRegistered: latest(incoming.mokbRegistered, prev.mokbRegistered),
    mokbStatusMessage: latest(incoming.mokbStatusMessage, prev.mokbStatusMessage),
    mofangDock: latest(incoming.mofangDock, prev.mofangDock),
    agents: latest(incoming.agents, prev.agents),
    agentRoutes: latest(incoming.agentRoutes, prev.agentRoutes),
  };
}

// ── Naive UI 主题 overrides：统一走家族共享真源 family-theme.ts（墨青色板，2026-12-06 收口）——
// 私有墨桥蓝 overrides 已删除，避免产品各自漂移；App.vue 的 :root 变量块同步移除。
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
export const themeOverrides = computed(() => familyThemeOverrides(isDark.value));
