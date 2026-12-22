// 墨渠 MoChannel Electron 主进程：窗口 + IPC 白名单 + M1–M4 任务管线 + HTTP 端点 + 硬中断。
// 家族铁律落地：双通道（onState 推送 + 白名单动作）、WCO 主题同步（T-04）、单实例锁、
// 决策门前零副作用（R3a）、每任务 AbortController 硬中断（S-20）。

import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { defineCapability, familyApi, register, heartbeat, unregister, productDir, familyStatus, atomicWrite, type FamilyMemberStatus } from '@mofamily/kernel';
import { detectSource, LOCAL_FILE_EXTENSIONS } from '../core/detect.ts';
import { ChannelStore } from '../core/store.ts';
import { createPipeline, resolveDocPath } from '../core/pipeline.ts';
import { closeAgentConnection, closeAllAgentConnections } from '../core/agents/mcp.ts';
import { normalizeRoutes, testAgent, validateAgentProfile, type AgentCatalog } from '../core/agents/router.ts';
import { commandPresets } from '../core/agents/command.ts';
import { AGENT_STEP_LABEL, DEFAULT_AGENT_ROUTES, MOFANG_ID, type AgentProfile, type AgentRoutes, type AgentStep } from '../core/agents/types.ts';
import { outboxDirs, setOutboxRootOverride } from '../core/outbox.ts';
import { mokbSourceStatus, syncMokbSource } from '../core/mokb-sync.ts';
import { startChannelEndpoints, type EndpointHandle } from '../core/http-api.ts';
import { externalHostAllowed, publicHttpUrl } from '../core/url-policy.ts';
import { listSkills, listSkillPrompts } from '../core/skills/registry.ts';
import { missingToolHint, toolStatuses, type ToolStatus } from '../core/tools.ts';
import { archiveFileIntoWorkspace, dataSourceDirName, defaultWorkspaceDir, ensureDataSourceDir } from '../core/workspace.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;

// 单实例锁（家族同款）
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (window) {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
});

// ── WCO 标题栏主题（T-04：渲染层主导，启动广播一次 + 切换同步）──
const WCO_LIGHT = { color: '#FFFFFF', symbolColor: '#65716C', height: 52 };
const WCO_DARK = { color: '#1C211E', symbolColor: '#A7B0AA', height: 52 };
function applyWcoTheme(dark: boolean): void {
  try {
    window?.setTitleBarOverlay(dark ? WCO_DARK : WCO_LIGHT);
  } catch { /* 非 WCO 宿主静默 */ }
}

// ── 任务管线（channel.db 真源 + 决策门前零副作用）──
// 公网抓取使用固定 DNS 结果的安全请求，并读取系统 HTTP(S)_PROXY；本机墨桥/墨坊调用仍走 localhost。
let storeReady: ChannelStore | null = null;
let pipeline: ReturnType<typeof createPipeline> | null = null;
let mokbRegistered: boolean | null = null;
let mokbStatusMessage = '待检测';
let mokbStatusCheckedAt = 0;
// 家族成员在线状态：逐个探测兄弟产品的健康端点（registry 发现 + 真实请求），5s 内复用结果。
// 墨渠对接的是 agent（墨坊）与沉淀层（墨库），观测方是墨镜——墨桥只是给 agent 用的模型通路，不在墨渠的对接清单里。
const FAMILY_PEERS = ['mofang', 'mokb', 'molens'] as const;
let familyPeers: FamilyMemberStatus[] = [];
let familyCheckedAt = 0;
let familyChecking: Promise<void> | null = null;
let endpoint: EndpointHandle | null = null;
let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
// 托盘「退出」置 true 绕过 close-to-tray 拦截（closeAction='tray' 时点 × 只是隐藏窗口）
let forceQuit = false;
const pendingExternalHosts = new Set<string>(['bilibili.com', 'b23.tv', 'youtube.com', 'youtu.be', 'mp.weixin.qq.com', 'weixin.qq.com', 'channels.weixin.qq.com']);
const ACTIVE_STATUSES = ['extracting', 'analyzing', 'gating', 'verifying', 'refining', 'generating'];

// ── 工具状态（yt-dlp、ffmpeg、faster-whisper、PaddleOCR 随安装包一起提供，不联网安装）──
// tools：各工具是否就绪（每次快照时实际检查）；toolsNote：有工具没带上时给用户看的说明。
let toolList: ToolStatus[] = [];
let toolNote: string | null = null;

