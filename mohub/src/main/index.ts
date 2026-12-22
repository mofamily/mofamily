// 墨枢 MoHub Electron 主进程：窗口 + IPC + registry 互见（T1.4）+ 三适配器聚合（M2）。
// 业务逻辑全部在 service 层模块（src/adapters/* 与 src/service/*），main 只做窗口与 IPC 桥——墨桥同款分层。

import { app, BrowserWindow, ipcMain, shell, clipboard, Notification, nativeTheme, dialog } from 'electron';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { FamilyAdapter, MemoryEntry, SkillPack } from '@mofamily/kernel';
import { WorkBuddyAdapter, workbuddyPaths } from '../adapters/workbuddy.ts';
import { MofangAdapter, mofangPaths } from '../adapters/mofang.ts';
import { QoderAdapter } from '../adapters/qoder.ts';
import { readQuota, setQuota, canTake } from '../service/quota.ts';
import { DispatchSchema } from '../service/dispatch-schema.ts';
import { appendBoard, readBoard, type DispatchHost } from '../service/dispatch-engine.ts';
import { listMomemoPacks, loadPackText } from '../service/pack.ts';
import { readTemplates, addTemplate, removeTemplate } from '../service/templates.ts';
import { recommendDispatch } from '../service/recommend.ts';
import { detectRunningProcesses } from '../service/processes.ts';
import { getMolensHealth } from '../service/molens-bridge.ts';
import { agentHome, dataDir, familyDataDir } from '../service/storage.ts';
import { startMoHubService, type ServiceHandle } from '../service/index.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
// 单实例锁（家族同款）：双开会让 registry 心跳互踩，quota/templates 的"读→改→atomicWrite"
// 窗口互相覆盖——用户刚标的余量档/刚存的模板静默丢失（2026-11-28 审查实锤）。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
}
let service: ServiceHandle | null = null;
let serviceStartup: Promise<ServiceHandle> | null = null;
const ownDataDir = dataDir();
const boardFile = path.join(ownDataDir, 'dispatch.jsonl');
const quotaPath = path.join(ownDataDir, 'quota.json');
const templatesPath = path.join(ownDataDir, 'templates.json');
const packsDir = process.env.MOHUB_MOMEMO_EXPORTS_DIR || path.join(familyDataDir(), 'momemo', 'exports');

// 三适配器：WorkBuddy/墨坊状态与会话、记忆和技能；Qoder 已验证 CLI 会话只读聚合。
const electronHost: DispatchHost = {
  async openExternal(url) { await shell.openExternal(url); },
  async launchExe(exe) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(); });
    });
  },
  writeClipboard(text) { clipboard.writeText(text); },
  notify(title, body) {
    if (Notification.isSupported()) new Notification({ title, body }).show();
  },
};
const workbuddy = new WorkBuddyAdapter(workbuddyPaths(agentHome('.workbuddy')), electronHost, { dataDir: ownDataDir });
const mofang = new MofangAdapter(mofangPaths(agentHome('.mofang')), electronHost, { dataDir: ownDataDir });
const qoder = new QoderAdapter(process.env.MOHUB_SOURCE_ROOT || process.env.USERPROFILE || process.env.HOME || '');
const adapters: Record<string, FamilyAdapter> = { workbuddy, mofang, qoder };

