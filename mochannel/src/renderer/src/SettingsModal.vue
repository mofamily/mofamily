<script setup lang="ts">
// 设置弹窗（2026-12-12 用户定案：右侧抽屉 → 弹窗 + 左侧分类，对照墨坊设置页）。
// 形态：左侧分类导航 + 右侧内容区 + 底栏（说明 / 取消 / 保存设置）。
// 口径：关闭行为、产物出口、墨坊工作目录走「草稿 → 保存设置」统一落盘（不边点边存）；
// 连接测试、会话绑定、最近任务是即时动作（它们是操作，不是设置项），做完即生效并留变更记录。
// 只呈现后端真实已有的能力：读不到、没配置、对方没运行，都如实写出来，不放空壳开关。
import { computed, ref, watch } from 'vue';
import { NButton, NCheckbox, NCollapse, NCollapseItem, NInput, NModal, NRadioGroup, NRadioButton, NSelect, NTag } from 'naive-ui';
import { setThemeChoice, themeChoice, type FamilyPeer, type TaskSnapshot, type AgentSnapshot, type AgentRoutes, MOFANG_ID, AGENT_STEP_LABEL, AGENT_METHOD_LABEL } from './state.ts';

interface AppSettings { closeAction: 'quit' | 'tray'; outboxDir: string | null; mofangWorkdir: string | null }
interface SkillPromptInfo { id: string; version: string; purpose: string; tools: string[]; output: string; systemPrompt: string }
interface Binding { source: string; title: string; sessionId: string; sessionTitle: string; workdir: string; updatedAt: string }
interface MofangTestResult { online: boolean; version?: string | null; detail: string }
interface ConfigChange { time: string; field: string; old_value: string | null; new_value: string | null; origin: string }
interface RebindDraft { source: string; title: string; options: Array<{ label: string; value: string }>; pick: string | null; busy: boolean; error: string }

type Section = 'close' | 'appearance' | 'outbox' | 'mofang' | 'skills' | 'agents' | 'family';

const props = defineProps<{
  show: boolean;
  familyPeers: FamilyPeer[];
  tasks: TaskSnapshot[];
  defaultWorkdir: string;
  modelSnapshot: { model: string; provider: string; capturedAt: string } | null;
  configChanges: ConfigChange[];
  mokbRegistered: boolean | null;
  mokbStatusMessage: string;
}>();
const emit = defineEmits<{
  (event: 'update:show', value: boolean): void;
  (event: 'saved'): void;
  (event: 'view-task', id: string): void;
  (event: 'reanalyze', id: string): void;
}>();

const NAV: Array<{ heading: string; items: Array<{ key: Section; label: string }> }> = [
  { heading: '通用', items: [{ key: 'close', label: '关闭行为' }, { key: 'appearance', label: '外观' }] },
  { heading: '产物', items: [{ key: 'outbox', label: '产物出口' }] },
  { heading: 'AGENT', items: [{ key: 'mofang', label: '墨坊对接' }, { key: 'agents', label: '外部 Agent' }, { key: 'skills', label: '技能与提示词' }] },
  { heading: '系统', items: [{ key: 'family', label: '家族状态' }] },
];
const section = ref<Section>('close');

const EMPTY: AppSettings = { closeAction: 'quit', outboxDir: null, mofangWorkdir: null };
const dir = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
function normalize(value: Partial<AppSettings> | null | undefined): AppSettings {
  return {
    closeAction: value?.closeAction === 'tray' ? 'tray' : 'quit',
    outboxDir: dir(value?.outboxDir),
    mofangWorkdir: dir(value?.mofangWorkdir),
  };
}
const saved = ref<AppSettings>({ ...EMPTY });
const draft = ref<AppSettings>({ ...EMPTY });
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(saved.value));
const saving = ref(false);
const note = ref('');
const skillPromptList = ref<SkillPromptInfo[]>([]);

// 墨坊对接：连接状态 / 会话绑定 / 工作目录占用
const connection = ref<MofangTestResult | null>(null);
const testing = ref(false);
const bindings = ref<Binding[] | null>(null);
// undefined = 还在读；null = 目录没配置或读不了
const stats = ref<{ sources: number; files: number; bytes: number } | null | undefined>(undefined);
const rebinding = ref<RebindDraft | null>(null);
const busyBinding = ref<string | null>(null);
const workdir = computed(() => draft.value.mofangWorkdir || props.defaultWorkdir);

// 外部 agent（《外部Agent接入方案》2026-12-20 一期）：档案的增改删、测试、三步默认安排。
// 口径：墨坊是内置默认；外部 agent 可选。添加 / 修改 / 删除 / 测试 / 改安排都是即时动作，做完即生效并留变更记录。
// 一期只做两种接入方式：① 按家族规范提供 MCP 服务 ② 一次性问答命令行（领活、经墨枢派发在二期三期放开）。
interface AgentPreset { id: string; name: string; unavailable: string; note: string; config: Record<string, unknown> }
interface AgentPayload { agents: AgentSnapshot[]; routes: AgentRoutes }
/** 编辑表单：参数和时限在表单里是文字，保存时才转成数组 / 数字。 */
interface AgentForm {
  id: string; isNew: boolean; name: string; method: 'mcp' | 'command'; enabled: boolean; steps: string[];
  command: string; args: string; promptVia: 'stdin' | 'arg'; output: 'text' | 'json'; outputField: string; timeoutSec: string;
}
const STEP_KEYS: Array<{ key: string; label: string }> = [
  { key: 'analyze', label: '甄别' }, { key: 'verify', label: '联网验证' }, { key: 'source', label: '取正文' },
];
const agentList = ref<AgentSnapshot[]>([]);
const routes = ref<AgentRoutes>({ analyze: MOFANG_ID, verify: MOFANG_ID, source: MOFANG_ID });
const presets = ref<AgentPreset[]>([]);
const form = ref<AgentForm | null>(null);
const presetNote = ref('');
const agentBusy = ref(false);
const testingId = ref<string | null>(null);
const confirmDeleteId = ref<string | null>(null);

