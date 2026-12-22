'use strict';
// 墨渠 UI 自检用的桩桥：暴露给页面的 window.mochannel 与 src/preload/api.ts 的动作集同形，
// 数据全部来自夹具（scripts/ui-harness/fixture.cjs）。不连主进程真实管线、数据库与注册表。
const { contextBridge } = require('electron');
const { SCENARIOS } = require('./fixture.cjs');

// 主进程的两种快照：完整快照（mochannel:snapshot）带出口路径、墨库状态、家族状态；
// 状态推送（mochannel:state）只带任务数据。这里用同一份夹具模拟两者。
// 技能清单和工具就绪清单同理（只随完整快照给出）；工具准备进度和失败原因每次推送都带。
const SLOW_FIELDS = ['family', 'outbox', 'mokbRegistered', 'mokbStatusMessage', 'skills', 'tools', 'agents', 'agentRoutes'];
function taskOnly(snapshot) {
  const copy = { ...snapshot };
  for (const key of SLOW_FIELDS) delete copy[key];
  return copy;
}

const state = { current: SCENARIOS.gating(), listeners: new Set(), statusListeners: new Set(), logListeners: new Set() };
// #bare：模拟刚启动、完整快照还没回来的那一刻（此时只有状态推送到达）。
const bare = location.hash === '#bare';

function emit(snapshot) {
  // 与主进程 mochannel:state 推送同一条路径：渲染层应通过 onState 收到并合并快照。
  for (const listener of state.listeners) {
    try { listener(structuredClone(snapshot)); } catch (error) { console.error('[harness] onState 监听器抛错', error); }
  }
}

function useScenario(name) {
  if (!SCENARIOS[name]) throw new Error(`未知场景：${name}`);
  state.current = SCENARIOS[name]();
  emit(state.current);
}

// decide 的模拟方式：normal 立即成功；slow 延迟 400ms 成功（用来检查连点保护）；fail 返回失败。
const decideMode = { value: 'normal', calls: 0 };
const decidePayloads = [];
async function stubDecide(payload) {
  decideMode.calls += 1;
  decidePayloads.push(structuredClone(payload));
  if (decideMode.value === 'fail') return { ok: false, error: '模拟：墨库没有确认扫描源已保存，请检查墨库数据源配置' };
  if (decideMode.value === 'slow') await new Promise(resolve => setTimeout(resolve, 400));
  return { ok: true };
}

// 设置弹窗与「重新甄别」的桩：记下渲染层发来的参数，供自检脚本核对。
const harnessState = { settings: { closeAction: 'quit', outboxDir: null, mofangWorkdir: null }, pickDir: null, settingPatches: [], reanalyzeIds: [], reanalyzeCalls: [], agentPatches: [], bindings: [
  { source: 'https://mp.weixin.qq.com/s/dx14hbtvvpvxvgdqoc_jg', title: 'mp.weixin.qq.com-s-dX14HbTvVpvxvgdqoC_Jg', sessionId: 's-1', sessionTitle: 'mp.weixin.qq.com-s-dX14…', workdir: 'C:\\墨渠工作目录\\mp.weixin.qq.com-s-dX14…', updatedAt: new Date(Date.now() - 12 * 60_000).toISOString() },
] };
const clone = value => structuredClone(value);
const agentPayload = () => ({ agents: clone(harnessState.agents ?? []), routes: clone(harnessState.routes ?? { analyze: 'mofang', verify: 'mofang', source: 'mofang' }) });