// ── 应用设置（2026-12-06/07）：关闭行为 / 产物出口目录，落 dataRoot\settings.json（atomicWrite）。
// 甄别通道不配置：墨渠对接的是 agent（墨坊），由墨坊决定用哪个模型——墨渠不直接对接墨桥（2026-12-12 架构纠偏）；
// 旧 settings.json 里遗留的 agentChannel 字段读取时直接忽略（假配置收口，诚实口径）。
interface AppSettings {
  closeAction: 'quit' | 'tray';
  outboxDir: string | null;
  /** 墨坊工作目录（2026-12-08 定案）：文件数据源归档 + 墨坊会话 workdir 根；null=未配置（懒配置，首次引导）。 */
  mofangWorkdir: string | null;
  /** 最近一次墨坊任务使用的模型快照（墨渠不配模型，但保存快照——墨坊侧变更后仍可查「上次用什么跑的」）。 */
  mofangModelSnapshot: { model: string; provider: string; capturedAt: string } | null;
  /** 三个可替换的步骤默认各由谁来做（《外部Agent接入方案》）：'mofang' 或外部 agent 的标识；缺省全为墨坊。 */
  agentRoutes: AgentRoutes;
}
const settingsFile = path.join(process.env.MOCHANNEL_DATA_DIR || productDir('mochannel'), 'settings.json');
let appSettings: AppSettings = { closeAction: 'quit', outboxDir: null, mofangWorkdir: null, mofangModelSnapshot: null, agentRoutes: { ...DEFAULT_AGENT_ROUTES } };
function normalizeOutboxDir(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\\/]+$/, '');
  return trimmed && path.isAbsolute(trimmed) ? trimmed : null;
}
/** 设置文件里的默认安排：每一项只要是文字就先照收；指向的 agent 还在不在，用的时候再核对（见 agentCatalog）。 */
function readRoutes(value: unknown): AgentRoutes {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const read = (step: AgentStep): string => typeof raw[step] === 'string' && raw[step] ? raw[step] : MOFANG_ID;
  return { analyze: read('analyze'), verify: read('verify'), source: read('source') };
}
/** 现在可用的外部 agent 与默认安排：安排指向的 agent 已删除、停用或做不了这一步时，那一项退回墨坊。 */
function agentCatalog(): AgentCatalog {
  const agents = storeReady?.agents() ?? [];
  return { agents, routes: normalizeRoutes(appSettings.agentRoutes, agents) };
}
function agentListPayload() {
  const catalog = agentCatalog();
  return { agents: catalog.agents, routes: catalog.routes };
}
/** 默认安排的某一格改成什么（配置变更记录用）。 */
function describeRoute(step: AgentStep, id: string, agents: AgentProfile[]): string {
  return `${AGENT_STEP_LABEL[step]} → ${id === MOFANG_ID ? '墨坊' : agents.find(agent => agent.id === id)?.name ?? id}`;
}
async function loadAppSettings(): Promise<void> {
  try {
    const raw = JSON.parse(await fs.readFile(settingsFile, 'utf8')) as Partial<AppSettings>;
    const snapshot = (raw.mofangModelSnapshot ?? null) as AppSettings['mofangModelSnapshot'];
    appSettings = {
      closeAction: raw.closeAction === 'tray' ? 'tray' : 'quit',
      outboxDir: normalizeOutboxDir(raw.outboxDir),
      mofangWorkdir: normalizeOutboxDir(raw.mofangWorkdir),
      mofangModelSnapshot: snapshot && typeof snapshot.model === 'string' && typeof snapshot.provider === 'string' ? snapshot : null,
      agentRoutes: readRoutes(raw.agentRoutes),
    };
  } catch { /* 文件不存在/坏数据回落默认 */ }
  setOutboxRootOverride(appSettings.outboxDir);
}
async function saveAppSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next: AppSettings = {
    closeAction: patch.closeAction === 'tray' ? 'tray' : patch.closeAction === 'quit' ? 'quit' : appSettings.closeAction,
    // outboxDir / mofangWorkdir：undefined=保持不变；null=恢复默认；字符串=合法绝对路径才收（防手滑写坏出口）
    outboxDir: patch.outboxDir === undefined ? appSettings.outboxDir : normalizeOutboxDir(patch.outboxDir),
    mofangWorkdir: patch.mofangWorkdir === undefined ? appSettings.mofangWorkdir : normalizeOutboxDir(patch.mofangWorkdir),
    mofangModelSnapshot: patch.mofangModelSnapshot === undefined ? appSettings.mofangModelSnapshot : patch.mofangModelSnapshot,
    agentRoutes: patch.agentRoutes === undefined ? appSettings.agentRoutes : readRoutes(patch.agentRoutes),
  };
  await atomicWrite(settingsFile, JSON.stringify(next, null, 2));
  appSettings = next;
  setOutboxRootOverride(appSettings.outboxDir);
  return appSettings;
}

/** 重新检查各工具是否就绪；有工具没带上时，记下给用户看的说明。 */
async function refreshToolList(): Promise<void> {
  toolList = await toolStatuses();
  toolNote = missingToolHint(toolList.filter(item => !item.path).map(item => item.id)) || null;
}