const splitLines = (text: string): string[] => text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
function applyPayload(payload: AgentPayload): void {
  agentList.value = payload.agents;
  routes.value = { ...routes.value, ...payload.routes };
}
async function loadAgents(): Promise<void> {
  try {
    const payload = (await window.mochannel.agentList()) as AgentPayload & { presets?: AgentPreset[] };
    applyPayload(payload);
    presets.value = payload.presets ?? [];
  } catch (e) { note.value = `外部 agent 清单读取失败：${(e as Error).message}`; }
}
function emptyForm(): AgentForm {
  return { id: `agent-${Date.now()}`, isNew: true, name: '', method: 'mcp', enabled: true, steps: ['analyze'], command: '', args: '', promptVia: 'stdin', output: 'text', outputField: '', timeoutSec: '' };
}
function startNew(): void { presetNote.value = ''; form.value = emptyForm(); }
function toggleStep(key: string, on: boolean): void {
  const f = form.value;
  if (!f) return;
  f.steps = on ? [...new Set([...f.steps, key])] : f.steps.filter(step => step !== key);
}
const formTitle = computed(() => {
  const f = form.value;
  if (!f) return '';
  return f.isNew ? '添加外部 agent' : `修改「${agentList.value.find(agent => agent.id === f.id)?.name ?? f.name}」`;
});
function startPreset(preset: AgentPreset): void {
  if (preset.unavailable) return;
  const cfg = preset.config as Partial<Record<string, unknown>>;
  const target = emptyForm();
  target.id = `${preset.id}-${Date.now()}`;
  target.name = preset.name;
  target.method = 'command';
  target.command = typeof cfg.command === 'string' ? cfg.command : '';
  target.args = Array.isArray(cfg.args) ? (cfg.args as string[]).join('\n') : '';
  target.promptVia = cfg.promptVia === 'arg' ? 'arg' : 'stdin';
  target.output = cfg.output === 'json' ? 'json' : 'text';
  presetNote.value = preset.note;
  form.value = target;
}
function editAgent(agent: AgentSnapshot): void {
  const cfg = agent.config as Partial<Record<string, unknown>>;
  form.value = {
    id: agent.id, isNew: false, name: agent.name, method: agent.method === 'command' ? 'command' : 'mcp', enabled: agent.enabled, steps: [...agent.steps],
    command: typeof cfg.command === 'string' ? cfg.command : '',
    args: Array.isArray(cfg.args) ? (cfg.args as string[]).join('\n') : '',
    promptVia: cfg.promptVia === 'arg' ? 'arg' : 'stdin',
    output: cfg.output === 'json' ? 'json' : 'text',
    outputField: typeof cfg.outputField === 'string' ? cfg.outputField : '',
    timeoutSec: typeof cfg.timeoutMs === 'number' && cfg.timeoutMs > 0 ? String(Math.round(cfg.timeoutMs / 1000)) : '',
  };
  presetNote.value = '';
}
/** 表单 → 交给主进程的档案（纯对象）。不合要求的地方在这里先说清楚，主进程还会再校验一遍。 */
function formToProfile(): Record<string, unknown> {
  const f = form.value!;
  const config: Record<string, unknown> = { command: f.command.trim(), args: splitLines(f.args) };
  if (f.method === 'command') {
    config.promptVia = f.promptVia;
    config.output = f.output;
    if (f.output === 'json') config.outputField = f.outputField.trim();
    if (f.timeoutSec.trim()) {
      const seconds = Number(f.timeoutSec);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('最长等待要填一个大于 0 的秒数，或者留空');
      config.timeoutMs = Math.round(seconds * 1000);
    }
  }
  return { id: f.id.trim(), name: f.name.trim(), method: f.method, enabled: f.enabled, steps: [...f.steps], config };
}
function checkForm(): void {
  const f = form.value;
  if (!f) throw new Error('没有在编辑的 agent');
  if (!f.name.trim()) throw new Error('请填写名称');
  if (!f.id.trim()) throw new Error('请填写标识');
  if (!f.command.trim()) throw new Error('请填写启动命令');
  if (f.method === 'command' && f.output === 'json' && !f.outputField.trim()) throw new Error('答案从 JSON 里取时，要填写答案所在的字段');
  formToProfile();
}
async function saveForm(): Promise<void> {
  try { checkForm(); } catch (e) { note.value = (e as Error).message; return; }
  agentBusy.value = true;
  try {
    applyPayload((await window.mochannel.agentSave(formToProfile())) as AgentPayload);
    form.value = null; presetNote.value = '';
    note.value = '外部 agent 已保存。';
  } catch (e) { note.value = `保存失败：${(e as Error).message}`; }
  finally { agentBusy.value = false; }
}
async function testForm(): Promise<void> {
  try { checkForm(); } catch (e) { note.value = (e as Error).message; return; }
  agentBusy.value = true;
  try {
    const out = (await window.mochannel.agentTest(formToProfile())) as { result: { ok: boolean; message: string; elapsedMs: number } };
    note.value = `测试${out.result.ok ? '通过' : '没通过'}（${out.result.elapsedMs} 毫秒）：${out.result.message}`;
  } catch (e) { note.value = `测试没完成：${(e as Error).message}`; }
  finally { agentBusy.value = false; }
}
async function testSaved(agent: AgentSnapshot): Promise<void> {
  testingId.value = agent.id;
  try {
    const out = (await window.mochannel.agentTest(JSON.parse(JSON.stringify(agent)))) as { result: { ok: boolean; message: string; elapsedMs: number }; agents: AgentSnapshot[]; routes: AgentRoutes };
    applyPayload(out);
    note.value = `「${agent.name}」测试${out.result.ok ? '通过' : '没通过'}（${out.result.elapsedMs} 毫秒）：${out.result.message}`;
  } catch (e) { note.value = `测试没完成：${(e as Error).message}`; }
  finally { testingId.value = null; }
}
async function setAgentEnabled(agent: AgentSnapshot, enabled: boolean): Promise<void> {
  try { applyPayload((await window.mochannel.agentSave({ ...JSON.parse(JSON.stringify(agent)), enabled })) as AgentPayload); }
  catch (e) { note.value = `保存失败：${(e as Error).message}`; }
}
/** 删除要点两次：第一次只是把它标成「确认删除」，再点一次才真的删。 */
async function removeAgent(agent: AgentSnapshot): Promise<void> {
  if (confirmDeleteId.value !== agent.id) { confirmDeleteId.value = agent.id; return; }
  confirmDeleteId.value = null;
  agentBusy.value = true;
  try { applyPayload((await window.mochannel.agentDelete(agent.id)) as AgentPayload); }
  catch (e) { note.value = `删除失败：${(e as Error).message}`; }
  finally { agentBusy.value = false; }
}
/** 某一步能选的：墨坊 + 启用且能做这一步的外部 agent；用不了的也列出来但不可选，并写明原因。 */
function routeOptions(step: string) {
  return [
    { label: '墨坊（内置默认）', value: MOFANG_ID },
    ...agentList.value.map(agent => {
      const usable = agent.enabled && agent.steps.includes(step);
      return { label: usable ? agent.name : `${agent.name}（${agent.enabled ? '不能做这一步' : '已停用'}）`, value: agent.id, disabled: !usable };
    }),
  ];
}
async function setRoute(step: string, id: string): Promise<void> {
  if (id === routes.value[step]) return;
  try { applyPayload((await window.mochannel.agentRoutes({ [step]: id })) as AgentPayload); }
  catch (e) { note.value = `安排没有改成功：${(e as Error).message}`; }
}
const agentStepText = (agent: AgentSnapshot): string => agent.steps.map(step => AGENT_STEP_LABEL[step] ?? step).join('、') || '无';
const agentTestTime = (at: string): string => (typeof at === 'string' && at.length >= 16 ? at.slice(5, 16).replace('T', ' ') : at);

