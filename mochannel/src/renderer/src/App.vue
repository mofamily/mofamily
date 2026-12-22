<script setup lang="ts">
// 墨渠工作台（2026-12-12 用户定案：三列 → 两列）：
//   左 268px   来源接入（含接入方清单）+ 产物出口 —— 接入侧
//   右 1fr     一张主卡：页签切换「当前任务」（步骤条 + 任务 + 决策门 + 执行日志）/「任务轨迹」（时间线）
// 此前「当前任务」在中列、「任务轨迹」在右列，说的是同一个任务的同一件事，却拆成左右两块——现在合成一个区域、用页签切换。
// 布局铁律（家族统一）：页面不滚动、栏不滚动；卡片标题固定、内容区各自滚动；主操作按钮固定在卡片底部。
// 家族在线状态在顶栏（胶囊 n/N + popover）；设置是弹窗 + 左侧分类（SettingsModal.vue）。
// 架构口径：墨渠对接的是 agent（墨坊），不直接对接墨桥——界面上不再出现「墨坊没走通就找墨桥」这类说法。
// 家族铁律：决策门前零副作用（R3a）、长任务可停止（S-20）、状态口径诚实、U-18 流动条纹。
import { ref, computed, nextTick, onMounted, onUnmounted, watch } from 'vue';
import { NConfigProvider, darkTheme, NButton, NInput, NTag, NPopselect, NCheckbox, NCollapse, NCollapseItem, NEmpty, NPopover, NTabs, NTab } from 'naive-ui';
import { isDark, themeChoice, setThemeChoice, themeLabel, themeOverrides, snapshot, applySnapshot, applyTaskLog, taskLogs, type PointSnapshot, type CallSnapshot, type TaskLogEntryView, type TaskSnapshot, type ReferenceSnapshot, type AgentSnapshot, MOFANG_ID, AGENT_STEP_LABEL, whoDoes, callTargetName } from './state.ts';
import brandMark from '../../../resources/icon.svg?url';
import { CALL_STAGE_LABEL } from '../../core/call-log.ts';
import SettingsModal from './SettingsModal.vue';

const input = ref('');
const detected = ref<{ type: string; site: string; url: string } | null>(null);
const error = ref('');
const busy = ref(false);
const lastBatchIds = ref<string[]>([]);
const batchTasks = computed(() => snapshot.value.tasks.filter(task => lastBatchIds.value.includes(task.id)));

// ── 当前看的是哪条任务 ──
// live：主进程认定的当前任务（在途的那条，没有在途的就是最近一条）。
// 「查看」某条历史任务时把它钉住（pinned）：任务行继续随快照更新，知识点 / 引用边 / 产物按需向主进程取。
const live = computed(() => snapshot.value.active);
const pinnedId = ref<string | null>(null);
const pinnedDetail = ref<{ task: TaskSnapshot; points: PointSnapshot[]; references: ReferenceSnapshot[]; deliverables: Array<{ kind: string; path: string }> } | null>(null);
const isLive = computed(() => !pinnedId.value || pinnedId.value === live.value?.id);
const active = computed<TaskSnapshot | null>(() => {
  if (!pinnedId.value) return live.value;
  if (isLive.value) return live.value;
  return snapshot.value.tasks.find(task => task.id === pinnedId.value) ?? pinnedDetail.value?.task ?? null;
});
const activePoints = computed(() => (isLive.value ? snapshot.value.points : (pinnedDetail.value?.points ?? [])));
const references = computed(() => (isLive.value ? (snapshot.value.references ?? []) : (pinnedDetail.value?.references ?? [])));
const deliverables = computed(() => (isLive.value ? (snapshot.value.deliverables ?? []) : (pinnedDetail.value?.deliverables ?? [])));

const ops = computed(() => snapshot.value.ops ?? []);
const outbox = computed(() => snapshot.value.outbox ?? null);
// 两个出口在同一目录下时，界面只显示一次总目录，再列出 out / archive 两个子目录。
const outboxView = computed(() => {
  const box = outbox.value;
  if (!box?.out || !box?.archive) return null;
  const parentOf = (full: string): [string, string] | null => {
    const trimmed = full.replace(/[\\/]+$/, '');
    const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
    return cut <= 0 ? null : [trimmed.slice(0, cut), trimmed.slice(cut + 1)];
  };
  const out = parentOf(box.out);
  const archive = parentOf(box.archive);
  const shared = !!out && !!archive && out[0].toLowerCase() === archive[0].toLowerCase();
  return { base: shared ? out[0] : null, out: shared ? out[1] : box.out, archive: shared ? archive[1] : box.archive };
});
const mokbRegistered = computed(() => snapshot.value.mokbRegistered ?? null);
const mokbStatusMessage = computed(() => snapshot.value.mokbStatusMessage ?? '待检测');
// 首次检测结果还没回来时不冒充「离线」——如实显示检测中。
const mokbDetecting = computed(() => mokbRegistered.value === null && mokbStatusMessage.value === '待检测');
const familyPeers = computed(() => snapshot.value.family ?? []);
// 家族在线（顶栏胶囊，2026-12-06 用户定案）：收起只显示 n/N，popover 展开各成员详情，原因挂 tooltip。
const onlineCount = computed(() => familyPeers.value.filter(peer => peer.online).length);
// 墨库接入状态并入弹出层的墨库行（2026-12-06 用户定案：顶栏不再放独立墨库状态项）。
// 口径诚实：online 来自内核 registry 探测；已接入/未接入来自墨渠自己的扫描源登记检测，两者分开呈现。
function peerState(peer: { name: string; online: boolean; detail: string }): string {
  if (!peer.online) return peer.detail || '未运行';
  if (peer.name !== '墨库') return '在线';
  if (mokbRegistered.value === true) return '在线 · 已接入';
  if (mokbRegistered.value === false) return '在线 · 未接入';
  return mokbDetecting.value ? '在线 · 检测中…' : '在线';
}
function peerTitle(peer: { name: string; online: boolean; detail: string; version?: string | null }): string {
  if (!peer.online) return peer.detail || '未运行';
  if (peer.name === '墨库' && mokbRegistered.value === false) return mokbStatusMessage.value;
  return `在线${peer.version ? ` · ${peer.version}` : ''}`;
}

// ── 列宽拖拽（2026-12-06 家族拉齐，墨库同款）：左栏拖拽调宽，localStorage 记忆 ──
const savedLayout = (() => {
  try { return JSON.parse(localStorage.getItem('mochannel-layout') ?? '{}') as { left?: number };
  }
  catch { return {} as { left?: number }; }
})();
function clampW(v: number, min: number, max: number): number { return Math.min(max, Math.max(min, Math.round(v))); }
const leftWidth = ref(clampW(typeof savedLayout.left === 'number' ? savedLayout.left : 268, 224, 560));
function saveLayout(): void {
  localStorage.setItem('mochannel-layout', JSON.stringify({ left: leftWidth.value }));
}
const resizingLayout = ref(false);
let resizeStartX = 0;
let resizeStartW = 0;
function startLeftResize(e: MouseEvent): void {
  resizeStartX = e.clientX; resizeStartW = leftWidth.value;
  resizingLayout.value = true; // 拖拽中关闭列宽过渡动画，否则跟手迟滞
  window.addEventListener('mousemove', onResizeMove);
  window.addEventListener('mouseup', endResize);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}
function onResizeMove(e: MouseEvent): void {
  leftWidth.value = clampW(resizeStartW + (e.clientX - resizeStartX), 224, 560); saveLayout();
}
function endResize(): void {
  resizingLayout.value = false;
  window.removeEventListener('mousemove', onResizeMove);
  window.removeEventListener('mouseup', endResize);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
}
onUnmounted(endResize);

// ── 设置弹窗（2026-12-12）：弹窗 + 左侧分类，草稿统一保存；数据加载与保存在 SettingsModal.vue 里 ──
const settingsOpen = ref(false);
const mofangDock = computed(() => snapshot.value.mofangDock ?? null);
const configChanges = computed(() => mofangDock.value?.configChanges ?? []);
function refreshSnapshot(): void {
  void window.mochannel.snapshot().then(s => { applySnapshot(s); syncGate(); }).catch(() => {});
}

// ── 主卡页签：「当前任务」/「任务轨迹」 ──
const mainTab = ref<'current' | 'trace'>('current');
// 新任务开始、任务到达决策门或失败时，自动切回「当前任务」——该用户出手的地方，不等他自己找过来。
watch(() => [live.value?.id, live.value?.status] as const, ([id, status], before) => {
  const [prevId] = before as readonly [string | undefined, string | undefined];
  if (id && id !== prevId) mainTab.value = 'current';
  else if (status === 'gating' || status === 'failed') mainTab.value = 'current';
});

async function pinTask(id: string): Promise<void> {
  mainTab.value = 'current';
  if (id === live.value?.id) {
    pinnedId.value = null;
    pinnedDetail.value = null;
    return;
  }
  pinnedId.value = id;
  try {
    const detail = (await window.mochannel.taskDetail(id)) as { task: TaskSnapshot; points: PointSnapshot[]; references: ReferenceSnapshot[]; deliverables: Array<{ kind: string; path: string }> } | null;
    if (!detail) { pinnedId.value = null; pinnedDetail.value = null; return; }
    pinnedDetail.value = detail;
  } catch {
    pinnedDetail.value = null;
  }
}
function unpinTask(): void {
  pinnedId.value = null;
  pinnedDetail.value = null;
}
// 钉住的任务状态变了（比如等在决策门的旧任务被决策）：知识点与产物跟着重取一次。
watch(() => snapshot.value.tasks, () => {
  if (pinnedId.value && !isLive.value) void pinTask(pinnedId.value);
});
function viewTask(id: string): void {
  settingsOpen.value = false;
  void pinTask(id);
}