function snapshotData() {
  let tasks = storeReady?.recentTasks(20) ?? [];
  // 等在决策门的任务不能被后来接入的任务挤出「最近 20 条」：挤出去后界面上选不到它、决策门卡片消失，
  // 而队列要等它决策才往下走——后面的任务永远排不上。这里把它并回任务清单（它是最旧的，排在末尾）。
  for (const waiting of storeReady?.gatingTasks() ?? []) {
    if (!tasks.some(task => task.id === waiting.id)) tasks = [...tasks, waiting];
  }
  const active = tasks.find(t => ACTIVE_STATUSES.includes(t.status)) ?? tasks[0] ?? null;
  return {
    tasks,
    active,
    points: active && storeReady ? storeReady.pointsOf(active.id) : [],
    references: active && storeReady ? storeReady.referencesOf(active.id) : [],
    deliverables: active && storeReady ? storeReady.deliverablesOf(active.id) : [],
    calls: storeReady ? storeReady.listCalls(120) : [],
    // 技能清单（编号、版本、用途、可用工具）：让用户看得到每一步用的是哪个技能的哪个版本。
    skills: listSkills(),
    // 工具是否就绪（每次快照都实际检查），以及有工具没带上时的说明。
    tools: toolList.map(item => ({ id: item.id, name: item.name, ready: !!item.path, source: item.source })),
    toolsNote: toolNote,
    ops: storeReady?.listOps(40) ?? [],
    // 墨坊对接卡（2026-12-08 定案）：工作目录 + 模型快照 + 配置变更记录
    mofangDock: {
      workdir: appSettings.mofangWorkdir,
      defaultDir: defaultWorkspaceDir(),
      modelSnapshot: appSettings.mofangModelSnapshot,
      configChanges: storeReady?.listConfigChanges(30) ?? [],
    },
    // 外部 agent（《外部Agent接入方案》）：清单与默认安排——界面据此显示「这一步由谁来做」，失败卡据此给出重试的选择。
    agents: storeReady?.agents() ?? [],
    agentRoutes: agentCatalog().routes,
  };
}

function pushState(): void {
  if (!window || window.isDestroyed() || !storeReady) return;
  window.webContents.send('mochannel:state', snapshotData());
}

function pushStatus(taskId: string, status: string, detail?: string): void {
  if (!window || window.isDestroyed()) return;
  window.webContents.send('mochannel:status', { taskId, status, detail });
  pushState();
}