const SKILL_LABELS: Record<string, string> = { 'mochannel.screen': '甄别', 'mochannel.verify': '联网验证', 'mochannel.source-agent': '来源获取 agent' };
const CONFIG_FIELD_LABEL: Record<string, string> = { mofangWorkdir: '墨坊工作目录', outboxDir: '产物出口目录', closeAction: '关闭行为', sessionBinding: '会话绑定', agent: '外部 agent', agentRoutes: '谁来做什么' };
const STATUS_LABEL: Record<string, string> = {
  queued: '排队中', extracting: '文本化中', analyzing: '甄别中', gating: '等待决策', verifying: '联网验证中',
  refining: '墨坊梳理中', generating: '双格式产出中', done: '完成', stopped: '已停止', failed: '失败',
};

const recentTasks = computed(() => props.tasks.slice(0, 6));
const canReanalyze = (task: TaskSnapshot): boolean => task.user_decision === 'pending' && ['gating', 'failed', 'stopped'].includes(task.status);
const connectionText = computed(() => {
  const peer = connection.value;
  if (testing.value) return '正在测试…';
  if (!peer) return '还没测试';
  return peer.online ? `已连接${peer.version ? ` · 墨坊 ${peer.version}` : ''}` : (peer.detail || '墨坊未运行');
});
const statsText = computed(() => {
  if (stats.value === undefined) return '正在统计…';
  if (stats.value === null) return '工作目录还不存在（第一次归档文件时会自动创建）';
  const size = stats.value.bytes < 1024 * 1024 ? `${Math.round(stats.value.bytes / 1024)} KB` : `${(stats.value.bytes / 1024 / 1024).toFixed(1)} MB`;
  return `已归档 ${stats.value.sources} 个数据源 · ${stats.value.files} 个文件 · ${size}`;
});

function pad(n: number): string { return String(n).padStart(2, '0'); }
/** 月日 时分（主进程给的是 UTC，这里按本地时间显示）。 */
function fmtShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function testConnection(): Promise<void> {
  testing.value = true;
  try {
    connection.value = (await window.mochannel.mofangTest()) as MofangTestResult;
  } catch (e) {
    connection.value = { online: false, detail: `测试失败：${(e as Error).message}` };
  } finally {
    testing.value = false;
  }
}
async function loadBindings(): Promise<void> {
  try { bindings.value = (await window.mochannel.mofangBindings()) as Binding[]; } catch { bindings.value = null; }
}
async function loadStats(): Promise<void> {
  stats.value = undefined;
  try { stats.value = (await window.mochannel.workspaceStats()) as { sources: number; files: number; bytes: number } | null; } catch { stats.value = null; }
}
async function load(): Promise<void> {
  note.value = '';
  section.value = 'close';
  rebinding.value = null;
  try {
    saved.value = normalize((await window.mochannel.appSettingsGet()) as Partial<AppSettings>);
    draft.value = { ...saved.value };
  } catch { /* 桥未建立时用默认值 */ }
  try { skillPromptList.value = (await window.mochannel.skillPrompts()) as SkillPromptInfo[]; } catch { /* 提示词清单拿不到时留空 */ }
  void testConnection();
  void loadBindings();
  void loadStats();
  void loadAgents();
}
watch(() => props.show, value => { if (value) void load(); });