// 技能清单：墨渠里每个要交给 agent 的步骤都是一份带版本的技能；调用记录里记的是哪一版，可以在这里对照。
const SKILL_LABELS: Record<string, string> = { 'mochannel.screen': '甄别', 'mochannel.verify': '联网验证', 'mochannel.source-agent': '来源获取 agent' };
const skills = computed(() => snapshot.value.skills ?? []);

const RUNNING = ['queued', 'extracting', 'analyzing', 'verifying', 'refining', 'generating'];
// 正在看的这条任务是否在途；pipelineBusy 是不是有任何任务在途（决定左侧输入能不能用）。
const isRunning = computed(() => !!active.value && RUNNING.includes(active.value.status));
const pipelineBusy = computed(() => !!live.value && RUNNING.includes(live.value.status));
const atGate = computed(() => active.value?.status === 'gating');

const STATUS_LABEL: Record<string, string> = {
  queued: '排队中', extracting: '文本化中', analyzing: '甄别中', gating: '等待你的决策', verifying: '联网验证中',
  refining: '墨坊梳理中', generating: '双格式产出中', done: '完成', stopped: '已停止', failed: '失败',
};
const STATUS_TAG: Record<string, 'error' | 'success' | 'warning' | 'info'> = {
  failed: 'error', done: 'success', stopped: 'warning',
};
const OP_KIND_LABEL: Record<string, string> = { task: '任务', gate: '决策', verify: '验证', agent: 'Agent', deliver: '产物', mokb: '墨库', system: '系统' };

// ── 执行日志面板（2026-12-08 用户定案 §7.5；2026-12-12 改为默认收起，点一下才展开）：
// 当前任务的步骤实时流——每步一行（时间/步骤/路径/状态/摘要/耗时/失败码）；历史步骤在「任务轨迹」页签里。
const logOpen = ref(false);
const logBodyEl = ref<HTMLElement | null>(null);
const activeTaskLogs = computed(() => taskLogs.value.filter(row => row.taskId === active.value?.id).map(row => row.entry));
const lastLog = computed(() => activeTaskLogs.value[activeTaskLogs.value.length - 1] ?? null);
const LOG_STATUS_LABEL: Record<TaskLogEntryView['status'], string> = { start: '▶', done: '✓', failed: '✗', stopped: '⏸', skipped: '跳过' };
function logRowClass(entry: TaskLogEntryView): string {
  return `log-${entry.status}`;
}
/** 主进程给的时间是 UTC（toISOString）。界面一律按本地时间显示——以前直接截字符串，东八区看到的时间比实际慢 8 小时。
 *  格式与以前一致：月日 时分秒（年份不显示）。 */
function fmtLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
/** 只要时刻（时:分:秒）。 */
function fmtLogTime(iso: string): string {
  return fmtLocal(iso).slice(6);
}
/** 月日 + 时分。 */
function fmtLocalShort(iso: string): string {
  return fmtLocal(iso).slice(0, 11);
}
// 新日志自动滚到底（用户手动上滚时不打扰——简单判定：接近底部才跟随）
watch(activeTaskLogs, async () => {
  await nextTick();
  const el = logBodyEl.value;
  if (el && logOpen.value && el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTop = el.scrollHeight;
});

// ── 任务轨迹（2026-12-07 用户定案）：一次接入操作 = 一条完整轨迹——
// 接入来源、甄别/验证/梳理的每一次对外调用、产物落盘与墨库入库，全在同一条时间线里。
// 旧「调用记录」「操作记录」两张卡按 task_id 归组后合并；无 task_id 的（配置/注册类）归「系统操作」。
interface TraceItem { time: string; type: 'op' | 'call'; opKind?: string; text?: string; call?: CallSnapshot }
interface TraceGroup { key: string; taskId: string | null; title: string; verdict: string | null; rows: TraceItem[]; start: string }
const calls = computed(() => snapshot.value.calls ?? []);
const traces = computed<TraceGroup[]>(() => {
  const map = new Map<string, TraceItem[]>();
  const push = (key: string, item: TraceItem): void => {
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  };
  for (const op of ops.value) push(op.task_id ?? '_sys', { time: op.time, type: 'op', opKind: op.kind, text: op.text });
  for (const call of calls.value) push(call.task_id ?? '_sys', { time: call.time, type: 'call', call });
  const titleOf = (taskId: string | null): string => {
    if (!taskId) return '系统操作';
    const t = snapshot.value.tasks.find(x => x.id === taskId);
    return t ? (t.title || t.source_url || taskId) : taskId;
  };
  return [...map.entries()].map(([key, rows]) => {
    const sorted = [...rows].sort((a, b) => a.time.localeCompare(b.time) || (a.type === 'op' ? -1 : 1));
    const taskId = key === '_sys' ? null : key;
    return {
      key,
      taskId,
      title: titleOf(taskId),
      verdict: snapshot.value.tasks.find(x => x.id === taskId)?.verdict ?? null,
      rows: sorted,
      start: sorted[0]?.time ?? '',
    };
  }).sort((a, b) => (b.rows[b.rows.length - 1]?.time ?? '').localeCompare(a.rows[a.rows.length - 1]?.time ?? ''));
});
// 当前看的那条任务的轨迹排最前（标「当前」），其余按时间倒序跟在后面。
const currentTraceGroup = computed(() => traces.value.find(g => g.taskId && g.taskId === active.value?.id) ?? null);
const traceGroups = computed(() => (currentTraceGroup.value ? [currentTraceGroup.value, ...traces.value.filter(g => g !== currentTraceGroup.value)] : traces.value));

// 调用记录（主进程随快照下发近期 call_log，跨任务）：用 n-collapse 展开看收发内容（家族铁律：交互组件一律 naive-ui）。
const openCallIds = ref<number[]>([]);
// 展开后把这条记录滚到卡片内容区的可见范围内（内容多时它可能排在折叠区域下方）。
// 每条调用是独立的 n-collapse、按 task_id 分组散布——按 id 在 DOM 顺序里定位。
async function onCallsToggle(names: Array<string | number>): Promise<void> {
  const next = names.map(Number);
  const opened = next.find(id => !openCallIds.value.includes(id));
  openCallIds.value = next;
  if (opened === undefined) return;
  await nextTick();
  const callOrder = traceGroups.value.flatMap(g => g.rows.filter(r => r.call).map(r => r.call!.id));
  const domIndex = callOrder.indexOf(opened);
  document.querySelectorAll('.main-pane .n-collapse-item')[domIndex]?.scrollIntoView({ block: 'nearest' });
}
// 展开的内容动辄上万字（提示词带全文，正文是一整行超长字符串，按行数截不住）。
// 卡片内容区整体滚动，不再套内层滚动条；默认只显示前面一部分，需要时点「显示全部」。
const PREVIEW_CHARS = 1200;
const fullBlocks = ref<Set<string>>(new Set());
function toggleFull(key: string): void {
  const next = new Set(fullBlocks.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  fullBlocks.value = next;
}
function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
function callText(call: CallSnapshot, kind: 'request' | 'response'): string {
  const raw = kind === 'request' ? call.request : call.response;
  if (!raw) return kind === 'response' ? '（无返回）' : '（空）';
  return pretty(raw);
}
function callLong(call: CallSnapshot, kind: 'request' | 'response'): boolean {
  return callText(call, kind).length > PREVIEW_CHARS;
}
function callShown(call: CallSnapshot, kind: 'request' | 'response'): string {
  const text = callText(call, kind);
  if (text.length <= PREVIEW_CHARS || fullBlocks.value.has(`${call.id}:${kind}`)) return text;
  return `${text.slice(0, PREVIEW_CHARS)}\n…（后面还有 ${text.length - PREVIEW_CHARS} 字）`;
}
function fmtElapsed(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`;
}

// 接入方 chip（2026-12-07 用户定案：用 naive-ui NTag——背景色表状态，去「可用」字样，悬停看说明）
function chipColor(state: string): { color: string; textColor: string; borderColor?: string } {
  if (state === '可用') return { color: 'var(--primary-weak)', textColor: 'var(--primary)' };
  if (state === '准备中' || state === '检测中') return { color: 'color-mix(in srgb, var(--warning) 16%, transparent)', textColor: 'var(--warning)' };
  return { color: 'var(--panel2)', textColor: 'var(--muted)', borderColor: 'var(--line)' };
}

// 管线步骤条：来源接入 → 文本化 → 甄别 → 决策门 → 联网验证 → 墨坊梳理 → 双格式产出。
// 任务结束后不复位到「来源接入」：完成 = 七步全勾；失败 / 被停止 = 标在停下的那一步（见下方 stripState）。
const STAGES = [
  { key: 'intake', label: '接入' },
  { key: 'extracting', label: '提取' },
  { key: 'analyzing', label: '甄别' },
  { key: 'gating', label: '决策' },
  { key: 'verifying', label: '验证' },
  { key: 'refining', label: '梳理' },
  { key: 'generating', label: '产出' },
] as const;
const TERMINAL_STATUSES = ['done', 'stopped', 'failed'];
/** 任务的 fail_step（analyze / verify / source）对应步骤条上的哪一步。 */
const FAIL_STEP_STAGE: Record<string, string> = { analyze: 'analyzing', verify: 'verifying', source: 'extracting' };
const activeInFlight = computed(() => {
  const task = active.value;
  return task && !TERMINAL_STATUSES.includes(task.status) ? task : null;
});
const stageIndex = computed(() => {
  const st = activeInFlight.value?.status;
  if (!st) return -1; // 结束了（或没有任务）：见下面 stripState
  if (st === 'queued') return 1; // 已接入排队：来源接入完成，文本化待启动
  return STAGES.findIndex(s => s.key === st);
});
// 每个任务最后一次「进行中」的状态。任务失败 / 被停止后状态栏只剩 failed / stopped，
// 要知道它停在哪一步得靠这里（只在本次运行内有效：重启后被停掉的旧任务不知道停在哪，就如实不标）。
const lastRunningStatus = new Map<string, TaskSnapshot['status']>();
watch(() => snapshot.value.tasks, tasks => {
  for (const task of tasks) if (!TERMINAL_STATUSES.includes(task.status)) lastRunningStatus.set(task.id, task.status);
}, { immediate: true });
type StageState = 'done' | 'active' | 'pending' | 'halt';
const stripState = computed<StageState[]>(() => {
  const task = active.value;
  if (!task) return STAGES.map((_, i) => (i === 0 ? 'active' : 'pending'));
  if (task.status === 'done') return STAGES.map(() => 'done');
  if (TERMINAL_STATUSES.includes(task.status)) {
    const last = lastRunningStatus.get(task.id);
    let at = last === undefined ? -1 : last === 'queued' ? 1 : STAGES.findIndex(s => s.key === last);
    // 重启后不知道停在哪的旧任务如实不标；但外部 agent 那次失败把停在哪一步记在了任务上（fail_step），有就按它标。
    if (at === -1 && task.status === 'failed' && task.fail_step) at = STAGES.findIndex(s => s.key === FAIL_STEP_STAGE[task.fail_step ?? '']);
    return STAGES.map((_, i) => (at === -1 || i > at ? 'pending' : i === at ? 'halt' : 'done'));
  }
  const cur = stageIndex.value;
  return STAGES.map((_, i) => (cur === -1 ? (i === 0 ? 'active' : 'pending') : i < cur ? 'done' : i === cur ? 'active' : 'pending'));
});

// ── 决策门编辑态：知识点可勾除、可改文字、可手动补（R4：增删知识点、改判别后同意）──
const gatePoints = ref<Array<{ content: string; anchor: string; keep: boolean }>>([]);
const gateLoadedFor = ref<string | null>(null);
const keptPoints = computed(() => gatePoints.value.filter(p => p.keep && p.content.trim()));
const newPointContent = ref('');
const newPointAnchor = ref('');

function loadGate(): void {
  if (!active.value || active.value.status !== 'gating') return;
  if (gateLoadedFor.value === active.value.id) return;
  gateLoadedFor.value = active.value.id;
  gatePoints.value = activePoints.value.map((p: PointSnapshot) => ({ content: p.content, anchor: p.anchor ?? '', keep: true }));
  newPointContent.value = '';
  newPointAnchor.value = '';
}
function syncGate(): void {
  if (atGate.value) loadGate();
  else gateLoadedFor.value = null;
  // 报错跟着任务走：换了任务就清；决策门上的报错在任务离开决策门时也清，不串到下一个任务上。
  // 失败 / 已停止任务上的报错留着：定时刷新也会走到这里，不能一刷新就没，用户还没看清为什么没排上。
  const owner = gateErrorFor.value;
  if (gateError.value && owner && (owner.id !== active.value?.id || (owner.atGate && !atGate.value))) clearGateError();
}
function addPoint(): void {
  const content = newPointContent.value.trim();
  if (!content) return;
  gatePoints.value.push({ content, anchor: newPointAnchor.value.trim(), keep: true });
  newPointContent.value = '';
  newPointAnchor.value = '';
}

// 重新甄别（2026-12-12）：甄别失败（例如当时墨坊没运行）、停在决策门、或被停止且还没决策过的任务，
// 都可以把已取到的正文再交给墨坊判一次——不用重新接入来源。决策过的任务不能回头。
const canReanalyze = computed(() => !!active.value && active.value.user_decision === 'pending' && ['gating', 'failed', 'stopped'].includes(active.value.status));
const reanalyzing = ref(false);
// ── 外部 agent（《外部Agent接入方案》一期）：三步默认由谁来做；失败卡上「重新调用它 / 换一个 agent 重试」──
const agents = computed<AgentSnapshot[]>(() => snapshot.value.agents ?? []);
const agentRoutes = computed(() => snapshot.value.agentRoutes);
const analyzerName = computed(() => whoDoes(agentRoutes.value, agents.value, 'analyze'));
// 失败停在外部 agent 的甄别那一步：那个 agent 还在、还开着、还能做甄别，才给出「重新调用它」。
const failedAgent = computed(() => {
  const task = active.value;
  if (!task || task.status !== 'failed' || !task.fail_agent || task.fail_step !== 'analyze') return null;
  return agents.value.find(agent => agent.id === task.fail_agent && agent.enabled && agent.steps.includes('analyze')) ?? null;
});
// 换人重试的候选：墨坊 + 其他还能做甄别的外部 agent（出错的那个不列，它有自己的按钮）。
const retryOptions = computed(() => [
  { label: '墨坊（内置默认）', value: MOFANG_ID },
  ...agents.value.filter(agent => agent.enabled && agent.steps.includes('analyze') && agent.id !== failedAgent.value?.id).map(agent => ({ label: agent.name, value: agent.id })),
]);

async function doDetect(): Promise<void> {
  error.value = '';
  try {
    const r = await window.mochannel.detect(input.value);
    detected.value = r ? { type: r.type, site: r.site, url: r.url } : null;
    if (!r) error.value = '不支持的输入——请粘贴网页/公众号文章链接或本地文档路径';
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function runPipeline(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    const sources = input.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const result = sources.length > 1 ? await window.mochannel.runBatch(sources) : await window.mochannel.run(sources[0]);
    lastBatchIds.value = result.taskIds ?? [result.taskId];
    detected.value = null;
    unpinTask();
    mainTab.value = 'current';
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

// 「选择本地文件」：系统对话框选视频/音频/文档后直接入队。
// 批量只限同类型来源（D2），所以按识别出的类型分组，每组一次批量入队。
async function pickLocalFile(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    const files = await window.mochannel.pickFile();
    if (!files.length) return;
    const groups = new Map<string, string[]>();
    const skipped: string[] = [];
    for (const file of files) {
      const r = await window.mochannel.detect(file);
      if (!r) { skipped.push(file); continue; }
      groups.set(r.type, [...(groups.get(r.type) ?? []), file]);
    }
    const ids: string[] = [];
    for (const list of groups.values()) {
      const result = list.length > 1 ? await window.mochannel.runBatch(list) : await window.mochannel.run(list[0]);
      ids.push(...(result.taskIds ?? [result.taskId]));
    }
    if (ids.length) {
      lastBatchIds.value = ids;
      input.value = '';
      detected.value = null;
      unpinTask();
      mainTab.value = 'current';
    }
    if (skipped.length) error.value = `以下文件类型不支持，未入队：${skipped.join('、')}`;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    busy.value = false;
  }
}

// 视频号链接：输入时即提示（不等任务失败），并直接给出本地文件入口。
const looksLikeSph = computed(() => /weixin\.qq\.com\/sph\/|channels\..weixin\.qq\.com\//i.test(input.value));

// 停止反馈（铁律 1.3）：点击后按钮变「停止中」loading——状态推送把任务切走后按钮随 v-if
// 消失；若推送迟迟不来（任务卡在无信号的阶段），1.2s 后恢复可再点，不永久锁死。
const stopping = ref(false);
async function stopTask(): Promise<void> {
  if (!active.value || stopping.value) return;
  stopping.value = true;
  try {
    await window.mochannel.stop(active.value.id);
  } finally {
    window.setTimeout(() => { stopping.value = false; }, 1200);
  }
}

// 决策进行中（采纳后还要同步墨库，可能等几秒）：期间按钮禁用，避免连点两次发出两个决策。
const deciding = ref(false);
const gateError = ref('');
// 这条报错属于哪个任务、报的时候是不是停在决策门（清理规则见 syncGate）。
const gateErrorFor = ref<{ id: string; atGate: boolean } | null>(null);
function setGateError(message: string): void {
  gateError.value = message;
  gateErrorFor.value = active.value ? { id: active.value.id, atGate: atGate.value } : null;
}
function clearGateError(): void {
  gateError.value = '';
  gateErrorFor.value = null;
}
async function decide(decision: 'approved' | 'rejected' | 'modified', target: 'mokb' | 'archive'): Promise<void> {
  if (!active.value || deciding.value) return;
  deciding.value = true;
  clearGateError();
  try {
    const kept = gatePoints.value.filter(p => p.keep).map(p => ({ content: p.content.trim(), anchor: p.anchor.trim() }));
    const payload = decision === 'rejected' ? undefined : kept;
    const result = (await window.mochannel.decide({ taskId: active.value.id, decision, target, points: payload })) as { ok: boolean; error?: string };
    if (!result.ok) setGateError(result.error ?? '决策失败');
  } catch (e) {
    setGateError((e as Error).message);
  } finally {
    // 任务离开决策门后按钮会随卡片卸载；决策没成功时按钮留在这里，恢复可点。
    deciding.value = false;
  }
}

async function reanalyze(agentId?: string): Promise<void> {
  if (!active.value || reanalyzing.value) return;
  reanalyzing.value = true;
  clearGateError();
  try {
    // 第二个参数是这一次点名的外部 agent；不传就走默认安排。
    const result = (await window.mochannel.reanalyze(active.value.id, agentId || undefined)) as { ok: boolean; error?: string };
    if (!result.ok) setGateError(result.error ?? '重新甄别没有排上');
    else {
      unpinTask();
      mainTab.value = 'current';
    }
  } catch (e) {
    setGateError((e as Error).message);
  } finally {
    // 排队 / 甄别中的状态由主进程推送过来；这里稍等一下再放开按钮，避免连点发出两次。
    window.setTimeout(() => { reanalyzing.value = false; }, 800);
  }
}
async function reanalyzeFromSettings(id: string): Promise<void> {
  settingsOpen.value = false;
  if (id !== live.value?.id) await pinTask(id);
  await reanalyze();
}

function openSource(): void {
  if (detected.value) void window.mochannel.openExternal(detected.value.url).catch(e => { error.value = (e as Error).message; });
}

// 接入方信息（D4：类型为主、站点是实例）
// 说明控制在一行以内（左栏 268px，说明格约 120px 宽），超出会换行把卡片撑高。
const ADAPTERS = [
  { label: '网页', detail: '普通网页 / 文档站', state: '可用' },
  { label: '公众号', detail: '单篇公开文章', state: '可用' },
  { label: '本地文档', detail: 'md、txt、html 等', state: '可用' },
] as const;

// 视频和图片里的文字用到开源工具（视频下载与转写、图片文字识别），这些工具随安装包一起提供：这里按实际状态显示，不写死「可用」。
type AdapterState = '可用' | '未就绪' | '检测中';
const tools = computed(() => snapshot.value.tools);
const toolsNote = computed(() => snapshot.value.toolsNote ?? null);
function toolState(...ids: string[]): AdapterState {
  const list = tools.value;
  if (!list) return '检测中';
  if (ids.every(id => list.some(tool => tool.id === id && tool.ready))) return '可用';
  return '未就绪';
}
const videoState = computed(() => toolState('yt-dlp', 'faster-whisper'));
const imageState = computed(() => toolState('paddleocr'));
const themeOptions = [
  { label: '跟随系统', value: 'system' },
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
] as const;

onMounted(() => {
  refreshSnapshot();
  // 墨库/墨渠启动顺序不固定：每 10s 复检，状态变化由主进程在下一次快照时重查。
  const timer = window.setInterval(refreshSnapshot, 10_000);
  window.mochannel.onState?.(s => { applySnapshot(s); syncGate(); });
  window.mochannel.onStatus?.(() => syncGate());
  // 步骤日志实时流（2026-12-08 定案）：执行日志面板逐条累积，cap 在 state.applyTaskLog 内。
  window.mochannel.onTaskLog?.(info => applyTaskLog(info));
  onUnmounted(() => window.clearInterval(timer));
});
</script>

<template>
  <n-config-provider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides">
    <div class="app-shell">
      <header class="app-header">
        <div class="app-brand">
          <img class="brand-mark" :src="brandMark" alt="" draggable="false" />
          <div class="brand-copy">
            <span class="brand-name">墨渠</span>
            <span class="brand-en">MoChannel · 引水成渠</span>
          </div>
        </div>
        <div class="status-cluster">
          <!-- 家族在线（2026-12-06 用户定案）：收起只显示 n/N，popover 展开各成员，离线原因挂悬停。
               墨库接入状态不再单独占一个顶栏项——并入弹出层的墨库行（在线 · 已接入/未接入）。 -->
          <n-popover trigger="click" placement="bottom-end" :width="264">
            <template #trigger>
              <span class="cluster-item family-chip" title="家族产品在线状态与墨库接入（点击展开）">
                <span class="mo-dot" :class="onlineCount === familyPeers.length && familyPeers.length ? 'ok' : 'idle'" />
                家族 {{ familyPeers.length ? `${onlineCount}/${familyPeers.length}` : '检测中' }}
              </span>
            </template>
            <div class="family-pop">
              <div v-for="peer in familyPeers" :key="peer.name" class="family-pop-row" :title="peerTitle(peer)">
                <span class="mo-dot" :class="peer.online ? 'ok' : 'off'" />
                <b>{{ peer.name }}</b>
                <span class="dim family-pop-state">{{ peerState(peer) }}</span>
              </div>
              <p v-if="!familyPeers.length" class="dim family-pop-empty">正在探测家族成员…</p>
            </div>
          </n-popover>
        </div>
        <nav class="app-tabs">
          <n-button quaternary size="small" class="hdr-btn" title="设置：关闭行为 / 外观 / 产物出口 / 墨坊对接 / 技能 / 家族状态" @click="settingsOpen = true">
            <svg class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9.4 3-.6 2.1-2 .9-2-.6-2.3 4 1.5 1.5v2.2L2.5 15l2.3 4 2-.6 2 .9.6 2.1h4.6l.6-2.1 2-.9 2 .6 2.3-4-1.5-1.5v-2.2l1.5-1.5-2.3-4-2 .6-2-.9L14 3Z" transform="translate(.5 0) scale(.96)" /><circle cx="12" cy="12" r="3" /></svg>
            设置
          </n-button>
          <n-popselect :value="themeChoice" :options="[...themeOptions]" trigger="click" @update:value="(v: any) => setThemeChoice(v)">
            <n-button quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
              <svg v-if="themeChoice === 'system'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 21h8M12 16v5" /></svg>
              <svg v-else-if="themeChoice === 'light'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
              <svg v-else class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 14.2A8.5 8.5 0 0 1 9.8 3.4 8.5 8.5 0 1 0 20.6 14.2Z" /></svg>
              <span>{{ themeLabel }}</span><span class="theme-caret" aria-hidden="true">⌄</span>
            </n-button>
          </n-popselect>
        </nav>
      </header>

      <!-- 两列工作台：左栏可拖拽调宽（家族统一）。高度给死；页面、栏都不滚动，滚动只发生在卡片内容区。fx-scope = 现代化质感套件作用域 -->
      <main class="workbench fx-scope" :class="{ 'no-anim': resizingLayout }" :style="{ '--left-width': leftWidth + 'px', '--wb-pad': '14px', '--wb-gap-half': '3px' }">
        <div class="col-resizer resizer-left" title="拖拽调整左栏宽度" @mousedown.prevent="startLeftResize"></div>
        <!-- 左列（接入侧） -->
        <aside class="col col-left">
          <section class="pane pane-src fx-card">
            <h3 class="pane-title">来源接入</h3>
            <div class="pane-body">
              <n-input
                v-model:value="input"
                type="textarea"
                size="small"
                :autosize="{ minRows: 2, maxRows: 10 }"
                placeholder="每行一条：视频/网页/公众号链接或本地文件；批量仅限同类型"
                :disabled="busy || pipelineBusy"
              />
              <div class="acts">
                <n-button type="primary" size="small" :disabled="busy || pipelineBusy || !input.trim()" @click="runPipeline">识别并开始甄别</n-button>
                <n-button size="small" quaternary :disabled="busy || pipelineBusy" @click="doDetect">仅识别</n-button>
                <n-button size="small" quaternary :disabled="busy || pipelineBusy" @click="pickLocalFile">选择本地文件</n-button>
              </div>
              <p v-if="error" class="error">{{ error }}</p>
              <p v-if="looksLikeSph" class="hint">
                这是视频号链接：内容只能在微信内播放，墨渠无法直接获取——请在电脑微信里录屏或复制文字保存成文件，再用「选择本地文件」导入。
              </p>
              <p v-if="lastBatchIds.length > 1" class="hint">批量队列 {{ batchTasks.length }} 条：逐条文本化与甄别，每条仍由你独立决策。</p>
              <div v-if="detected" class="detect-result">
                <n-tag size="small" round :bordered="false" type="info">{{ detected.type }}</n-tag>
                <n-tag size="small" round :bordered="false">{{ detected.site }}</n-tag>
                <n-button size="tiny" quaternary @click="openSource">打开原链接 ↗</n-button>
              </div>

              <!-- 接入方（适配器）清单并入来源卡（2026-12-06 用户定案：不单独占一张卡，也不放大卡——
                   无标题行的紧凑 tag 流，说明挂悬停提示；工具没有随程序带上时的说明也在这张卡里。 -->
              <div class="adapter-block">
                <div v-if="toolsNote" class="adapter-note">
                  <span class="error">{{ toolsNote }}</span>
                </div>
                <div class="adapter-chips">
                  <n-tag v-for="a in ADAPTERS" :key="a.label" size="small" round :bordered="a.state !== '可用'" :color="chipColor(a.state)" :title="`${a.label}：${a.state} · ${a.detail}`">{{ a.label }}</n-tag>
                  <n-tag size="small" round :bordered="videoState !== '可用'" :color="chipColor(videoState)" :title="`视频/音频：${videoState} · 字幕优先，无字幕需转写`">视频/音频</n-tag>
                  <n-tag size="small" round :bordered="imageState !== '可用'" :color="chipColor(imageState)" :title="`图片文字：${imageState} · 读出图里的字`">图片文字</n-tag>
                  <n-tag size="small" round :bordered="true" :color="chipColor('准备中')" title="视频号：仅微信内 · 内容只在微信内播放，需导入本地文件">视频号</n-tag>
                </div>
              </div>
            </div>
          </section>

          <!-- 产物出口：两个出口在同一目录下时，显示总目录 + 两个子目录，避免两条长路径各占两行 -->
          <section class="pane pane-outlet fx-card">
            <h3 class="pane-title">产物出口</h3>
            <div class="pane-body">
              <template v-if="outboxView?.base">
                <p class="mono out-path" :title="outboxView.base">{{ outboxView.base }}</p>
                <div class="out-row">
                  <span class="mo-dot" :class="mokbRegistered === true ? 'ok' : mokbRegistered === false ? 'idle' : 'off'" />
                  <b>{{ outboxView.out }}</b>
                  <span class="dim">墨库扫描源：{{ mokbStatusMessage }}</span>
                </div>
                <div class="out-row">
                  <b>{{ outboxView.archive }}</b>
                  <span class="dim">本地留档，消遣内容不进墨库</span>
                </div>
              </template>
              <template v-else>
                <div class="out-row">
                  <span class="mo-dot" :class="mokbRegistered === true ? 'ok' : mokbRegistered === false ? 'idle' : 'off'" />
                  <b>墨库扫描源</b>
                  <span class="dim">{{ mokbStatusMessage }}</span>
                </div>
                <p class="mono out-path">{{ outbox?.out || '—' }}</p>
                <div class="out-row">
                  <b>本地留档</b>
                  <span class="dim">消遣内容不进墨库</span>
                </div>
                <p class="mono out-path">{{ outbox?.archive || '—' }}</p>
              </template>
            </div>
          </section>
        </aside>

        <!-- 右列（干活 + 留痕）：一张主卡，页签切换「当前任务」/「任务轨迹」 -->
        <section class="col col-main">
          <section class="pane main-pane fx-card">
            <div class="main-head">
              <n-tabs type="segment" size="small" :value="mainTab" class="main-tabs" @update:value="(v: any) => mainTab = v">
                <n-tab name="current">当前任务</n-tab>
                <n-tab name="trace">任务轨迹</n-tab>
              </n-tabs>
              <div class="main-head-side">
                <template v-if="mainTab === 'current' && active">
                  <n-tag size="small" round :bordered="false" :type="STATUS_TAG[active.status] ?? 'info'">{{ STATUS_LABEL[active.status] ?? active.status }}</n-tag>
                  <n-button v-if="isRunning || active.status === 'generating'" size="tiny" quaternary type="error" :loading="stopping" @click="stopTask">{{ stopping ? '停止中' : '停止' }}</n-button>
                </template>
              </div>
            </div>

            <template v-if="mainTab === 'current'">
              <!-- 步骤条：简洁单行流式，当前步骤高亮；完成的全勾，失败 / 被停止的标在停下的那一步 -->
              <div class="stage-strip">
                <template v-for="(s, i) in STAGES" :key="s.key">
                  <span v-if="i > 0" class="stage-arrow" :class="{ done: stripState[i - 1] === 'done' }" aria-hidden="true">→</span>
                  <div class="stage" :class="[stripState[i], { stopped: stripState[i] === 'halt' && active?.status === 'stopped' }]">
                    <span class="stage-num">{{ stripState[i] === 'done' ? '✓' : stripState[i] === 'halt' ? (active?.status === 'stopped' ? '⏸' : '✗') : i + 1 }}</span>
                    {{ s.label }}
                  </div>
                </template>
              </div>
              <div v-if="isRunning || active?.status === 'generating'" class="flow-track"><i /></div>

              <!-- 正文：内容超长时只在这里滚动；上面的页签/步骤条、下面的日志条和决策按钮始终可见 -->
              <div class="pane-body task-body">
                <n-empty v-if="!active" description="还没有任务" class="mid-empty">
                  <template #extra>
                    <p class="hint stage-idle">贴入左侧来源开始——正文提取后交给「{{ analyzerName }}」甄别，由你决策；采纳后联网验证、墨坊梳理，生成 Markdown + HTML。</p>
                  </template>
                </n-empty>
                <template v-else>
                  <div v-if="!isLive" class="pinned-bar">
                    <span class="dim">正在查看一条历史任务</span>
                    <n-button size="tiny" quaternary @click="unpinTask">回到最新</n-button>
                  </div>
                  <p class="task-title">{{ active.title || active.source_url }}</p>
                  <p class="mono dim task-src">{{ active.source_url }}（{{ active.site }}）</p>
                  <p v-if="active.detail && !atGate && active.status !== 'failed' && active.status !== 'stopped'" class="hint task-detail">
                    {{ active.detail }}<span v-if="active.model" class="mono dim">（{{ active.model }}）</span>
                  </p>

                  <!-- 失败 / 已停止：原因照实写，能重新甄别的给出入口 -->
                  <div v-if="active.status === 'failed' || active.status === 'stopped'" class="task-end">
                    <p class="hint task-detail">{{ active.detail }}</p>
                    <!-- 出错由用户决定：重新调用出错的那个，或换一个 agent；墨渠不自动重试、不自动换人 -->
                    <div v-if="canReanalyze" class="acts">
                      <template v-if="failedAgent">
                        <n-button type="primary" size="small" :loading="reanalyzing" @click="reanalyze(failedAgent.id)">重新调用「{{ failedAgent.name }}」</n-button>
                        <n-popselect :options="retryOptions" trigger="click" :disabled="reanalyzing" @update:value="(id: string) => reanalyze(id)">
                          <n-button size="small" secondary :disabled="reanalyzing">换一个 agent 重试</n-button>
                        </n-popselect>
                        <span class="hint">用已经取到的正文再判一次。换谁由你选；墨渠不会自动重试。</span>
                      </template>
                      <template v-else>
                        <n-button type="primary" size="small" :loading="reanalyzing" @click="reanalyze()">重新甄别</n-button>
                        <n-popselect v-if="retryOptions.length > 1" :options="retryOptions" trigger="click" :disabled="reanalyzing" @update:value="(id: string) => reanalyze(id)">
                          <n-button size="small" secondary :disabled="reanalyzing">指定 agent 重判</n-button>
                        </n-popselect>
                        <span class="hint">用已经取到的正文再判一次，不用重新接入来源。</span>
                      </template>
                    </div>
                    <p v-if="gateError" class="error">{{ gateError }}</p>
                  </div>

                  <!-- 决策门（R3a/R4）：判定 + 理由 + 可编辑、可增删的知识点；操作按钮固定在卡片底部 -->
                  <div v-if="atGate" class="gate">
                    <div class="gate-verdict">
                      <n-tag size="small" :type="active.verdict === 'useful' ? 'success' : 'default'" round :bordered="false">
                        {{ active.verdict === 'useful' ? '判定：有用（建议进墨库）' : '判定：消遣（建议本地留档）' }}
                      </n-tag>
                      <span v-if="active.model" class="mono dim task-model">{{ active.model }}</span>
                      <span v-if="active.detail" class="hint gate-reason">{{ active.detail }}</span>
                    </div>
                    <div class="gate-points">
                      <p class="hint">知识点：勾除不要的、文字可以直接改，也可以在下面补一条。采纳后逐条联网验证，证据不足会如实标「未验证」。</p>
                      <div v-for="(p, i) in gatePoints" :key="i" class="point-row">
                        <n-checkbox v-model:checked="p.keep" size="small" />
                        <n-input v-model:value="p.content" type="textarea" size="small" :autosize="{ minRows: 1, maxRows: 4 }" class="point-input" />
                        <span class="mono dim point-anchor">{{ p.anchor || '未标注' }}</span>
                      </div>
                      <p v-if="!gatePoints.length" class="hint dim">没有提取到知识点。可以「重新甄别」再判一次，或在下面补一条后改判进墨库；消遣内容直接留档就行。</p>
                      <div class="point-add">
                        <span class="point-add-mark" aria-hidden="true">＋</span>
                        <n-input v-model:value="newPointContent" size="small" placeholder="补一条知识点（内容里真实写了的）" class="point-input" @keydown.enter.prevent="addPoint" />
                        <n-input v-model:value="newPointAnchor" size="small" placeholder="出处锚点（可不填）" class="point-anchor-input" />
                        <n-button size="small" secondary :disabled="!newPointContent.trim()" @click="addPoint">添加</n-button>
                      </div>
                    </div>
                  </div>

                  <div v-if="active.status === 'done' && (deliverables.length || references.length)" class="delivery-result">
                    <h4>交付产物与来源边</h4>
                    <div v-for="file in deliverables" :key="file.kind" class="out-row">
                      <n-tag size="tiny" round :bordered="false">{{ { markdown: 'Markdown', html: 'HTML', references: '引用边' }[file.kind] ?? file.kind }}</n-tag>
                      <span class="mono dim">{{ file.path }}</span>
                    </div>
                    <p class="hint">引用边同时持久化在 channel.db，并交付 references.json；原始视频时间戳可直接回跳。</p>
                    <div v-for="ref in references" :key="ref.id" class="reference-row">
                      <n-tag size="tiny" round :bordered="false">{{ ref.verify_state === 'verified' ? '已验证' : ref.verify_state === 'conflict' ? '存疑' : '未验证' }}</n-tag>
                      <span class="mono dim">{{ ref.target }}</span>
                    </div>
                  </div>
                </template>
              </div>

              <!-- 执行日志：默认只占一行（最近一步的摘要），点一下才展开 -->
              <section class="log-pane" :class="{ collapsed: !logOpen }">
                <div class="log-head" @click="logOpen = !logOpen">
                  <h3>执行日志</h3>
                  <span class="log-summary">{{ active ? `${activeTaskLogs.length} 条` : '待任务开始' }}</span>
                  <span v-if="!logOpen && lastLog" class="log-last" :class="`log-${lastLog.status}`">
                    <span class="log-status" :class="`st-${lastLog.status}`">{{ LOG_STATUS_LABEL[lastLog.status] }}</span>
                    {{ lastLog.stageLabel }} · {{ lastLog.detail }}
                  </span>
                  <span class="log-chevron">{{ logOpen ? '▾' : '▸' }}</span>
                </div>
                <div v-if="logOpen" ref="logBodyEl" class="log-body">
                  <p v-if="!activeTaskLogs.length" class="hint">任务运行时这里实时输出每个步骤：开始 / 完成 / 失败、耗时与失败原因；更早的步骤在「任务轨迹」页签里查看。</p>
                  <div v-for="(entry, i) in activeTaskLogs" :key="i" class="log-row" :class="logRowClass(entry)">
                    <span class="mono dim log-time">{{ fmtLogTime(entry.time) }}</span>
                    <span class="log-stage">{{ entry.stageLabel }}</span>
                    <span v-if="entry.pathMark" class="mono dim log-path">{{ entry.pathMark }}</span>
                    <span class="log-status" :class="`st-${entry.status}`">{{ LOG_STATUS_LABEL[entry.status] }}</span>
                    <span class="log-detail" :title="entry.detail">{{ entry.detail }}</span>
                    <span class="mono dim log-elapsed">{{ entry.elapsedMs === undefined ? '—' : fmtElapsed(entry.elapsedMs) }}</span>
                    <span v-if="entry.errorCode" class="log-errcode" :title="entry.detail">{{ entry.errorCode }}</span>
                  </div>
                </div>
              </section>

              <!-- 决策按钮固定在卡片底部：知识点再多也不用滚动去找按钮 -->
              <div v-if="atGate" class="gate-acts">
                <p v-if="gateError" class="error gate-error">{{ gateError }}</p>
                <div class="gate-acts-row">
                  <!-- 进墨库至少要一条知识点：没有时「进墨库」那颗按钮先禁用，原因写在下面一行；只留档不受影响 -->
                  <n-button type="primary" :disabled="deciding || (active.verdict === 'useful' && !keptPoints.length)" @click="decide('approved', active.verdict === 'useful' ? 'mokb' : 'archive')">
                    {{ active.verdict === 'useful' ? '采纳 → 写入墨库扫描源' : '确认 → 留档到 archive' }}
                  </n-button>
                  <n-button :disabled="deciding || (active.verdict !== 'useful' && !keptPoints.length)" @click="decide('modified', active.verdict === 'useful' ? 'archive' : 'mokb')">
                    {{ active.verdict === 'useful' ? '改判为消遣 → 只留档' : '改判为有用 → 进墨库' }}
                  </n-button>
                  <n-button secondary :loading="reanalyzing" :disabled="deciding" @click="reanalyze()">重新甄别</n-button>
                  <!-- 决策门上也能点名换一个 agent 重判（只对这一次生效；默认安排在设置里改） -->
                  <n-popselect v-if="retryOptions.length > 1" :options="retryOptions" trigger="click" :disabled="reanalyzing || deciding" @update:value="(id: string) => reanalyze(id)">
                    <n-button secondary :disabled="reanalyzing || deciding">指定 agent 重判</n-button>
                  </n-popselect>
                  <n-button quaternary type="error" class="gate-reject" :disabled="deciding" @click="decide('rejected', active.verdict === 'useful' ? 'archive' : 'mokb')">拒绝，不产出</n-button>
                </div>
                <p v-if="!keptPoints.length" class="hint gate-tip">没有保留任何知识点：可以直接留档；要进墨库，得先有至少一条知识点（补一条，或先「重新甄别」）。</p>
              </div>
            </template>

            <template v-else>
              <!-- 技能清单：下面每条记录用的是哪个技能的哪一版；完整编号与用途放在悬停提示里 -->
              <div class="trace-tools">
                <span class="dim skill-label">技能</span>
                <span v-for="skill in skills" :key="skill.id" class="skill-chip" :title="`${skill.id} @ ${skill.version}：${skill.purpose}`">
                  {{ SKILL_LABELS[skill.id] ?? skill.id }}<span class="mono dim skill-ver">{{ skill.version }}</span>
                </span>
                <span class="dim trace-note">一次接入 = 一条轨迹：接入 → 甄别 / 验证 / 梳理的每次调用 → 产物落盘与入库，全在同一条时间线里。点开一条调用能看到墨渠发出了什么、对方回了什么。</span>
              </div>
              <div class="pane-body trace-body">
                <template v-if="traceGroups.length">
                  <div v-for="g in traceGroups" :key="g.key" class="trace-group">
                    <div class="trace-head">
                      <span class="mo-dot" :class="g.taskId ? 'ok' : 'idle'" />
                      <b class="trace-title" :title="g.taskId ?? '系统操作（无任务关联）'">{{ g.title }}</b>
                      <n-tag v-if="g.taskId && g.taskId === active?.id" size="tiny" round :bordered="false" type="info">当前</n-tag>
                      <n-tag v-if="g.verdict" size="tiny" round :bordered="false" :type="g.verdict === 'useful' ? 'success' : 'default'">{{ g.verdict === 'useful' ? '有用' : '消遣' }}</n-tag>
                      <span class="mono dim trace-time">{{ fmtLocalShort(g.start) }}</span>
                    </div>
                    <template v-for="(row, i) in g.rows" :key="i">
                      <div v-if="row.type === 'op'" class="op-row">
                        <div class="op-head">
                          <span class="mono dim op-time">{{ fmtLocal(row.time) }}</span>
                          <n-tag size="tiny" round :bordered="false">{{ OP_KIND_LABEL[row.opKind ?? ''] ?? row.opKind }}</n-tag>
                        </div>
                        <span class="op-text">{{ row.text }}</span>
                      </div>
                      <n-collapse v-else-if="row.call" class="call-list" :expanded-names="openCallIds" @update:expanded-names="onCallsToggle">
                        <n-collapse-item :name="row.call.id">
                          <template #header>
                            <div class="call-head">
                              <div class="call-line">
                                <span class="mo-dot" :class="row.call.ok ? 'ok' : 'off'" />
                                <b>{{ CALL_STAGE_LABEL[row.call.stage] ?? row.call.stage }}</b>
                                <span v-if="!row.call.ok" class="call-fail">失败</span>
                                <span class="dim call-meta">{{ fmtLogTime(row.call.time) }} · {{ fmtElapsed(row.call.elapsed_ms) }}</span>
                              </div>
                              <span class="dim call-sub">{{ callTargetName(row.call.target, agents) }}{{ row.call.model ? ` · ${row.call.model}` : '' }}{{ row.call.skill ? ` · 技能 ${row.call.skill.split('@')[1] ?? ''}` : '' }}</span>
                            </div>
                          </template>
                          <p v-if="row.call.error" class="error call-error">{{ row.call.error }}</p>
                          <p class="call-label">接口</p>
                          <p class="mono">{{ row.call.path }}</p>
                          <p class="call-label">墨渠发出的内容</p>
                          <pre class="call-pre">{{ callShown(row.call, 'request') }}</pre>
                          <n-button v-if="callLong(row.call, 'request')" size="tiny" quaternary class="call-more" @click="toggleFull(`${row.call.id}:request`)">
                            {{ fullBlocks.has(`${row.call.id}:request`) ? '收起多余内容' : '显示全部' }}
                          </n-button>
                          <p class="call-label">对方返回的内容</p>
                          <pre class="call-pre">{{ callShown(row.call, 'response') }}</pre>
                          <n-button v-if="callLong(row.call, 'response')" size="tiny" quaternary class="call-more" @click="toggleFull(`${row.call.id}:response`)">
                            {{ fullBlocks.has(`${row.call.id}:response`) ? '收起多余内容' : '显示全部' }}
                          </n-button>
                        </n-collapse-item>
                      </n-collapse>
                    </template>
                  </div>
                </template>
                <p v-else class="hint dim">还没有轨迹——接入一个来源后，这次操作的完整过程会出现在这里。</p>
              </div>
            </template>
          </section>
        </section>
      </main>

      <!-- 设置弹窗（2026-12-12）：左侧分类 + 右侧内容 + 底栏保存 -->
      <SettingsModal
        v-model:show="settingsOpen"
        :family-peers="familyPeers"
        :tasks="snapshot.tasks"
        :default-workdir="mofangDock?.defaultDir ?? ''"
        :model-snapshot="mofangDock?.modelSnapshot ?? null"
        :config-changes="configChanges"
        :mokb-registered="mokbRegistered"
        :mokb-status-message="mokbStatusMessage"
        @saved="refreshSnapshot"
        @view-task="viewTask"
        @reanalyze="reanalyzeFromSettings"
      />
    </div>
  </n-config-provider>
</template>

<style>
/* 主题变量/滚动条/标题栏品牌块统一来自 docs/family/design/family-theme.css + family-modern.css（main.ts 引入）。
   这里只保留墨渠工作台布局与卡片细节（2026-12-06 现代化改版：色板统一墨青、质感走 fx-* 套件）。 */
.app-shell {
  position: relative; isolation: isolate; display: flex; flex-direction: column; height: 100vh; overflow: hidden;
  background: var(--bg); color: var(--ink); font-size: 13px;
}
.app-shell::before {
  content: ''; position: absolute; z-index: -1; inset: 0; pointer-events: none;
  background:
    radial-gradient(ellipse at 18% -10%, var(--ambient-1), transparent 48%),
    radial-gradient(ellipse at 100% 0%, var(--ambient-2), transparent 38%);
}
.app-header {
  -webkit-app-region: drag;
  display: flex; align-items: center; gap: 16px;
  height: 52px; padding: 0 18px; flex-shrink: 0;
  padding-right: max(18px, calc(100vw - (env(titlebar-area-x, 0px) + env(titlebar-area-width, 100vw))));
  border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--panel) 92%, transparent);
  backdrop-filter: blur(18px); user-select: none;
}
.app-brand { display: flex; align-items: center; gap: 10px; min-width: 0; color: var(--ink); }
.brand-mark { width: 32px; height: 32px; flex-shrink: 0; border-radius: 8px; box-shadow: 0 3px 10px rgba(21, 44, 64, .16); }
.brand-copy { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.brand-name { font-size: 16px; font-weight: 700; letter-spacing: .08em; }
.brand-en { font-size: 11px; color: var(--muted); white-space: nowrap; }
.status-cluster { display: flex; align-items: center; gap: 6px; margin-left: 12px; font-size: 12px; color: var(--ink2); }
.cluster-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; -webkit-app-region: no-drag; }
.family-chip { cursor: pointer; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--line); background: color-mix(in srgb, var(--panel) 82%, transparent); transition: border-color .18s ease, box-shadow .18s ease; }
.family-chip:hover { border-color: color-mix(in srgb, var(--primary) 40%, var(--line)); box-shadow: 0 1px 6px color-mix(in srgb, var(--primary) 15%, transparent); }
.header-icon { width: 15px; height: 15px; flex-shrink: 0; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.app-tabs { display: flex; align-items: center; gap: 6px; margin-left: auto; flex-shrink: 0; }
.hdr-btn { -webkit-app-region: no-drag; }
.theme-caret { margin-left: 7px; font-size: 14px; line-height: 1; }
/* 家族在线 popover 行 */
.family-pop { display: flex; flex-direction: column; gap: 2px; }
.family-pop-row { display: flex; align-items: center; gap: 8px; padding: 6px 4px; border-radius: 8px; font-size: 12px; color: var(--ink); }
.family-pop-row:hover { background: var(--surface-hover); }
.family-pop-state { margin-left: auto; font-size: 11px; text-align: right; overflow-wrap: anywhere; }
.family-pop-empty { padding: 10px 4px; font-size: 12px; }

/* ── 两列工作台（2026-12-12：三列 → 两列）：高度给死，页面不滚动、栏不滚动；左栏拖拽调宽 ── */
.workbench {
  flex: 1; min-height: 0;
  display: grid; grid-template-columns: var(--left-width, 268px) minmax(420px, 1fr); gap: 14px;
  padding: 14px; overflow: hidden;
  transition: grid-template-columns .18s ease;
}
.workbench.no-anim { transition: none; }
/* 两栏显式占位（卡片只放进各自的 .col，见文件头说明）。栏本身不滚动，滚动条只出现在卡片内容区。 */
.col { display: flex; flex-direction: column; gap: 10px; min-height: 0; overflow: hidden; }
.col-left { grid-column: 1; }
.col-main { grid-column: 2; min-width: 0; }

/* ── 卡片：标题固定在上，内容区（.pane-body）放不下时自己滚动；质感由 fx-card 套件加工。
   注意 family-theme 的 .pane 自带 height:100%——工作台卡片是 flex 子项，高度由槽位 flex
   分配，必须解掉 100%（否则 basis 变成整栏高，决策按钮被挤出视口——墨忆同款坑） ── */
.workbench .pane { height: auto; }
.pane {
  position: relative; min-height: 0; overflow: hidden;
  background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--fx-radius, 16px);
  padding: 16px; display: flex; flex-direction: column; gap: 10px;
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.col-left .pane { padding: 14px; }
.pane-title { flex-shrink: 0; font-size: 13px; font-weight: 650; letter-spacing: .03em; color: var(--ink); }
.pane-title::before { content: ''; display: inline-block; width: 3px; height: 12px; margin-right: 8px; border-radius: 99px; background: var(--primary); vertical-align: -1px; }
.pane-body {
  flex: 1 1 auto; min-height: 0; overflow-y: auto;
  display: flex; flex-direction: column; gap: 10px;
  scrollbar-width: thin; scrollbar-color: var(--scroll-thumb, rgba(46,125,107,.3)) transparent;
}
.pane-body::-webkit-scrollbar { width: 7px; height: 7px; }
.pane-body::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb, rgba(46,125,107,.3)); border-radius: 99px; border: 2px solid transparent; background-clip: padding-box; }
.col-left .pane-body { gap: 8px; }

/* 左栏给高规则（现在两张卡：来源接入[含接入方清单] + 产物出口）：
   来源接入只抱内容（2026-12-06 用户反馈：不再 flex:1 撑满整列），产物出口紧凑跟随；列尾留白是诚实布局 */
.pane-src { flex: 0 1 auto; }
.pane-outlet { flex: 0 1 auto; min-height: 96px; max-height: 44%; }

/* ── 主卡：页签行固定在上；「当前任务」= 步骤条 + 正文（滚动）+ 执行日志条 + 决策按钮（底部）；
   「任务轨迹」= 技能清单 + 时间线（滚动）。内边距由内部各区自己给，主卡本身为 0 ── */
.main-pane { flex: 1 1 0; padding: 0; gap: 0; }
.main-head {
  display: flex; align-items: center; gap: 12px; flex-shrink: 0;
  padding: 10px 16px 8px; border-bottom: 1px solid var(--line);
}
.main-tabs { width: 220px; flex-shrink: 0; }
.main-head-side { margin-left: auto; display: flex; align-items: center; gap: 8px; min-width: 0; }
.main-pane .stage-strip { padding: 8px 16px 0; flex-shrink: 0; }
.main-pane .flow-track { width: auto; margin: 6px 16px 0; flex-shrink: 0; }
.main-pane .pane-body { padding: 10px 16px; }
.pinned-bar {
  display: flex; align-items: center; gap: 8px; flex-shrink: 0;
  padding: 4px 8px 4px 10px; border: 1px dashed var(--line); border-radius: 8px; background: var(--panel2); font-size: 12px;
}
.pinned-bar .n-button { margin-left: auto; }

/* 接入方清单（并入来源卡，2026-12-06；2026-12-07 改 naive NTag：背景色表状态，说明挂悬停） */
.adapter-block { border-top: 1px dashed var(--line); padding-top: 6px; }
.adapter-note { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; line-height: 1.6; margin-bottom: 6px; }
.adapter-chips { display: flex; flex-wrap: wrap; gap: 4px 5px; }

/* 任务轨迹（2026-12-07：调用记录+操作记录按 task_id 归组合并；2026-12-12 并入主卡页签） */
.trace-tools {
  display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; flex-shrink: 0;
  padding: 10px 16px 8px; border-bottom: 1px dashed var(--line);
}
.trace-note { flex-basis: 100%; font-size: 11.5px; line-height: 1.6; }
.trace-group { border-bottom: 1px dashed var(--line); padding-bottom: 8px; margin-bottom: 8px; }
.trace-group:last-child { border-bottom: 0; margin-bottom: 0; }
.trace-head { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.trace-title { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.trace-time { flex-shrink: 0; font-size: 11px; }

/* 执行日志面板（2026-12-08 定案 §7.5；默认收起只占一行）：展开后固定高度、内容自滚；失败行红色、停止行黄色 */
.log-pane { display: flex; flex-direction: column; min-height: 0; flex-shrink: 0; border-top: 1px solid var(--line); }
.log-pane.collapsed { flex: none; }
.log-pane:not(.collapsed) { flex: 0 0 200px; }
.log-head { display: flex; align-items: center; gap: 10px; padding: 6px 16px; cursor: pointer; user-select: none; }
.log-head h3 { margin: 0; font-size: 13px; flex-shrink: 0; }
.log-summary { font-size: 11px; color: var(--muted); flex-shrink: 0; }
.log-last {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px;
  font-size: 11.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.log-chevron { margin-left: auto; color: var(--muted); font-size: 11px; flex-shrink: 0; }
.log-body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 0 16px 8px; display: flex; flex-direction: column; gap: 2px; }
.log-row { display: flex; align-items: baseline; gap: 8px; font-size: 11.5px; line-height: 1.8; min-width: 0; }
.log-row.log-failed { color: var(--danger, #e5484d); }
.log-row.log-stopped { color: var(--warning, #d97706); }
.log-time { flex: none; font-variant-numeric: tabular-nums; }
.log-stage { flex: none; font-weight: 600; }
.log-path { flex: none; }
.log-status { flex: none; font-weight: 700; }
.log-status.st-done { color: var(--ok, #30a46c); }
.log-status.st-failed { color: var(--danger, #e5484d); }
.log-status.st-stopped { color: var(--warning, #d97706); }
.log-status.st-skipped { color: var(--muted); }
.log-detail { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: inherit; }
.log-elapsed { flex: none; }
.log-errcode { flex: none; font-size: 10px; padding: 0 6px; border-radius: 8px; background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent); color: var(--danger, #e5484d); }

.acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.error { color: var(--danger); font-size: 12px; line-height: 1.5; }
.detect-result { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mono { font-family: Consolas, monospace; font-size: 11px; color: var(--ink2); word-break: break-all; }
.dim { color: var(--muted); }
.hint { color: var(--muted); font-size: 12px; line-height: 1.65; }
/* 工具准备的进度或失败原因：文字占满剩余宽度，可换行；按钮固定在右侧 */
.adapter-note > span { min-width: 0; overflow-wrap: anywhere; }
.out-row { display: flex; align-items: center; gap: 6px; font-size: 12px; flex-wrap: wrap; }
.out-path { padding: 7px 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel2); font-size: 10px; }
/* 技能清单：放不下时换行；用途见悬停提示 */
.skill-label { font-size: 12px; }
.skill-chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px;
  border: 1px solid var(--line); border-radius: 999px; background: var(--panel2);
  font-size: 12px; color: var(--ink2); white-space: nowrap;
}
.skill-ver { font-size: 10px; }
/* 状态点 */
.mo-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.mo-dot.ok { background: #18a058; box-shadow: 0 0 0 3px rgba(24, 160, 88, .15); }
.mo-dot.idle { background: #f0a020; }
.mo-dot.off { background: #c2c2cc; }

/* 管线步骤条（R9 步骤指示，2026-12-10 排版修正）：
   - 窄栏分两行：第一行到「决策门」的主链，第二行是决策通过后的三步；
   - 行内等长均分剩余宽度；容器够宽时自动并回一行（按真实栏宽判断）。 */
.stage-strip { display: flex; align-items: center; flex-wrap: wrap; row-gap: 8px; padding: 2px 0; }
.stage { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); white-space: nowrap; flex-shrink: 0; }
.stage-num { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: 50%; border: 1px solid var(--line); background: var(--panel2); font-size: 11px; flex-shrink: 0; }
.stage.active { color: var(--accent-text); font-weight: 600; }
.stage.active .stage-num { border-color: var(--accent-text); background: var(--primary-weak); color: var(--accent-text); }
.stage.done { color: var(--ink2); }
.stage.done .stage-num { background: #18a058; border-color: #18a058; color: #fff; }
.stage.halt { color: var(--ink2); font-weight: 600; }
.stage.halt .stage-num { background: var(--danger, #e5484d); border-color: var(--danger, #e5484d); color: #fff; }
.stage.halt.stopped .stage-num { background: var(--warning, #d97706); border-color: var(--warning, #d97706); }
/* 连接线：步骤之间的小箭头 */
.stage-arrow { flex: 0 0 auto; width: 16px; height: 1px; margin: 0 4px; background: var(--line); position: relative; }
.stage-arrow::after { content: ''; position: absolute; right: -1px; top: 50%; transform: translateY(-50%); border: 3.5px solid transparent; border-right: 0; border-left: 5px solid var(--faint); }
.stage-arrow.done { background: #18a058; }
.stage-arrow.done::after { border-left-color: #18a058; }
.stage-idle { margin: 0; max-width: 520px; text-align: center; }
/* 流动条纹（U-18） */
.flow-track { width: 100%; height: 5px; border-radius: 999px; background: var(--line); overflow: hidden; }
.flow-track i {
  display: block; width: 100%; height: 100%; border-radius: 999px;
  background: repeating-linear-gradient(45deg, var(--primary) 0 10px, color-mix(in srgb, var(--primary) 55%, transparent) 10px 20px);
  animation: mo-flow .8s linear infinite;
}
@keyframes mo-flow { to { background-position: 28px 0; } }

/* 当前任务 + 决策门 */
.task-title { font-size: 13px; font-weight: 600; color: var(--ink); }
.task-src { font-size: 11px; }
.task-detail { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
.task-end { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--line); padding-top: 8px; }
.gate { display: flex; flex-direction: column; gap: 10px; border-top: 1px solid var(--line); padding-top: 10px; }
.gate-verdict { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.task-model { padding: 2px 8px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel2); }
.gate-reason { flex-basis: 100%; white-space: pre-wrap; overflow-wrap: anywhere; }
.gate-points { display: flex; flex-direction: column; gap: 6px; }
.point-row { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(72px, 22%); align-items: flex-start; gap: 8px; }
.point-row .n-checkbox { margin-top: 4px; }
.point-input { min-width: 0; }
.point-anchor { margin-top: 6px; text-align: right; overflow-wrap: anywhere; }
/* 手动补一条知识点：加号 + 内容 + 出处锚点（可不填）+ 添加 */
.point-add { display: grid; grid-template-columns: auto minmax(0, 1fr) minmax(96px, 22%) auto; align-items: center; gap: 8px; padding-top: 4px; border-top: 1px dashed var(--line); }
.point-add-mark { width: 20px; text-align: center; color: var(--muted); font-size: 15px; line-height: 1; }
.point-anchor-input { min-width: 0; }
/* 决策按钮固定在卡片底部：知识点再多也不用滚动去找按钮 */
.gate-acts { display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; border-top: 1px solid var(--line); padding: 10px 16px 12px; }
.gate-acts-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.gate-reject { margin-left: auto; }
.gate-tip { margin: 0; }
.delivery-result { display: flex; flex-direction: column; gap: 7px; border-top: 1px solid var(--line); padding-top: 10px; }
.delivery-result h4 { font-size: 13px; }
.reference-row { display: flex; align-items: flex-start; gap: 7px; }
.mid-empty { margin: auto; }

/* 调用记录（n-collapse）：一条调用一张小卡，点标题展开收发内容 */
.pane-calls .call-list { display: flex; flex-direction: column; gap: 6px; }
.pane-calls .n-collapse-item { border: 1px solid var(--line); border-radius: 10px; padding: 0 10px; background: color-mix(in srgb, var(--panel) 55%, transparent); }
.pane-calls .n-collapse-item__header { padding: 8px 2px; }
.pane-calls .n-collapse-item__header-main { min-width: 0; }
.pane-calls .n-collapse-item-arrow { flex-shrink: 0; }
.pane-calls .n-collapse-item__content-inner { padding: 0 2px 10px 20px; }
.call-head { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; font-size: 12px; font-weight: 500; }
.call-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.call-line b { flex-shrink: 0; }
.call-fail { flex-shrink: 0; color: var(--danger); }
.call-meta { margin-left: auto; flex-shrink: 0; font-weight: 400; }
.call-sub { font-weight: 400; overflow-wrap: anywhere; }
.call-error { margin: 0 0 8px; overflow-wrap: anywhere; }
.call-label { margin: 8px 0 3px; font-size: 12px; font-weight: 600; color: var(--ink); }
/* 收发内容不套内层滚动条：长内容跟随卡片内容区一起滚动 */
.call-pre {
  margin: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel2);
  font-family: Consolas, monospace; font-size: 11px; line-height: 1.55;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.call-more { margin-top: 4px; }

/* 操作记录：时间与类别占第一行，内容独占一行、按栏宽换行 */
.op-row { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 4px 6px; font-size: 12px; padding-bottom: 5px; border-bottom: 1px dashed var(--line); }
.op-row:last-child { border-bottom: none; padding-bottom: 0; }
.op-head { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px; }
.op-text { grid-column: 1 / -1; color: var(--ink2); line-height: 1.55; overflow-wrap: anywhere; }

/* 窄窗（最小 1080）：仍是两列，左栏收窄为固定宽；拖拽把手随之隐藏（固定宽下无意义） */
@media (max-width: 1180px) {
  .workbench { grid-template-columns: 236px minmax(0, 1fr); gap: 10px; padding: 10px; }
  .col-resizer { display: none; }
  .brand-en { display: none; }
  .point-row { grid-template-columns: auto minmax(0, 1fr); }
  .point-anchor { grid-column: 2; text-align: left; margin-top: 0; }
  .point-add { grid-template-columns: auto minmax(0, 1fr) auto; }
  .point-anchor-input { display: none; }
  .main-tabs { width: 190px; }
}
/* 矮窗（高度 ≤760px，如最小尺寸 1080×680）：侧栏卡片收窄内边距，尽量多露出内容 */
@media (max-height: 760px) {
  .col-left .pane { padding: 10px; gap: 8px; }
  .col-left .pane-body { gap: 6px; }
}
@media (prefers-reduced-motion: reduce) {
  .flow-track i { animation: none; }
}
</style>