function showWindow(): void {
  if (!window) createWindow();
  else {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
}

function createWindow(): void {
  const icon = windowIconPath();
  const dark = nativeTheme.shouldUseDarkColors;
  window = new BrowserWindow({
    ...(icon ? { icon } : {}),
    width: 1440,
    height: 900,
    minWidth: 1160,
    minHeight: 720,
    title: '墨渠 MoChannel',
    backgroundColor: dark ? '#141816' : '#F3F5F2',
    titleBarStyle: 'hidden',
    titleBarOverlay: dark ? WCO_DARK : WCO_LIGHT,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  window.setMenu(null);
  tray ??= createTray(showWindow, () => { forceQuit = true; app.quit(); });
  if (process.env.MOCHANNEL_DEV_URL) {
    void window.loadURL(process.env.MOCHANNEL_DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  window.on('closed', () => { window = null; });
  // 关闭行为（2026-12-06 设置项）：closeAction='tray' 时点 × 只是最小化到托盘（内容保留），
  // 真正退出走托盘右键「退出」（forceQuit）或 before-quit 链路。
  const win = window;
  win.on('close', event => {
    if (!forceQuit && appSettings.closeAction === 'tray' && !win.isDestroyed()) {
      event.preventDefault();
      win.hide();
    }
  });
  // 外链双闸（墨桥手册 E-09，家族安全基线）：新窗口与页面级导航一律阻断；
  // 外部资源经 open-external IPC（走白名单校验）打开，不经过页面导航。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  // preload 自检：桥不存在或动作集缺项时明确报错，避免 renderer 逐个 undefined 崩溃。
  window.webContents.on('did-finish-load', () => {
    const keys = ['detect', 'run', 'runBatch', 'stop', 'decide', 'reanalyze', 'snapshot', 'onState', 'onStatus', 'setTheme', 'openExternal', 'pickFile', 'agentList', 'agentSave', 'agentDelete', 'agentTest', 'agentRoutes'];
    void window?.webContents.executeJavaScript(`Boolean(window.mochannel) && ${JSON.stringify(keys)}.every(key => typeof window.mochannel[key] === 'function')`)
      .then(ok => {
        if (!ok) console.error(`[mochannel] preload 桥自检失败——检查 out/preload/index.mjs 与 webPreferences.preload，需要这些动作：${keys.join('、')}`);
        else if (process.env.MOCHANNEL_BRIDGE_ASSERT === '1') console.log('[mochannel] preload 桥自检通过');
      })
      .catch(() => { /* renderer 自身加载失败由 webContents 错误链路处理 */ });
  });
}

// ── IPC：白名单动作集（双通道铁律：渲染层只做白名单内的事，口令不下发）──

ipcMain.handle('mochannel:detect', async (_event, input: unknown) => {
  if (typeof input !== 'string') throw new Error('输入必填');
  const detected = detectSource(input); // null = 不支持的输入（渲染层如实呈现）
  if (!detected) return null;
  const parsed = publicHttpUrl(detected.url);
  if (parsed) pendingExternalHosts.add(parsed.hostname);
  // 本地文档相对路径在主进程解析成绝对（渲染层 cwd 无意义）
  if (detected.type === 'doc' && !/^([a-zA-Z]:\\|\/)/.test(detected.url)) {
    return { ...detected, url: resolveDocPath(detected.url) };
  }
  return detected;
});

ipcMain.handle('mochannel:run', async (_event, input: unknown) => {
  if (!pipeline) throw new Error('管线未就绪——请稍候重试');
  const sources = Array.isArray(input) ? input : [input];
  if (!sources.length || sources.some(item => typeof item !== 'string' || !item.trim())) throw new Error('来源必填');
  // 文件数据源归档（2026-12-08 定案）：复制进墨坊工作目录 <workdir>\<数据源名>\，之后一切引用用归档路径。
  // 工作目录未配置时跳过归档（懒配置——渲染层会在 run 前引导；这里兜底不阻塞任务）。
  const workdir = appSettings.mofangWorkdir;
  const resolved: string[] = [];
  for (const source of sources) {
    const trimmed = String(source).trim();
    const detected = detectSource(trimmed);
    const parsed = detected ? publicHttpUrl(detected.url) : null;
    if (parsed) pendingExternalHosts.add(parsed.hostname);
    let finalSource = detected?.type === 'doc' && !/^([a-zA-Z]:[\\/]|\/)/.test(detected.url) ? resolveDocPath(detected.url) : trimmed;
    if (workdir && detected?.type === 'doc' && /^([a-zA-Z]:[\\/]|\/)/.test(finalSource)) {
      try {
        const archived = await archiveFileIntoWorkspace(workdir, finalSource);
        if (archived) finalSource = archived;
      } catch (error) {
        throw new Error(`文件归档到工作目录失败（${(error as Error).message}）——请检查墨坊工作目录权限`);
      }
    }
    resolved.push(finalSource);
  }
  return pipeline.run(Array.isArray(input) ? resolved : resolved[0]);
});

// 「选择本地文件」入口：只收本机视频/音频/文档（扩展名与来源识别同源）；路径由系统对话框给出，渲染层不能自行拼路径。
ipcMain.handle('mochannel:pick-file', async () => {
  if (!pipeline) throw new Error('管线未就绪——请稍候重试');
  const picked = await dialog.showOpenDialog(window && !window.isDestroyed() ? window : undefined as never, {
    title: '选择本地文件（视频、音频或文档）',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '墨渠支持的文件', extensions: [...LOCAL_FILE_EXTENSIONS] }],
  });
  return picked.filePaths.filter(file => path.isAbsolute(file) && LOCAL_FILE_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase()));
});

ipcMain.handle('mochannel:stop', (_event, taskId: unknown) => {
  if (typeof taskId !== 'string') throw new Error('taskId 必填');
  pipeline?.stop(taskId);
  return { ok: true };
});

ipcMain.handle('mochannel:decide', async (_event, payload: unknown) => {
  if (!pipeline) throw new Error('管线未就绪');
  const p = (payload ?? {}) as { taskId?: unknown; decision?: unknown; target?: unknown; points?: unknown };
  if (typeof p.taskId !== 'string') throw new Error('taskId 必填');
  if (p.decision !== 'approved' && p.decision !== 'rejected' && p.decision !== 'modified') throw new Error('decision 非法');
  if (p.target !== 'mokb' && p.target !== 'archive') throw new Error('target 必须是 mokb 或 archive（R4 改判别：出口由用户定）');
  const points = Array.isArray(p.points)
    ? (p.points as Array<Record<string, unknown>>)
      .map(item => ({ content: String(item?.content ?? '').trim(), anchor: String(item?.anchor ?? '').trim() }))
      .filter(item => item.content)
    : undefined;
  const result = await pipeline.decide(p.taskId, p.decision, p.target, points);
  // 只有真的去同步了墨库（result.mokb 存在）才更新接入状态；「拒绝」也带 target=mokb，但没有同步这一步。
  if (result.ok && result.mokb) {
    mokbRegistered = result.mokb?.ok === true;
    mokbStatusMessage = result.mokb?.message ?? '同步结果未知';
  }
  // 模型快照（2026-12-08 定案：墨渠不配模型但保存「上次用什么跑的」——墨坊侧变更后仍可查）
  if (result.ok && result.mofangModel) {
    await saveAppSettings({ mofangModelSnapshot: { model: result.mofangModel.model, provider: result.mofangModel.provider, capturedAt: new Date().toISOString() } });
  }
  pushState();
  return result;
});

// 重新甄别（2026-12-12）：甄别失败（例如当时墨坊没运行）或对判定不满意时，把已取到的正文再交给 agent 判一次。
// agentId（可选）：这一次点名让谁来重判——失败卡上的「重新调用它 / 换一个 agent 重试」；只对这一次生效。
ipcMain.handle('mochannel:reanalyze', async (_event, payload: unknown) => {
  if (!pipeline) throw new Error('管线未就绪');
  const p = typeof payload === 'string' ? { taskId: payload } : (payload && typeof payload === 'object' ? payload : {}) as { taskId?: unknown; agentId?: unknown };
  if (typeof p.taskId !== 'string' || !p.taskId) throw new Error('taskId 必填');
  if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !p.agentId)) throw new Error('agentId 非法');
  const result = await pipeline.reanalyze(p.taskId, process.env, p.agentId as string | undefined);
  pushState();
  return result;
});