async function save(): Promise<void> {
  if (!dirty.value || saving.value) return;
  saving.value = true;
  try {
    const patch: Record<string, unknown> = {};
    if (draft.value.closeAction !== saved.value.closeAction) patch.closeAction = draft.value.closeAction;
    if (draft.value.outboxDir !== saved.value.outboxDir) patch.outboxDir = draft.value.outboxDir;
    if (draft.value.mofangWorkdir !== saved.value.mofangWorkdir) patch.mofangWorkdir = draft.value.mofangWorkdir;
    saved.value = normalize((await window.mochannel.appSettingsSet(patch)) as Partial<AppSettings>);
    draft.value = { ...saved.value };
    note.value = '已保存。产物出口变了的话，墨库扫描源会跟着重新指向。';
    emit('saved');
    void loadStats();
    void loadBindings();
  } catch (e) {
    note.value = `保存失败：${(e as Error).message}`;
  } finally {
    saving.value = false;
  }
}
async function pickOutbox(): Promise<void> {
  try {
    const picked = (await window.mochannel.pickDir()) as string | null;
    if (picked) draft.value.outboxDir = picked;
  } catch (e) { note.value = `选择目录失败：${(e as Error).message}`; }
}
async function pickWorkdir(): Promise<void> {
  try {
    const picked = (await window.mochannel.pickDir()) as string | null;
    if (picked) draft.value.mofangWorkdir = picked;
  } catch (e) { note.value = `选择目录失败：${(e as Error).message}`; }
}
function resetOutbox(): void { draft.value.outboxDir = null; }
function resetWorkdir(): void { draft.value.mofangWorkdir = null; }

async function unbind(item: Binding): Promise<void> {
  if (busyBinding.value) return;
  busyBinding.value = item.source;
  try {
    const result = (await window.mochannel.mofangUnbind(item.source)) as { ok: boolean; error?: string };
    note.value = result.ok ? `已解除「${item.title}」的会话绑定——下次处理这个数据源时重新建会话（文件和墨坊里的旧会话都保留）。` : (result.error ?? '解除失败');
    await loadBindings();
    emit('saved');
  } catch (e) {
    note.value = `解除失败：${(e as Error).message}`;
  } finally {
    busyBinding.value = null;
  }
}
async function startRebind(item: Binding): Promise<void> {
  const draft: RebindDraft = { source: item.source, title: item.title, options: [], pick: null, busy: true, error: '' };
  rebinding.value = draft;
  try {
    const result = (await window.mochannel.mofangSessions(item.workdir)) as { ok: boolean; sessions?: Array<{ id: string; title: string; message_count: number }>; error?: string };
    if (!result.ok) draft.error = `读不到墨坊会话列表：${result.error ?? ''}`;
    else {
      draft.options = (result.sessions ?? []).map(session => ({ label: `${session.title}（${session.message_count} 轮对话）`, value: session.id }));
      if (!draft.options.length) draft.error = '这个数据源的目录下还没有别的会话——可以点「新建会话」。';
    }
  } catch (e) {
    draft.error = (e as Error).message;
  } finally {
    draft.busy = false;
  }
}
async function confirmRebind(): Promise<void> {
  const current = rebinding.value;
  if (!current?.pick || busyBinding.value) return;
  busyBinding.value = current.source;
  try {
    const result = (await window.mochannel.mofangRebind({ source: current.source, sessionId: current.pick })) as { ok: boolean; error?: string };
    note.value = result.ok ? `「${current.title}」已换到选定的会话。` : (result.error ?? '换绑失败');
  } catch (e) {
    note.value = `换绑失败：${(e as Error).message}`;
  } finally {
    busyBinding.value = null;
    rebinding.value = null;
    await loadBindings();
    emit('saved');
  }
}
async function newSession(item: Binding): Promise<void> {
  if (busyBinding.value) return;
  busyBinding.value = item.source;
  try {
    const result = (await window.mochannel.mofangRebind({ source: item.source })) as { ok: boolean; error?: string };
    note.value = result.ok ? `已为「${item.title}」新建会话——之后的梳理在这个新会话里进行。` : (result.error ?? '新建会话失败');
    await loadBindings();
    emit('saved');
  } catch (e) {
    note.value = `新建会话失败：${(e as Error).message}`;
  } finally {
    busyBinding.value = null;
  }
}

const footerNote = computed(() => {
  if (dirty.value) return '有未保存的改动。';
  return note.value || '改动在点「保存设置」后生效；连接测试、会话绑定和最近任务里的操作做完即生效。';
});
</script>