const api = {
  detect: async () => null,
  run: async () => ({ taskId: 't-1' }),
  runBatch: async () => ({ taskIds: ['t-1'] }),
  stop: async () => ({ ok: true }),
  decide: stubDecide,
  reanalyze: async (taskId, agentId) => {
    harnessState.reanalyzeIds.push(taskId);
    harnessState.reanalyzeCalls.push({ taskId, agentId: agentId ?? null });
    if (harnessState.reanalyzeMode === 'fail') return { ok: false, taskId, queued: false, error: '模拟：这个任务已经决策过，不能重新甄别——请重新接入来源' };
    return { ok: true, taskId, queued: true };
  },
  taskDetail: async taskId => {
    const task = state.current.tasks.find(item => item.id === taskId);
    if (!task) return null;
    return clone({ task, points: state.current.points.filter(point => point.task_id === taskId), references: [], deliverables: [] });
  },
  snapshot: async () => clone(bare ? taskOnly(state.current) : state.current),
  onState: listener => { state.listeners.add(listener); },
  onStatus: listener => { state.statusListeners.add(listener); },
  onTaskLog: listener => { state.logListeners.add(listener); },
  setTheme: async () => ({ ok: true }),
  openExternal: async () => ({ ok: true }),
  pickFile: async () => [],
  appSettingsGet: async () => clone(harnessState.settings),
  appSettingsSet: async patch => {
    harnessState.settingPatches.push(clone(patch));
    harnessState.settings = { ...harnessState.settings, ...clone(patch) };
    return clone(harnessState.settings);
  },
  // 外部 agent（设置页「外部 Agent」一节）：动作集与真实 preload 一致，数据只存在夹具内存里。
  // 返回形状与主进程一致：{ agents, routes }（agentList 另带 presets；agentTest 另带 result）。
  agentList: async () => ({ ...agentPayload(), presets: clone(harnessState.presets ?? [
    { id: 'qodercli', name: 'Qoder 命令行', unavailable: '', note: '需要先在本机登录（运行 qodercli login）。', config: { command: 'qodercli.exe', args: ['-p'], promptVia: 'stdin', output: 'text' } },
    { id: 'dsh', name: 'DSH', unavailable: '没有在 PATH 里找到 DSH 的启动脚本（dsh）', note: '一次性问答模式读不到网页模式里配置的模型账号。', config: { command: 'node', args: ['headless', '-'], promptVia: 'stdin', output: 'text' } },
  ]) }),
  agentSave: async profile => {
    harnessState.agents = [...(harnessState.agents ?? []).filter(item => item.id !== profile.id), clone(profile)];
    return agentPayload();
  },
  agentDelete: async id => {
    harnessState.agents = (harnessState.agents ?? []).filter(item => item.id !== id);
    const routes = harnessState.routes ?? {};
    harnessState.routes = { analyze: 'mofang', verify: 'mofang', source: 'mofang', ...Object.fromEntries(Object.entries(routes).map(([step, who]) => [step, who === id ? 'mofang' : who])) };
    return agentPayload();
  },
  agentTest: async profile => {
    // 与主进程一致：已经保存过的 agent，测试结果记在它的档案上
    const result = clone(harnessState.agentTest ?? { at: new Date().toISOString(), ok: true, message: '回答：你好', elapsedMs: 1830 });
    harnessState.agents = (harnessState.agents ?? []).map(item => (item.id === profile.id ? { ...item, lastTest: result } : item));
    return { result, ...agentPayload() };
  },
  agentRoutes: async patch => {
    harnessState.agentPatches.push(clone(patch));
    harnessState.routes = { ...(harnessState.routes ?? {}), ...clone(patch) };
    return agentPayload();
  },
  pickDir: async () => harnessState.pickDir,
  skillPrompts: async () => clone([
    { id: 'mochannel.screen', version: '1.0.0', purpose: '判断一段内容是有用知识还是消遣内容，并提取带锚点的知识点', tools: ['mofang.chat'], output: 'json', systemPrompt: '你是墨家族的内容甄别助手。只输出一个 JSON 对象……' },
    { id: 'mochannel.verify', version: '1.0.0', purpose: '依据检索到的证据判断知识点是否成立', tools: ['mofang.chat'], output: 'json', systemPrompt: '你是严格的事实核验员。只依据给定证据判断知识点……' },
    { id: 'mochannel.source-agent', version: '1.1.0', purpose: '常规提取失败后，判断网页正文在页面摘要的哪一部分', tools: ['mofang.chat', 'inspect_page', 'finish', 'give_up'], output: 'json', systemPrompt: '你是墨渠的「来源获取」助手……' },
  ]),
  mofangTest: async () => clone(harnessState.mofangTest ?? { id: 'mofang', name: '墨坊', online: true, version: '0.1.0', detail: '墨坊在线' }),
  mofangBindings: async () => clone(harnessState.bindings),
  mofangUnbind: async source => {
    const before = harnessState.bindings.length;
    harnessState.bindings = harnessState.bindings.filter(item => item.source !== source);
    return before === harnessState.bindings.length ? { ok: false, error: '这条绑定已经不存在了' } : { ok: true };
  },
  mofangSessions: async workdir => ({ ok: true, sessions: [{ id: 's-1', title: '第一次分析的会话', message_count: 4, workdir }, { id: 's-2', title: '另开的一个会话', message_count: 1, workdir }] }),
  mofangRebind: async payload => {
    harnessState.rebinds = [...(harnessState.rebinds ?? []), clone(payload)];
    if (payload.sessionId) harnessState.bindings = harnessState.bindings.map(item => (item.source === payload.source ? { ...item, sessionId: payload.sessionId, sessionTitle: '另开的一个会话' } : item));
    return { ok: true, binding: { id: payload.sessionId ?? 's-new', title: 'x', workdir: 'C:\\墨渠工作目录' } };
  },
  workspaceStats: async () => clone(harnessState.stats ?? { sources: 3, files: 7, bytes: 52_428_800 }),
};

contextBridge.exposeInMainWorld('mochannel', api);
// 仅自检脚本使用：切换场景 / 模拟一次只带任务数据的状态推送。
contextBridge.exposeInMainWorld('__mochannelHarness', {
  useScenario,
  pushPartial(name) {
    if (!SCENARIOS[name]) throw new Error(`未知场景：${name}`);
    state.current = SCENARIOS[name]();
    emit(taskOnly(state.current));
  },
  setDecideMode(mode) {
    if (!['normal', 'slow', 'fail'].includes(mode)) throw new Error(`未知的 decide 模式：${mode}`);
    decideMode.value = mode;
    decideMode.calls = 0;
  },
  decideCalls: () => decideMode.calls,
  decidePayloads: () => clone(decidePayloads),
  // 模拟主进程推来一条步骤日志（mochannel:tasklog），走渲染层 onTaskLog 的同一条路径。
  pushLog(taskId, entry) {
    for (const listener of state.logListeners) listener({ taskId, entry: structuredClone(entry) });
  },
  // 设置弹窗 / 重新甄别相关的桩控制
  setPickDir(dir) { harnessState.pickDir = dir; },
  settingPatches: () => clone(harnessState.settingPatches),
  reanalyzeIds: () => clone(harnessState.reanalyzeIds),
  reanalyzeCalls: () => clone(harnessState.reanalyzeCalls),
  setReanalyzeMode(mode) { harnessState.reanalyzeMode = mode; },
  rebinds: () => clone(harnessState.rebinds ?? []),
  bindings: () => clone(harnessState.bindings),
  // 外部 agent：直接改写「数据库里」的清单与默认安排（模拟重启后库里已有配置，打开设置时要能读出来）
  setAgents(list, routes) { harnessState.agents = clone(list); if (routes) harnessState.routes = clone(routes); },
  setAgentTestResult(result) { harnessState.agentTest = clone(result); },
  agentPatches: () => clone(harnessState.agentPatches),
  agentState: () => agentPayload(),
});