// 某个任务的详情（设置页「最近任务 → 查看」用）：任务、知识点、引用边、产物。
ipcMain.handle('mochannel:task-detail', async (_event, taskId: unknown) => {
  if (typeof taskId !== 'string' || !taskId) throw new Error('taskId 必填');
  if (!storeReady) return null;
  const task = storeReady.task(taskId);
  if (!task) return null;
  return { task, points: storeReady.pointsOf(taskId), references: storeReady.referencesOf(taskId), deliverables: storeReady.deliverablesOf(taskId) };
});

ipcMain.handle('mochannel:snapshot', async () => {
  if (!storeReady) return { tasks: [], active: null, points: [], references: [], deliverables: [], calls: [], ops: [], outbox: null, mokbRegistered: null, mokbStatusMessage, family: familyPeers, tools: [], toolsNote: toolNote, mofangDock: { workdir: appSettings.mofangWorkdir, defaultDir: defaultWorkspaceDir(), modelSnapshot: appSettings.mofangModelSnapshot, configChanges: [] }, agents: [], agentRoutes: { ...DEFAULT_AGENT_ROUTES } };
  // 工具是否就绪每次快照都实际检查（不联网安装；缺了只如实说明）。
  await refreshToolList();
  const data = snapshotData();
  const dirs = outboxDirs();
  if (Date.now() - familyCheckedAt >= 5000 && !familyChecking) {
    familyCheckedAt = Date.now();
    familyChecking = familyStatus(FAMILY_PEERS, { timeoutMs: 3000 })
      .then(status => { familyPeers = status; })
      .catch(() => { /* 保留上次结果 */ })
      .finally(() => { familyChecking = null; });
  }
  // 失败/离线不永久缓存；已注册也定期复检（墨库可能后启动、停用源或退出）。
  if (Date.now() - mokbStatusCheckedAt >= 5000) {
    mokbStatusCheckedAt = Date.now();
    try {
      const status = await mokbSourceStatus(dirs.out);
      mokbRegistered = status.registered;
      mokbStatusMessage = status.message;
    } catch (error) {
      mokbRegistered = null;
      mokbStatusMessage = `墨库连接检测失败：${(error as Error).message}`;
    }
  }
  return { ...data, outbox: dirs, mokbRegistered, mokbStatusMessage, family: familyPeers };
});