<template>
  <n-modal
    :show="show"
    preset="card"
    title="设置"
    class="fx-modal settings-modal"
    :bordered="false"
    :mask-closable="false"
    :style="{ width: '880px', maxWidth: 'calc(100vw - 48px)' }"
    :content-style="{ padding: '0' }"
    :header-style="{ padding: '14px 20px 12px' }"
    :footer-style="{ padding: '12px 20px' }"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <div class="settings-layout">
      <nav class="settings-nav">
        <div v-for="group in NAV" :key="group.heading" class="settings-nav-group">
          <p class="settings-nav-heading">{{ group.heading }}</p>
          <button
            v-for="item in group.items"
            :key="item.key"
            type="button"
            class="settings-nav-item"
            :class="{ active: section === item.key }"
            @click="section = item.key"
          >{{ item.label }}</button>
        </div>
      </nav>

      <div class="settings-content pane-body">
        <!-- 关闭行为 -->
        <section v-if="section === 'close'" class="set-section">
          <h3 class="set-title">关闭行为</h3>
          <p class="set-desc">点窗口右上角的 × 时，墨渠怎么处理。</p>
          <div class="set-card">
            <div class="set-row">
              <span class="set-label">点 × 时</span>
              <n-radio-group v-model:value="draft.closeAction" size="small">
                <n-radio-button value="quit">退出软件</n-radio-button>
                <n-radio-button value="tray">最小化到托盘</n-radio-button>
              </n-radio-group>
            </div>
            <p class="set-hint">{{ draft.closeAction === 'tray' ? '只把窗口收起来；在托盘图标右键「退出」才真正结束。' : '直接退出墨渠（含托盘图标）。' }}</p>
          </div>
        </section>

        <!-- 外观 -->
        <section v-else-if="section === 'appearance'" class="set-section">
          <h3 class="set-title">外观</h3>
          <p class="set-desc">界面配色。跟随系统时会随 Windows 的深浅色自动切换，窗口标题栏同步。</p>
          <div class="set-card">
            <div class="set-row">
              <span class="set-label">主题</span>
              <n-radio-group :value="themeChoice" size="small" @update:value="(value: 'system' | 'light' | 'dark') => setThemeChoice(value)">
                <n-radio-button value="system">跟随系统</n-radio-button>
                <n-radio-button value="light">浅色</n-radio-button>
                <n-radio-button value="dark">深色</n-radio-button>
              </n-radio-group>
            </div>
            <p class="set-hint">主题立即生效，不用保存（顶栏也能切）。</p>
          </div>
        </section>

        <!-- 产物出口 -->
        <section v-else-if="section === 'outbox'" class="set-section">
          <h3 class="set-title">产物出口</h3>
          <p class="set-desc">每次处理生成的 Markdown / HTML / 引用边落在哪里。有用知识进 out/（墨库扫描源），消遣内容进 archive/（只留档、不进墨库）。</p>
          <div class="set-card">
            <div class="set-row set-row-top">
              <span class="set-label">出口目录</span>
              <div class="set-value">
                <p class="set-path">{{ draft.outboxDir || `默认：数据目录下的 out / archive` }}</p>
                <div class="set-acts">
                  <n-button size="small" secondary @click="pickOutbox">{{ draft.outboxDir ? '更改目录…' : '指定目录…' }}</n-button>
                  <n-button v-if="draft.outboxDir" size="small" quaternary @click="resetOutbox">恢复默认</n-button>
                </div>
              </div>
            </div>
            <div class="set-row">
              <span class="set-label">墨库接入</span>
              <span class="set-value set-inline">
                <span class="mo-dot" :class="mokbRegistered === true ? 'ok' : mokbRegistered === false ? 'idle' : 'off'" />
                {{ mokbStatusMessage }}
              </span>
            </div>
            <p class="set-hint">墨库扫描源自动跟随这个目录；改了出口并保存后，墨渠会按新目录重新登记。</p>
          </div>
        </section>

        <!-- 墨坊对接 -->
        <section v-else-if="section === 'mofang'" class="set-section">
          <h3 class="set-title">墨坊对接</h3>
          <p class="set-desc">墨渠把甄别、联网验证、知识点梳理交给墨坊，用哪个模型由墨坊决定。不用填地址——墨渠通过家族登记表自动找到墨坊。</p>
          <div class="set-card">
            <div class="set-row">
              <span class="set-label">连接状态</span>
              <span class="set-value set-inline">
                <span class="mo-dot" :class="connection?.online ? 'ok' : 'off'" />
                {{ connectionText }}
              </span>
              <n-button size="tiny" secondary :loading="testing" @click="testConnection">测试连接</n-button>
            </div>
            <p v-if="connection && !connection.online && !testing" class="set-hint">墨渠只对接 agent，不直接对接墨桥（墨桥是给 agent 用的模型通路）。甄别要继续，请先把墨坊启动起来。</p>
            <div class="set-row set-row-top">
              <span class="set-label">工作目录</span>
              <div class="set-value">
                <p class="set-path">{{ workdir }}</p>
                <p class="set-hint">{{ draft.mofangWorkdir ? '已指定。' : '这是默认位置。' }}{{ statsText }}</p>
                <div class="set-acts">
                  <n-button size="small" secondary @click="pickWorkdir">{{ draft.mofangWorkdir ? '更改目录…' : '指定目录…' }}</n-button>
                  <n-button v-if="draft.mofangWorkdir" size="small" quaternary @click="resetWorkdir">恢复默认</n-button>
                </div>
              </div>
            </div>
            <p class="set-hint">接入本地文件时会归档到这里（一个数据源一个子目录）；墨坊会话也按数据源绑定——同一个数据源多次分析，在同一个会话里接着聊。</p>
            <div class="set-row">
              <span class="set-label">模型</span>
              <span class="set-value set-inline">
                由墨坊当前启用的模型决定<template v-if="modelSnapshot">　·　上次任务用的是 {{ modelSnapshot.model }}（{{ fmtShort(modelSnapshot.capturedAt) }}）</template><template v-else>　·　还没有跑过任务</template>
              </span>
            </div>
          </div>

          <h4 class="set-subtitle">会话绑定</h4>
          <div class="set-card">
            <p v-if="rebinding" class="set-rebind">
              <span class="set-inline">把「{{ rebinding.title }}」换到：</span>
              <n-select
                :value="rebinding.pick"
                :options="rebinding.options"
                :loading="rebinding.busy"
                size="small"
                placeholder="选一个已有会话"
                class="set-rebind-select"
                @update:value="(value: string) => rebinding && (rebinding.pick = value)"
              />
              <n-button size="tiny" type="primary" :disabled="!rebinding.pick || !!busyBinding" @click="confirmRebind">确定</n-button>
              <n-button size="tiny" quaternary @click="rebinding = null">取消</n-button>
            </p>
            <p v-if="rebinding && !rebinding.busy && rebinding.error" class="set-hint">{{ rebinding.error }}</p>
            <template v-if="bindings === null">
              <p class="set-hint">会话绑定暂时读不到（数据还没准备好）。</p>
            </template>
            <template v-else-if="!bindings?.length">
              <p class="set-hint">还没有会话绑定。采纳第一份产物时，墨渠会自动为那个数据源建一个会话并绑上。</p>
            </template>
            <template v-else>
              <div v-for="item in bindings" :key="item.source" class="set-binding">
                <div class="set-binding-main">
                  <b class="set-binding-source" :title="item.source">{{ item.title }}</b>
                  <span class="dim">→</span>
                  <span class="set-binding-session" :title="item.sessionId">{{ item.sessionTitle }}</span>
                  <span class="mono dim set-binding-time">{{ fmtShort(item.updatedAt) }}</span>
                </div>
                <div class="set-binding-acts">
                  <n-button size="tiny" quaternary :disabled="!!busyBinding || !!rebinding" @click="startRebind(item)">换绑</n-button>
                  <n-button size="tiny" quaternary :disabled="!!busyBinding || !!rebinding" @click="newSession(item)">新建会话</n-button>
                  <n-button size="tiny" quaternary type="error" :loading="busyBinding === item.source" :disabled="!!rebinding" @click="unbind(item)">解除</n-button>
                </div>
              </div>
            </template>
          </div>

          <h4 class="set-subtitle">最近任务</h4>
          <div class="set-card">
            <p v-if="!recentTasks.length" class="set-hint">还没有任务。</p>
            <div v-for="task in recentTasks" :key="task.id" class="set-task">
              <span class="set-task-dot" :class="task.status">{{ STATUS_LABEL[task.status] ?? task.status }}</span>
              <span class="set-task-title" :title="task.source_url ?? ''">{{ task.title || task.source_url || task.id }}</span>
              <span class="mono dim set-task-time">{{ fmtShort(task.created_at) }}</span>
              <n-button size="tiny" quaternary @click="emit('view-task', task.id)">查看</n-button>
              <n-button v-if="canReanalyze(task)" size="tiny" quaternary type="primary" @click="emit('reanalyze', task.id)">重新甄别</n-button>
            </div>
            <p class="set-hint">甄别失败（比如当时墨坊没运行）或对判定不满意，可以直接重新甄别——用已经取到的正文再判一次，不用重新接入。</p>
          </div>

          <n-collapse v-if="configChanges.length" class="set-changes">
            <n-collapse-item :title="`配置变更记录（${configChanges.length} 条）`" name="changes">
              <div v-for="(change, index) in configChanges" :key="index" class="set-change-row">
                <span class="mono dim">{{ fmtShort(change.time) }}</span>
                <span>{{ CONFIG_FIELD_LABEL[change.field] ?? change.field }}</span>
                <span class="set-change-values" :title="`${change.old_value ?? ''} → ${change.new_value ?? ''}`">{{ change.old_value ?? '（空）' }} → {{ change.new_value ?? '（空）' }}</span>
                <span class="dim">（{{ change.origin }}）</span>
              </div>
            </n-collapse-item>
          </n-collapse>
        </section>

        <!-- 外部 Agent（《外部Agent接入方案》一期）：墨坊是内置默认；外部 agent 可选，能安排给三步中的任意几步 -->
        <section v-else-if="section === 'agents'" class="set-section">
          <h3 class="set-title">外部 Agent</h3>
          <p class="set-desc">墨坊是内置默认，不用配置就能用。这里添加的外部 agent（Qoder、DSH 这类）是<b>可选</b>的：加上后可以在下面安排它做甄别、联网验证、取正文中的某几步，也可以在任务的失败卡或决策门上临时点名。外部 agent 出错时任务会如实停下，由你决定重新调用它还是换一个——墨渠不会自动重试，也不会自动换人。</p>

          <div class="set-card">
            <p class="set-subtitle">谁来做什么</p>
            <div v-for="step in STEP_KEYS" :key="step.key" class="set-row route-row">
              <span class="route-label">{{ step.label }}</span>
              <n-select :value="routes[step.key]" :options="routeOptions(step.key)" size="small" style="width: 260px" @update:value="(id: string) => setRoute(step.key, id)" />
              <span class="dim route-desc">{{ step.key === 'analyze' ? '判断内容有用还是消遣、列出知识点' : step.key === 'verify' ? '逐条联网核对知识点' : '从来源地址取回正文' }}</span>
            </div>
            <p class="set-hint">只影响之后新接入的内容，已排队的任务按原来的安排。停用或删除某个 agent 时，它承担的步骤自动退回墨坊。</p>
          </div>

          <div class="set-card">
            <p class="set-subtitle">外部 agent 清单</p>
            <div v-for="agent in agentList" :key="agent.id" class="agent-row">
              <n-checkbox :checked="agent.enabled" @update:checked="setAgentEnabled(agent, $event)" />
              <b>{{ agent.name }}</b>
              <n-tag size="tiny" :bordered="false">{{ AGENT_METHOD_LABEL[agent.method] ?? agent.method }}</n-tag>
              <span class="dim">能做：{{ agentStepText(agent) }}</span>
              <span v-if="agent.lastTest" class="agent-test" :class="agent.lastTest.ok ? 'ok' : 'bad'" :title="agent.lastTest.message">{{ agent.lastTest.ok ? '测试通过' : '测试没通过' }} · {{ agentTestTime(agent.lastTest.at) }}</span>
              <span v-else class="dim">还没测试</span>
              <n-button size="tiny" quaternary :loading="testingId === agent.id" @click="testSaved(agent)">测试</n-button>
              <n-button size="tiny" quaternary @click="editAgent(agent)">编辑</n-button>
              <n-button v-if="confirmDeleteId === agent.id" size="tiny" quaternary type="error" @click="removeAgent(agent)">再点一次确认删除</n-button>
              <n-button v-else size="tiny" quaternary @click="removeAgent(agent)">删除</n-button>
            </div>
            <p v-if="!agentList.length && !form" class="set-hint">还没有添加过外部 agent。不添加也能正常使用：三步都由墨坊来做。</p>
          </div>

          <div v-if="!form" class="set-card">
            <p class="set-subtitle">添加一个外部 agent</p>
            <div class="agent-new">
              <n-button size="small" @click="startNew">手动填写</n-button>
              <span class="dim">或从预设添加：</span>
              <n-button v-for="preset in presets" :key="preset.id" size="small" :disabled="!!preset.unavailable" :title="preset.unavailable || preset.note" @click="startPreset(preset)">{{ preset.name }}</n-button>
              <span v-if="!presets.length" class="dim">这台机器上没有可用的预设</span>
            </div>
            <p class="set-hint">方式① 要求对方按《墨家族MCP接入规范》提供 MCP 服务（带 <code>mofamily_agent_info</code> 和 <code>mofamily_agent_run</code> 两个工具）；方式② 要求对方有一条能一次性回答问题的命令行。</p>
          </div>

          <div v-else class="set-card agent-edit">
            <p class="set-subtitle">{{ formTitle }}</p>
            <div class="form-grid">
              <label class="form-label">名称</label><n-input v-model:value="form.name" placeholder="界面上显示的名字，如 Qoder 命令行" size="small" />
              <label class="form-label">标识</label><n-input v-model:value="form.id" :disabled="!form.isNew" placeholder="英文、数字、短横线，保存后不能改" size="small" />
              <label class="form-label">接入方式</label>
              <n-radio-group v-model:value="form.method" size="small">
                <n-radio-button value="mcp">① MCP 服务</n-radio-button>
                <n-radio-button value="command">② 一次性问答命令行</n-radio-button>
              </n-radio-group>
              <label class="form-label">能做哪几步</label>
              <div class="form-steps">
                <n-checkbox v-for="step in STEP_KEYS" :key="step.key" :checked="form.steps.includes(step.key)" @update:checked="(on: boolean) => toggleStep(step.key, on)">{{ step.label }}</n-checkbox>
              </div>
              <label class="form-label">启动命令</label><n-input v-model:value="form.command" placeholder="能直接启动的程序，如 node 或 .exe 的完整路径" size="small" />
              <label class="form-label">参数</label><n-input v-model:value="form.args" type="textarea" :autosize="{ minRows: 1, maxRows: 5 }" :placeholder="form.method === 'mcp' ? '每行一个参数' : '每行一个参数；问题填在哪用 {prompt} 表示，不写则把问题追加为最后一个参数'" size="small" />
              <template v-if="form.method === 'command'">
                <label class="form-label">问题怎么送进去</label>
                <n-radio-group v-model:value="form.promptVia" size="small">
                  <n-radio-button value="stdin">写进标准输入</n-radio-button>
                  <n-radio-button value="arg">填进参数</n-radio-button>
                </n-radio-group>
                <label class="form-label">答案怎么读</label>
                <n-radio-group v-model:value="form.output" size="small">
                  <n-radio-button value="text">整段输出就是答案</n-radio-button>
                  <n-radio-button value="json">输出是 JSON，取其中一项</n-radio-button>
                </n-radio-group>
                <template v-if="form.output === 'json'">
                  <label class="form-label">答案所在字段</label><n-input v-model:value="form.outputField" placeholder="如 result.text（多级用点号）" size="small" />
                </template>
                <label class="form-label">最长等待</label><n-input v-model:value="form.timeoutSec" placeholder="秒；留空用统一时限" size="small" />
              </template>
            </div>
            <p v-if="form.method === 'mcp'" class="set-hint">对方启动后要能在标准输入输出上完成 MCP 握手，并提供 <code>mofamily_agent_info</code>、<code>mofamily_agent_run</code> 两个工具。</p>
            <p v-if="form.method === 'command'" class="set-hint">每次调用都在一个空的临时目录里启动它，不走 shell。命令行里不能带 <code>|</code>、<code>&amp;&amp;</code>、<code>&gt;</code> 这类符号。</p>
            <p v-if="presetNote" class="set-hint">接入前要知道：{{ presetNote }}</p>
            <div class="acts">
              <n-button size="small" :loading="agentBusy" @click="testForm">测试</n-button>
              <n-button size="small" type="primary" :loading="agentBusy" @click="saveForm">保存</n-button>
              <n-button size="small" quaternary @click="form = null; presetNote = ''">取消</n-button>
            </div>
          </div>
        </section>

        <!-- 技能与提示词 -->
        <section v-else-if="section === 'skills'" class="set-section">
          <h3 class="set-title">技能与提示词</h3>
          <p class="set-desc">墨渠里每个要交给 agent 的步骤，都是一份带版本号的技能：用哪段提示词、输出什么格式。全部内置、随版本升级（改提示词必须升版本，保证与调用记录对得上）；这里只读。</p>
          <div class="set-card">
            <n-collapse v-if="skillPromptList.length" display-directive="show">
              <n-collapse-item v-for="skill in skillPromptList" :key="skill.id" :name="skill.id">
                <template #header>
                  <b>{{ SKILL_LABELS[skill.id] ?? skill.id }}</b>
                  <span class="mono dim">　{{ skill.id }} @{{ skill.version }} · 输出 {{ skill.output }} · {{ skill.tools.join(' / ') }}</span>
                </template>
                <p class="set-hint">{{ skill.purpose }}</p>
                <pre class="set-prompt">{{ skill.systemPrompt }}</pre>
              </n-collapse-item>
            </n-collapse>
            <p v-else class="set-hint">技能清单暂时读不到。</p>
          </div>
        </section>

        <!-- 家族状态 -->
        <section v-else class="set-section">
          <h3 class="set-title">家族状态</h3>
          <p class="set-desc">墨家族里和墨渠有往来的成员现在是否在线。在线状态是实际探测的结果，不是缓存。</p>
          <div class="set-card">
            <div v-for="peer in familyPeers" :key="peer.name" class="set-row">
              <span class="mo-dot" :class="peer.online ? 'ok' : 'off'" />
              <b class="set-peer-name">{{ peer.name }}</b>
              <span class="set-value set-inline">{{ peer.online ? (peer.version ? `在线 · ${peer.version}` : '在线') : (peer.detail || '未运行') }}</span>
            </div>
            <p v-if="!familyPeers.length" class="set-hint">正在探测家族成员…</p>
            <p class="set-hint">已对接：墨坊（甄别 / 联网验证 / 知识点梳理）· 墨库（产物入库）。墨渠不直接对接墨桥——它是给 agent 用的模型通路。</p>
          </div>
        </section>
      </div>
    </div>

    <template #footer>
      <div class="settings-footer">
        <span class="settings-footer-note" :class="{ 'is-note': !!note || dirty }">{{ footerNote }}</span>
        <div class="settings-footer-acts">
          <n-button size="small" @click="emit('update:show', false)">{{ dirty ? '放弃改动' : '关闭' }}</n-button>
          <n-button size="small" type="primary" :disabled="!dirty" :loading="saving" @click="save">保存设置</n-button>
        </div>
      </div>
    </template>
  </n-modal>