// WCO 主题（T-04）：渲染层主导三态主题，主进程 nativeTheme/WCO 跟随——
// 此前固定白底，深色系统用户全程白刺眼且重启色带错（家族审查实锤）。
const WCO_LIGHT = { color: '#FFFFFF', symbolColor: '#65716C', height: 52 };
const WCO_DARK = { color: '#1C211E', symbolColor: '#A7B0AA', height: 52 };
function applyWcoTheme(dark: boolean): void {
  try { window?.setTitleBarOverlay(dark ? WCO_DARK : WCO_LIGHT); } catch { /* 非 WCO 宿主静默 */ }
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
  window = new BrowserWindow({
    ...(icon ? { icon } : {}),
    width: 1440,
    height: 900,
    minWidth: 1160,
    minHeight: 720,
    title: '墨枢 MoHub',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#141816' : '#F3F5F2',
    // 标题栏并入应用第一行（墨桥同款 WCO）：原生最小化/最大化/关闭画在右上角，主题由 nativeTheme 驱动，
    // height 与渲染层 .app-header(52px) 对齐；三态主题渲染层主导（set-theme-source IPC），主进程跟随。
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...(nativeTheme.shouldUseDarkColors ? WCO_DARK : WCO_LIGHT), height: 52 },
    webPreferences: {
      // electron-vite 对 "type":"module" 工程的 preload 产物是 .mjs（Electron 33 + sandbox:false 支持）——
      // 曾误指 .js 导致文件不存在、preload 从未加载、window.mohub undefined（renderer 全崩）。
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  window.setMenu(null); // 墨桥同款：去掉默认菜单栏
  tray ??= createTray(showWindow, () => app.quit());
  if (process.env.MOHUB_DEV_URL) {
    void window.loadURL(process.env.MOHUB_DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  window.on('closed', () => { window = null; });
  // 外链双闸（墨桥手册 E-09，家族安全基线）：全本地内容——新窗口与导航一律阻断；
  // 打开外部资源走显式 IPC，不经过页面导航。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  // 桥自检（防再犯）：preload 没加载成功时 renderer 会在运行时报 "undefined (reading 'xxx')"——
  // 这里在加载完成即打明确错误，冒烟/日志直接可见，不等用户踩。
  window.webContents.on('did-finish-load', () => {
    void window?.webContents.executeJavaScript('Boolean(window.mohub)')
      .then(ok => {
        if (!ok) console.error('[mohub] preload 桥未建立：window.mohub 不存在——检查 out/preload/index.mjs 与 webPreferences.preload 路径');
        else if (process.env.MOHUB_BRIDGE_ASSERT === '1') console.log('[mohub] preload 桥就位（冒烟证据）');
      })
      .catch(() => { /* executeJavaScript 失败说明 renderer 本身已挂，不再叠加噪声 */ });
  });
}

// ── IPC：renderer 与适配器之间的桥 ──────────────────────────────────

ipcMain.handle('mohub:probe-all', async () => ({
  workbuddy: await workbuddy.probe(),
  mofang: await mofang.probe(),
  qoder: await qoder.probe(),
}));
ipcMain.handle('mohub:sessions-all', async () => {
  // 源级隔离（2026-11-28 审查 P1-3 防线二）：任一源抛错只影响自己，其余源照常聚合——
  // 配合金沙适配器层的脏库兜底，别让一个上游把整条会话链拖死。
  const settle = async <T>(p: Promise<T>, fallback: T): Promise<T> => {
    try { return await p; } catch (error) { console.error('[mohub] 会话源读取失败：', (error as Error).message); return fallback; }
  };
  return {
    workbuddy: await settle(workbuddy.sessions({ limit: 10 }), []),
    mofang: await settle(mofang.sessions({ limit: 10 }), []),
    qoder: await settle(qoder.sessions(), []),
  };
});
ipcMain.handle('mohub:status-all', async () => {
  // V17 离线误判修复：适配器启发式（心跳/WAL/缓存 mtime）之外，用 tasklist 进程存在性
  // 做硬信号兜底——"进程在跑 = 运行中"（用户预期：打开了就该显示运行中）。
  const [wb, mf, qd, procs] = await Promise.all([
    workbuddy.status(), mofang.status(), qoder.status(), detectRunningProcesses(),
  ]);
  return {
    workbuddy: { ...wb, running: wb.running || procs.has('workbuddy.exe') },
    mofang: { ...mf, running: mf.running || procs.has('mofang.exe') || procs.has('moforge.exe') },
    qoder: { ...qd, running: qd.running || procs.has('qoder.exe') },
  };
});
ipcMain.handle('mohub:dispatch', async (_event, software: unknown, command: unknown) => {
  const source = (command && typeof command === 'object' && !Array.isArray(command) ? command : {}) as Record<string, unknown>;
  // T4.1 记忆包随附：packFile 是墨忆 exports 目录的包文件——读包渲染文本作为【项目背景】前缀。
  // 读包失败（越界/损坏/空包）直接抛错 → renderer 拿到明确失败原因，不静默降级派发。
  const packFile = typeof source.packFile === 'string' && source.packFile.trim() ? source.packFile.trim() : null;
  const memoryPack = packFile ? await loadPackText(packFile, packsDir) : undefined;
  const parsed = DispatchSchema({ ...source, memoryPack });
  const target = String(software ?? '');
  // 积分感知调度（V17 审查 P0）：余量紧张档禁止重活派发——canTake 从推荐层延伸到执行层。
  const quotaDoc = await readQuota(quotaPath);
  const quotaLevel = quotaDoc[target]?.level ?? 'normal';
  if (!canTake(parsed.taskType ?? 'light', quotaLevel)) {
    return { ok: false, channel: null, error: `余量紧张（${quotaLevel}），已拦截重活派发。轻活不受限制；如需强制派发请先调整余量档位。` };
  }
  let outcome: { ok: boolean; channel: string | null; state?: string; error?: string };
  if (target === 'workbuddy') outcome = await workbuddy.dispatch(parsed);
  else if (target === 'mofang') outcome = await mofang.dispatch(parsed);
  else outcome = { ok: false, channel: null, error: `未知派发目标: ${target}` };
  // 看板落账（T3.4）：失败静默——看板是旁观者
  await appendBoard(boardFile, {
    time: new Date().toISOString(),
    software: target,
    project: parsed.project,
    instruction: parsed.instruction,
    channel: String(outcome.channel ?? 'none'),
    state: outcome.ok ? 'delivered' : 'failed',
    error: outcome.error,
    pack: packFile ? path.basename(packFile) : undefined,
  });
  return outcome;
});
ipcMain.handle('mohub:board', async () => readBoard(boardFile));
// 智能推荐 IPC：renderer 不再直接导入 service 层（S2 修复）——recommendDispatch 是纯函数，
// 通过 IPC 暴露给渲染层，main 进程调用后返回结果。
ipcMain.handle('mohub:recommend', async (_event, instruction: unknown, ctx: unknown) => {
  if (typeof instruction !== 'string') throw new Error('instruction 须为字符串');
  return recommendDispatch(instruction, ctx as Parameters<typeof recommendDispatch>[1]);
});
// T3.3 墨镜桥：消费墨镜 /ledger/health（registry 互发现 + Bearer）——余量感知联动数据源。
// 墨镜没跑是常态：available:false + error 说明，不抛错。
ipcMain.handle('mohub:molens-health', async () => getMolensHealth());
// ── 记忆包随附（T4.1）：发现墨忆导出包 ──────────────────────────────
ipcMain.handle('mohub:packs', async () => listMomemoPacks(packsDir));

// ── 任务模板（T4.4）：常用指令存档本地设置 ─────────────────────────

ipcMain.handle('mohub:templates-get', async () => readTemplates(templatesPath));
ipcMain.handle('mohub:templates-add', async (_event, name: unknown, instruction: unknown) => {
  if (typeof name !== 'string' || typeof instruction !== 'string') {
    throw new Error('模板参数非法（name/instruction 须为字符串）');
  }
  return addTemplate(name, instruction, templatesPath);
});
ipcMain.handle('mohub:templates-remove', async (_event, id: unknown) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('模板 id 非法');
  return removeTemplate(id.trim(), templatesPath);
});

// ── quota：余量三档标记（M2）────────────────────────────────────────

ipcMain.handle('mohub:quota-get', async () => readQuota(quotaPath));
ipcMain.handle('mohub:quota-set', async (_event, software: unknown, level: unknown) => {
  const LEVELS = new Set(['plenty', 'normal', 'tight']);
  const sw = String(software ?? '');
  const lv = String(level ?? '');
  if (!sw || !LEVELS.has(lv)) throw new Error(`非法余量参数: software=${sw}, level=${lv}`);
  return setQuota(sw, lv as 'plenty' | 'normal' | 'tight', quotaPath);
});

ipcMain.handle('mohub:memory-read', async (_event, software: unknown) => {
  const target = adapters[String(software ?? '')];
  if (!target) throw new Error('未知软件');
  return target.memory().read();
});
ipcMain.handle('mohub:memory-write', async (_event, software: unknown, entries: unknown) => {
  const target = adapters[String(software ?? '')];
  if (!target || !Array.isArray(entries)) throw new Error('软件或记忆条目非法');
  return target.memory().write(entries as MemoryEntry[]);
});
ipcMain.handle('mohub:skills-list', async (_event, software: unknown) => {
  const target = adapters[String(software ?? '')];
  if (!target) throw new Error('未知软件');
  return target.skills().list();
});
ipcMain.handle('mohub:skills-install', async (_event, software: unknown, pack: unknown, targetName: unknown) => {
  const target = adapters[String(software ?? '')];
  if (!target || !pack || typeof pack !== 'object' || targetName !== 'global') throw new Error('技能安装参数非法');
  return target.skills().install(pack as SkillPack, 'global');
});
ipcMain.handle('mohub:skills-uninstall', async (_event, software: unknown, pack: unknown, targetName: unknown) => {
  const target = adapters[String(software ?? '')];
  if (!target || !pack || typeof pack !== 'object' || targetName !== 'global') throw new Error('技能卸载参数非法');
  return target.skills().uninstall(pack as SkillPack, 'global');
});

// ── registry 互见：HTTP 监听成功后登记真实端口，退出先停服务再摘除 ────

app.whenReady().then(async () => {
  serviceStartup = startMoHubService({ adapters, host: electronHost, version: app.getVersion() }).then(handle => {
    service = handle;
    return handle;
  });
  try {
    await serviceStartup;
    console.log(`[mohub] HTTP service listening on 127.0.0.1:${service?.port}`);
  } catch (error) {
    console.error('[mohub] HTTP service 启动失败：', (error as Error).message);
    if (!shuttingDown) dialog.showErrorBox('墨枢服务启动失败', (error as Error).message);
  }
  if (shuttingDown) return;
  createWindow();
  app.on('activate', showWindow);
});

ipcMain.handle('mohub:set-theme-source', (_event, choice: unknown) => {
  if (choice !== 'system' && choice !== 'light' && choice !== 'dark') throw new Error('非法主题');
  nativeTheme.themeSource = choice;
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  return { ok: true };
});
nativeTheme.on('updated', () => {
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  // 窗口底色跟随翻转（避免深浅切换瞬间的白/黑刺眼闪块）；backgroundColor 在部分平台可能不支持，静默。
  try { window?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#141816' : '#F3F5F2'); } catch { /* 平台不支持静默 */ }
  window?.webContents.send('mohub:native-theme', nativeTheme.shouldUseDarkColors);
});

let shutdownPromise: Promise<void> | null = null;
let shuttingDown = false;

/** 注册/停止均有界等待；无论 settle 或超时都清掉内部定时器。 */
function waitFor<T>(pending: Promise<T> | null | undefined, timeoutMs = 1500): Promise<T | undefined> {
  if (!pending) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    void pending.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  const watchdog = setTimeout(() => app.exit(0), 8000);
  watchdog.unref();
  shutdownPromise = (async () => {
    try {
      // 先停周期/等待在途操作，再停服务；服务 stop 内部负责摘除 registry。
      await waitFor(serviceStartup?.catch(() => {}));
      await waitFor(service?.stop());
    } catch (error) {
      console.error('[mohub] 退出清理失败：', (error as Error).message);
    } finally {
      clearTimeout(watchdog);
      tray?.destroy();
      tray = null;
      app.quit();
    }
  })();
  return shutdownPromise;
}
app.on('window-all-closed', () => { void shutdown(); });
app.on('before-quit', event => {
  if (shuttingDown) return;
  event.preventDefault();
  void shutdown();
});