ipcMain.handle('mochannel:open-external', async (_event, url: unknown) => {
  if (typeof url !== 'string') throw new Error('url 必填');
  const allowed = new Set(pendingExternalHosts);
  if (storeReady) {
    for (const task of storeReady.recentTasks(50)) {
      const host = publicHttpUrl(task.source_url ?? '')?.hostname;
      if (host) allowed.add(host);
    }
    for (const task of storeReady.recentTasks(50)) {
      for (const ref of storeReady.referencesOf(task.id)) {
        const host = publicHttpUrl(ref.target)?.hostname;
        if (host) allowed.add(host);
      }
    }
  }
  if (!externalHostAllowed(url, allowed)) throw new Error('链接不在墨渠外链白名单（仅允许已接入来源/已验证引用及已知视频站点的公网 HTTP(S) 地址）');
  await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('mochannel:set-theme', async (_event, choice: unknown) => {
  if (choice !== 'system' && choice !== 'light' && choice !== 'dark') throw new Error('非法主题选择');
  nativeTheme.themeSource = choice;
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  return { ok: true };
});
nativeTheme.on('updated', () => {
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  try { window?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#141816' : '#F3F5F2'); } catch { /* 平台不支持静默 */ }
  window?.webContents.send('mochannel:native-theme', nativeTheme.shouldUseDarkColors);
});

// 应用设置（关闭行为 / 产物出口目录 / 墨坊工作目录）——渲染层设置弹窗读写。
// 每次实际变更落 config_changes 流水（2026-12-08 定案：变更记录表，一眼看到当初改过什么）。
ipcMain.handle('mochannel:app-settings-get', () => appSettings);
ipcMain.handle('mochannel:app-settings-set', async (_event, patch: unknown) => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是对象');
  const prev = { closeAction: appSettings.closeAction, outboxDir: appSettings.outboxDir, mofangWorkdir: appSettings.mofangWorkdir };
  const saved = await saveAppSettings(patch as Partial<AppSettings>);
  // 变更记录（只记语义变化：关闭行为/出口目录/工作目录；模型快照是运行时刷新不记）
  const fields: Array<['closeAction' | 'outboxDir' | 'mofangWorkdir', string | null]> = [
    ['closeAction', saved.closeAction], ['outboxDir', saved.outboxDir], ['mofangWorkdir', saved.mofangWorkdir],
  ];
  for (const [field, now] of fields) {
    const before = prev[field];
    if (String(before ?? '') !== String(now ?? '')) {
      storeReady?.recordConfigChange(field, before, now, '设置页');
    }
  }
  // 出口目录变化：墨库扫描源指向旧 out 目录——重新按新目录补注册（失败不影响保存，原因入操作记录）
  if (saved.outboxDir !== prev.outboxDir) {
    const outDir = outboxDirs().out;
    void syncMokbSource(outDir).then(result => {
      mokbRegistered = result.ok;
      mokbStatusMessage = result.message;
      storeReady?.recordOp('mokb', `产物出口目录已变更，墨库扫描源重新指向：${outDir}（${result.message}）`).catch(() => {});
      pushState();
    }).catch((error: unknown) => {
      mokbStatusMessage = `出口目录变更后墨库补注册失败：${(error as Error).message}`;
      pushState();
    });
  }
  return saved;
});
// 技能完整定义（含系统提示词正文）——设置弹窗「技能与提示词」按需查看
ipcMain.handle('mochannel:skill-prompts', () => listSkillPrompts());

// ── 外部 agent（《外部Agent接入方案》2026-12-20）：档案的增改删、测试，以及三步默认各由谁来做 ──
// 墨坊是内置默认；外部 agent 可选。这里只做「收下合法的档案 / 如实返回测试结果」，不替用户决定出错后怎么办。
ipcMain.handle('mochannel:agent-list', async () => ({ ...agentListPayload(), presets: commandPresets() }));

ipcMain.handle('mochannel:agent-save', async (_event, input: unknown) => {
  if (!storeReady) throw new Error('数据库未就绪');
  const profile = validateAgentProfile(input);
  const previous = storeReady.agents().find(agent => agent.id === profile.id);
  if (previous) { profile.createdAt = previous.createdAt; profile.lastTest = previous.lastTest; }
  await storeReady.saveAgent(profile);
  // 启动参数可能改过：结束按旧参数在跑的连接，下次调用按新参数重新启动。
  closeAgentConnection(profile.id);
  storeReady.recordConfigChange(
    'agent',
    previous ? `${previous.name}（${previous.method}，${previous.enabled ? '启用' : '停用'}）` : null,
    `${profile.name}（${profile.method}，${profile.enabled ? '启用' : '停用'}，能做：${profile.steps.map(step => AGENT_STEP_LABEL[step]).join('、') || '无'}）`,
    '设置页',
  );
  pushState();
  return agentListPayload();
});

ipcMain.handle('mochannel:agent-delete', async (_event, id: unknown) => {
  if (!storeReady) throw new Error('数据库未就绪');
  if (typeof id !== 'string' || !id) throw new Error('agent id 必填');
  const previous = storeReady.agents().find(agent => agent.id === id);
  await storeReady.deleteAgent(id);
  closeAgentConnection(id);
  // 默认安排里指向它的几格退回墨坊（不留一个指向不存在的东西的安排）。
  const routes = appSettings.agentRoutes;
  const reset = (['analyze', 'verify', 'source'] as AgentStep[]).filter(step => routes[step] === id);
  if (reset.length) {
    await saveAppSettings({ agentRoutes: { ...routes, ...Object.fromEntries(reset.map(step => [step, MOFANG_ID])) } });
    for (const step of reset) storeReady.recordConfigChange('agentRoutes', describeRoute(step, id, previous ? [previous] : []), describeRoute(step, MOFANG_ID, []), '设置页');
  }
  storeReady.recordConfigChange('agent', previous ? `${previous.name}（${previous.method}）` : id, null, '设置页');
  pushState();
  return agentListPayload();
});

// 「测试」：真的调用一次（MCP 方式先握手，再试问一句），结果如实返回并记在档案上；不做任何自动修补。
ipcMain.handle('mochannel:agent-test', async (_event, input: unknown) => {
  if (!storeReady) throw new Error('数据库未就绪');
  const profile = validateAgentProfile(input);
  const result = await testAgent(profile, { env: process.env });
  const saved = storeReady.agents().find(agent => agent.id === profile.id);
  if (saved) await storeReady.saveAgent({ ...saved, lastTest: result, updatedAt: new Date().toISOString() });
  pushState();
  return { result, ...agentListPayload() };
});

// 三步默认各由谁来做：每一项是 'mofang' 或一个已启用、能做这一步的外部 agent；用不了的当场拒绝。
ipcMain.handle('mochannel:agent-routes', async (_event, patch: unknown) => {
  if (!storeReady) throw new Error('数据库未就绪');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是对象');
  const raw = patch as Record<string, unknown>;
  const steps = (['analyze', 'verify', 'source'] as AgentStep[]).filter(step => raw[step] !== undefined);
  if (!steps.length) throw new Error('没有要修改的安排');
  const agents = storeReady.agents();
  const before = agentCatalog().routes;
  const next: AgentRoutes = { ...appSettings.agentRoutes };
  for (const step of steps) {
    const id = raw[step];
    if (typeof id !== 'string' || !id) throw new Error(`${AGENT_STEP_LABEL[step]}这一步的安排必须是 'mofang' 或某个外部 agent 的标识`);
    if (id !== MOFANG_ID) {
      const agent = agents.find(item => item.id === id);
      if (!agent) throw new Error(`没有标识为 ${id} 的外部 agent`);
      if (!agent.enabled) throw new Error(`外部 agent「${agent.name}」已停用，不能安排它做「${AGENT_STEP_LABEL[step]}」`);
      if (!agent.steps.includes(step)) throw new Error(`外部 agent「${agent.name}」不能做「${AGENT_STEP_LABEL[step]}」这一步`);
    }
    next[step] = id;
    if (before[step] !== id) storeReady.recordConfigChange('agentRoutes', describeRoute(step, before[step], agents), describeRoute(step, id, agents), '设置页');
  }
  await saveAppSettings({ agentRoutes: next });
  pushState();
  return agentListPayload();
});
// 目录选择（产物出口 / 墨坊工作目录配置用）：系统目录对话框，取消返回 null
ipcMain.handle('mochannel:pick-dir', async () => {
  const result = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'], title: '选择目录' });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

// ── 设置弹窗「墨坊对接」（2026-12-12，按 12-08 设计稿 §6 补齐）：连接测试 / 会话绑定 / 工作目录占用 ──

/** 「测试连接」：现在就探一次墨坊（registry 发现 + 真实请求健康端点），不缓存。 */
ipcMain.handle('mochannel:mofang-test', async () => {
  const [peer] = await familyStatus(['mofang'], { timeoutMs: 3000 });
  return peer ?? { id: 'mofang', name: '墨坊', online: false, version: null, detail: '墨坊未运行' };
});

/** 会话绑定清单：哪个数据源绑到了墨坊的哪个会话。 */
ipcMain.handle('mochannel:mofang-bindings', async () => {
  return (storeReady?.listSessionBindings() ?? []).map(row => ({
    source: row.source_key,
    title: dataSourceDirName(row.source_key),
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    workdir: row.workdir,
    updatedAt: row.updated_at,
  }));
});

/** 解除绑定：下次处理这个数据源时重新建会话（文件与历史会话都不动）。 */
ipcMain.handle('mochannel:mofang-unbind', async (_event, source: unknown) => {
  if (!storeReady) throw new Error('数据还没准备好');
  if (typeof source !== 'string' || !source) throw new Error('source 必填');
  const bound = storeReady.getSessionBinding(source);
  if (!bound) return { ok: false, error: '这条绑定已经不存在了' };
  await storeReady.deleteSessionBinding(source);
  storeReady.recordConfigChange('sessionBinding', `${dataSourceDirName(source)} → ${bound.session_title}`, null, '设置页');
  return { ok: true };
});

/** 某个工作目录下墨坊侧现有的会话（「换绑」时给用户选）。 */
ipcMain.handle('mochannel:mofang-sessions', async (_event, payload: unknown) => {
  const p = (payload ?? {}) as { workdir?: unknown };
  if (typeof p.workdir !== 'string' || !path.isAbsolute(p.workdir)) throw new Error('workdir 必须是绝对路径');
  const result = await familyApi.mofang.listSessions(p.workdir, { timeoutMs: 8000 });
  return result.ok ? { ok: true, sessions: result.data.sessions } : { ok: false, error: result.error };
});

/** 换绑 / 新建：sessionId 给出就绑到那个已有会话（必须真在该工作目录下）；不给就新建一个会话再绑。 */
ipcMain.handle('mochannel:mofang-rebind', async (_event, payload: unknown) => {
  if (!storeReady) throw new Error('数据还没准备好');
  const p = (payload ?? {}) as { source?: unknown; sessionId?: unknown };
  if (typeof p.source !== 'string' || !p.source) throw new Error('source 必填');
  const root = appSettings.mofangWorkdir ?? defaultWorkspaceDir();
  const workdir = await ensureDataSourceDir(root, p.source);
  let bound: { id: string; title: string; workdir: string };
  if (typeof p.sessionId === 'string' && p.sessionId) {
    const listed = await familyApi.mofang.listSessions(workdir, { timeoutMs: 8000 });
    if (!listed.ok) return { ok: false, error: `读不到墨坊会话列表：${listed.error}` };
    const session = listed.data.sessions.find(item => item.id === p.sessionId);
    if (!session) return { ok: false, error: '这个会话不在该数据源的目录下，不能绑定' };
    bound = { id: session.id, title: session.title, workdir };
  } else {
    const created = await familyApi.mofang.createSession(
      { workdir, title: `${dataSourceDirName(p.source)} · ${new Date().toLocaleString('zh-CN', { hour12: false })}` },
      { timeoutMs: 8000 },
    );
    if (!created.ok) return { ok: false, error: `墨坊没有建好会话：${created.error}` };
    bound = { id: created.data.session.id, title: created.data.session.title, workdir };
  }
  const previous = storeReady.getSessionBinding(p.source);
  await storeReady.saveSessionBinding(p.source, bound);
  storeReady.recordConfigChange('sessionBinding', previous ? `${dataSourceDirName(p.source)} → ${previous.session_title}` : null, `${dataSourceDirName(p.source)} → ${bound.title}`, '设置页');
  return { ok: true, binding: bound };
});

/** 墨坊工作目录占用：有多少个数据源目录、里面归档了多少文件。目录没配置或读不了时如实返回 null。 */
ipcMain.handle('mochannel:workspace-stats', async () => {
  const root = appSettings.mofangWorkdir ?? defaultWorkspaceDir();
  let sources = 0;
  let files = 0;
  let bytes = 0;
  try {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      sources += 1;
      for (const file of await fs.readdir(path.join(root, entry.name), { withFileTypes: true })) {
        if (!file.isFile()) continue;
        files += 1;
        bytes += (await fs.stat(path.join(root, entry.name, file.name)).catch(() => null))?.size ?? 0;
      }
    }
  } catch {
    return null;
  }
  return { sources, files, bytes };
});

// ── registry 互见：M4 端点就绪后只登记真实端口与能力；失败则 port:0 + 空能力 ──

let registryInstanceId = '';
let startupPromise: Promise<void> | null = null;
let registrationPending: Promise<void> | null = null;
app.whenReady().then(() => {
  startupPromise = (async () => {
    await loadAppSettings();
    const dataDir = process.env.MOCHANNEL_DATA_DIR || productDir('mochannel');
    storeReady = await ChannelStore.open(path.join(dataDir, 'channel.db'));
    if (shuttingDown) { storeReady = null; return; }
    if (storeReady.corruptBackup) console.warn(`[mochannel] 旧库损坏已留档：${storeReady.corruptBackup}`);
    pipeline = createPipeline(storeReady, {
      onStatus: (taskId, status, detail) => pushStatus(taskId, status, detail),
      onGate: () => pushState(),
      onDone: () => pushState(),
      // 步骤日志实时流（2026-12-08 定案）：底部执行日志面板的数据源；历史全量仍走 ops/时间线。
      onLog: (taskId, entry) => {
        if (!window || window.isDestroyed()) return;
        window.webContents.send('mochannel:tasklog', { taskId, entry });
      },
    }, {
      // 墨坊工作目录（懒配置）：配置后才启用「一个数据源一个会话」通道
      getMofangWorkdir: () => appSettings.mofangWorkdir,
      // 外部 agent 的清单与三步默认安排（出错时不自动重试、不自动换人——由用户在失败卡上决定）
      getAgents: () => agentCatalog(),
    });
    try {
      endpoint = await startChannelEndpoints({ store: storeReady, pipeline, dataDir });
    } catch (error) {
      console.error(`[mochannel] HTTP 端点启动失败，IPC 仍可用：${(error as Error).message}`);
    }
    if (shuttingDown) {
      await endpoint?.close().catch(() => {});
      storeReady.close();
      storeReady = null;
      return;
    }
    const manifest = defineCapability({
      id: 'mochannel',
      name: '墨渠 MoChannel',
      version: app.getVersion(),
      port: endpoint?.port ?? 0,
      capabilities: endpoint ? ['content-ingest', 'channel-query'] : [],
      dataDir,
    });
    registrationPending = (async () => {
      const registered = await register(manifest);
      registryInstanceId = registered.manifest?.instanceId ?? '';
      if (shuttingDown) return;
      heartbeatTimer = setInterval(() => {
        if (!registryInstanceId || heartbeatPending) return;
        heartbeatPending = heartbeat('mochannel', { instanceId: registryInstanceId })
          .catch(() => {})
          .finally(() => { heartbeatPending = null; });
      }, 30_000);
      heartbeatTimer.unref();
    })();
    await registrationPending;
    if (shuttingDown) return;
    createWindow();
    app.on('activate', showWindow);
    void refreshToolList().then(pushState).catch(error => {
      toolNote = `检查工具失败：${(error as Error).message}`;
      pushState();
    });
    void (async () => {
      const outDir = outboxDirs().out;
      const files = await fs.readdir(outDir).catch(() => [] as string[]);
      if (!files.some(file => file.endsWith('.md'))) return;
      const result = await syncMokbSource(outDir);
      mokbRegistered = result.ok;
      mokbStatusMessage = result.message;
      if (!result.ok) console.warn(`[mochannel] 存量产物补注册墨库失败：${result.message}`);
      pushState();
    })().catch(error => console.error('[mochannel] 存量产物补注册失败：', (error as Error).message));
  })().catch(error => {
    const message = (error as Error).message;
    console.error('[mochannel] 启动失败：', message);
    dialog.showErrorBox('墨渠启动失败', `本地数据库或服务初始化失败，应用无法继续。\n\n${message}`);
    app.quit();
  });
});

function waitFor<T>(pending: Promise<T> | null | undefined, timeoutMs = 1500): Promise<T | undefined> {
  if (!pending) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    void pending.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}

function shutdown(): Promise<void> {
  if (shuttingDown) return shutdownPromise ?? Promise.resolve();
  shuttingDown = true;
  const watchdog = setTimeout(() => app.exit(0), 8000);
  watchdog.unref();
  shutdownPromise = (async () => {
    try {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      await waitFor(startupPromise);
      await waitFor(registrationPending);
      await waitFor(heartbeatPending);
      await waitFor(endpoint?.close());
      if (registryInstanceId) await waitFor(unregister('mochannel', { instanceId: registryInstanceId }));
    } catch (error) {
      console.error('[mochannel] 退出清理失败:', (error as Error).message);
    } finally {
      clearTimeout(watchdog);
      closeAllAgentConnections();
      try { storeReady?.close(); } catch (error) { console.error('[mochannel] 数据库关闭失败:', (error as Error).message); }
      tray?.destroy();
      tray = null;
      app.quit();
    }
  })();
  return shutdownPromise;
}

app.on('window-all-closed', () => { void shutdown(); });
app.on('before-quit', () => { forceQuit = true; });
app.on('before-quit', event => {
  if (shuttingDown) return;
  event.preventDefault();
  void shutdown();
});