</template>

<style>
/* 变量挂 :root（family-theme.css），弹窗 teleport 到 body 也能拿到 */
.settings-modal .n-card__content { min-height: 0; }
.settings-layout {
  display: grid; grid-template-columns: 168px minmax(0, 1fr);
  height: min(60vh, 560px); min-height: 360px;
  border-top: 1px solid var(--line);
}
.settings-nav {
  min-height: 0; overflow-y: auto; padding: 12px 10px;
  border-right: 1px solid var(--line); background: var(--panel2);
  scrollbar-width: thin;
}
.settings-nav-group + .settings-nav-group { margin-top: 14px; }
.settings-nav-heading {
  margin: 0 0 4px; padding: 0 10px; font-size: 11px; font-weight: 650; letter-spacing: .08em;
  color: var(--muted); text-transform: uppercase;
}
.settings-nav-item {
  display: block; width: 100%; padding: 7px 10px; border: 0; border-radius: 8px;
  background: transparent; color: var(--ink2); font-size: 13px; text-align: left; cursor: pointer;
  transition: background .15s ease, color .15s ease;
}
.settings-nav-item:hover { background: var(--surface-hover); color: var(--ink); }
.settings-nav-item.active { background: var(--primary-weak); color: var(--accent-text); font-weight: 650; }
.settings-content { padding: 16px 20px; gap: 0; }

.set-section { display: flex; flex-direction: column; gap: 10px; }
.set-title { margin: 0; font-size: 16px; font-weight: 700; color: var(--ink); }
.set-title .n-tag { margin-left: 8px; vertical-align: 2px; font-weight: 500; }
.agent-edit .acts { display: flex; gap: 8px; }
.route-row { gap: 10px; }
.route-label { width: 64px; flex: none; font-size: 13px; color: var(--ink); }
.route-desc { font-size: 12px; }
.agent-test.ok { font-size: 12px; color: var(--ok, #18a058); }
.agent-test.bad { font-size: 12px; color: var(--error, #d03050); }
.form-grid { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; gap: 8px 12px; }
.form-label { font-size: 12px; color: var(--muted); }
.form-steps { display: flex; gap: 16px; }
.set-subtitle { margin: 6px 0 0; font-size: 13px; font-weight: 650; color: var(--ink); }
.set-desc { margin: 0; font-size: 12px; line-height: 1.7; color: var(--muted); }
.set-card {
  display: flex; flex-direction: column; gap: 10px; padding: 12px 16px;
  border: 1px solid var(--line); border-radius: 12px; background: var(--panel);
}
.agent-row { display: flex; align-items: center; gap: 8px; }
.agent-edit { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; border-top: 1px dashed var(--line); }
.agent-new { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.set-row { display: flex; align-items: center; gap: 12px; min-width: 0; }
.set-row-top { align-items: flex-start; }
.set-row-top > .set-label { margin-top: 5px; }
.set-label { flex: 0 0 72px; font-size: 12px; font-weight: 650; color: var(--ink); }
.set-value { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.set-inline { flex-direction: row; align-items: center; gap: 8px; font-size: 12px; color: var(--ink2); line-height: 1.6; overflow-wrap: anywhere; }
.set-path {
  margin: 0; padding: 6px 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel2);
  font-family: Consolas, 'Cascadia Mono', monospace; font-size: 11px; color: var(--ink2); overflow-wrap: anywhere;
}
.set-acts { display: flex; gap: 8px; flex-wrap: wrap; }
.set-hint { margin: 0; font-size: 12px; line-height: 1.65; color: var(--muted); }
.set-rebind { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0; font-size: 12px; }
.set-rebind-select { width: 260px; max-width: 100%; }
.set-binding, .set-task { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 12px; padding: 4px 0; }
.set-binding + .set-binding, .set-task + .set-task { border-top: 1px dashed var(--line); }
.set-binding-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; }
.set-binding-source { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink); }
.set-binding-session { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink2); }
.set-binding-time, .set-task-time { flex-shrink: 0; font-size: 10.5px; }
.set-binding-acts { flex-shrink: 0; display: flex; gap: 2px; }
.set-task-dot { flex-shrink: 0; padding: 1px 8px; border-radius: 999px; font-size: 11px; background: var(--panel2); color: var(--muted); border: 1px solid var(--line); }
.set-task-dot.gating { color: var(--warning); border-color: color-mix(in srgb, var(--warning) 40%, transparent); }
.set-task-dot.failed { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 35%, transparent); }
.set-task-dot.done { color: var(--success); border-color: color-mix(in srgb, var(--success) 35%, transparent); }
.set-task-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink2); }
.set-changes { margin-top: 4px; }
.set-changes .n-collapse-item__content-inner { padding-top: 4px; }
.set-change-row { display: flex; align-items: baseline; gap: 8px; font-size: 11px; line-height: 1.9; min-width: 0; }
.set-change-values { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: Consolas, monospace; color: var(--ink2); }
.set-peer-name { flex: 0 0 48px; font-size: 12px; }
.set-prompt {
  margin: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel2);
  font-family: Consolas, 'Cascadia Mono', monospace; font-size: 11px; line-height: 1.7;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.settings-footer { display: flex; align-items: center; gap: 12px; }
.settings-footer-note { flex: 1; min-width: 0; font-size: 12px; line-height: 1.5; color: var(--muted); }
.settings-footer-note.is-note { color: var(--ink2); }
.settings-footer-acts { flex-shrink: 0; display: flex; gap: 8px; }
@media (max-width: 1180px) {
  .settings-layout { grid-template-columns: 148px minmax(0, 1fr); height: min(62vh, 540px); }
}
</style>
