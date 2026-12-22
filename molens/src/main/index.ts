// 墨镜 MoLens 主进程：窗口 + IPC + 自动采集 + 账本端点 + registry 互见。
// 采集/账本在 main 进程内跑（家族决定：不 fork service——账本是轻量旁路，多一层进程只会多一处故障面）。

import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineCapability, register, heartbeat, unregister, productDir } from '@mofamily/kernel';
import { Ledger } from '../core/ledger.ts';
import { ingestInbound, inboundDirOf, type IngestResult } from '../core/ingest.ts';
import { ingestMofang, type MofangIngestResult } from '../core/sources/mofang.ts';
import { ingestDsh, type DshIngestResult } from '../core/sources/dsh.ts';
import { loadSettings, saveSettings, clampRetentionDays, RETENTION_DEFAULT, RETENTION_MIN, RETENTION_MAX } from '../core/settings.ts';
import { pruneEvents, pruneInboundFiles, planInboundCleanup, cleanupCutoff, type CleanupResult } from '../core/cleanup.ts';
import { startLedgerEndpoints, ensureToken, type EndpointHandle } from '../core/endpoints.ts';
import type { EventFilter } from '../core/ledger.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';

const PORT = 31330; // 统一规范号段：墨镜 31330，占用时顺序探测至 31349
const PORT_END = 31349;
const AUTO_INGEST_MS = 15_000;
const AUTO_CLEANUP_MS = 6 * 60 * 60 * 1000; // 清理 6 小时一轮——保留天数是天级概念，不必频繁

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});

/** 数据根：%APPDATA%\MoFamily\molens；MOLENS_DATA_DIR 可覆盖（测试/verify-ui 隔离）。 */
const dataDir = process.env.MOLENS_DATA_DIR || productDir('molens');
const ledger = await Ledger.open(path.join(dataDir, 'ledger.db'));
const settings = await loadSettings(dataDir);
const endpointToken = await ensureToken(path.join(dataDir, 'token'));

let registryInstanceId = '';
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;
let startupPromise: Promise<void> | null = null;
let ingestTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let endpoints: EndpointHandle | null = null;
let lastCleanup: { at: string; removedEvents: number } | null = null;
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
  const dark = nativeTheme.shouldUseDarkColors;
  window = new BrowserWindow({
    ...(icon ? { icon } : {}),
    width: 1440,
    height: 900,
    minWidth: 1160,
    minHeight: 720,
    title: '墨镜 MoLens',
    backgroundColor: dark ? '#141816' : '#F3F5F2',
    // 标题栏并入应用第一行（家族同款 WCO）
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...(dark ? WCO_DARK : WCO_LIGHT), height: 52 },
    webPreferences: {
      // electron-vite "type":"module" 工程的 preload 产物是 .mjs（momemo/mohub 同款教训）
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  window.setMenu(null);
  tray ??= createTray(showWindow, () => app.quit());
  if (process.env.MOLENS_DEV_URL) {
    void window.loadURL(process.env.MOLENS_DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  window.on('closed', () => { window = null; });
  // 外链双闸（墨桥手册 E-09，家族安全基线）：全本地内容——新窗口与导航一律阻断。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('did-finish-load', () => {
    void window?.webContents.executeJavaScript('Boolean(window.molens)')
      .then(ok => {
        if (!ok) console.error('[molens] preload 桥未建立：window.molens 不存在——检查 out/preload/index.mjs 与 webPreferences.preload 路径');
        else if (process.env.MOLENS_BRIDGE_ASSERT === '1') console.log('[molens] preload 桥就位（冒烟证据）');
      })
      .catch(() => { /* executeJavaScript 失败说明 renderer 本身已挂 */ });
  });
}

// ── 采集 + 清理 ──────────────────────────────────────────────────────

// 采集互斥（2026-11-28 审查实锤 P1-3）：mofang/DSH 是「读快照→求差额→覆写快照」
// 三步，不是原子——手动采集撞上 15s 自动轮会以同一基线各记一次差额（token 双记，
// 甚至 state 回退后下一轮再记一遍）。共享在跑 Promise：撞车直接复用同一轮结果。
let ingestInFlight: Promise<IngestResult & { mofang?: MofangIngestResult | { ok: false; error: string }; dsh?: DshIngestResult | { ok: false; error: string } }> | null = null;
async function ingestOnce(): Promise<IngestResult & { mofang?: MofangIngestResult | { ok: false; error: string }; dsh?: DshIngestResult | { ok: false; error: string } }> {
  if (ingestInFlight) return ingestInFlight;
  ingestInFlight = doIngest().finally(() => { ingestInFlight = null; });
  return ingestInFlight;
}
async function doIngest(): Promise<IngestResult & { mofang?: MofangIngestResult | { ok: false; error: string }; dsh?: DshIngestResult | { ok: false; error: string } }> {
  const result = await ingestInbound({ dataDir, ledger });
  // 墨坊源（T4.1）：读 ~/.mofang/sessions.db 增量。墨坊没装是常态——失败静默进 mofang 字段给 UI。
  const mofang = await ingestMofang({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  // DSH 源（V17）：读 ~/.dsh/dsh-usage/usage-ledger.json 日聚合增量。没装 DSH 同样是常态。
  const dsh = await ingestDsh({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  return { ...result, mofang, dsh };
}

let cleanupInFlight: Promise<CleanupResult> | null = null;
function cleanupOnce(): Promise<CleanupResult> {
  if (cleanupInFlight) return cleanupInFlight;
  cleanupInFlight = (async () => {
    const removedEvents = await pruneEvents(ledger, settings.retentionDays);
    // inbound 缓冲文件与 events 明细共用同一保留天数设置——预览与执行口径一致（T4.2）。
    const files = await pruneInboundFiles(dataDir, settings.retentionDays).catch(() => ({ removedEvents: 0, removedFiles: [], skippedFiles: [] }));
    lastCleanup = { at: new Date().toISOString(), removedEvents: removedEvents + files.removedEvents };
    return { ...files, removedEvents };
  })().finally(() => { cleanupInFlight = null; });
  return cleanupInFlight;
}

ipcMain.handle('molens:ingest', async () => {
  try {
    return { ok: true, ...(await ingestOnce()) };
  } catch (error) {
    // 采集是旁观者：失败返回给 UI 展示，不抛（更不能影响墨桥转发——那边本来就是 fire-and-forget）
    return { ok: false, error: (error as Error).message };
  }
});

ipcMain.handle('molens:cleanup-preview', async (_event, retentionDays?: unknown) => {
  const days = clampRetentionDays(retentionDays === undefined ? settings.retentionDays : retentionDays);
  // 文件清单与事件计数用同一个保留天数——预览里两个数字承诺的是同一条规则。
  const plan = await planInboundCleanup(dataDir, days);
  return {
    retentionDays: days,
    removedEvents: ledger.countBefore(cleanupCutoff(days)),
    removedFiles: plan.files,
  };
});

ipcMain.handle('molens:cleanup', async () => {
  try {
    return { ok: true, ...(await cleanupOnce()) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
});

// ── 查询 ────────────────────────────────────────────────────────────

function clampDays(input: unknown, fallback = 7): number {
  return typeof input === 'number' && Number.isFinite(input) ? Math.min(Math.max(Math.round(input), 1), 3650) : fallback;
}

ipcMain.handle('molens:summary', async (_event, days: unknown) => ledger.summary(clampDays(days)));

ipcMain.handle('molens:events', async (_event, filter: unknown) => {
  const input = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>;
  const sanitized: EventFilter = {
    days: clampDays(input.days, 7),
    upstream: typeof input.upstream === 'string' && input.upstream.trim() ? input.upstream.trim() : undefined,
    software: typeof input.software === 'string' && input.software.trim() ? input.software.trim() : undefined,
    status: input.status === 'ok' || input.status === 'failed' ? input.status : 'all',
    limit: typeof input.limit === 'number' ? input.limit : 200,
  };
  return ledger.events(sanitized);
});

ipcMain.handle('molens:failures', async (_event, days: unknown) => ledger.failures(clampDays(days)));

ipcMain.handle('molens:stats', async () => ({
  ...ledger.stats(),
  dataDir,
  inboundDir: inboundDirOf(dataDir),
}));

// ── 设置（T2.4）＋ 墨桥开关回显 ─────────────────────────────────────

ipcMain.handle('molens:settings-get', async () => ({
  ...settings,
  bounds: { default: RETENTION_DEFAULT, min: RETENTION_MIN, max: RETENTION_MAX },
  lastCleanup,
}));

ipcMain.handle('molens:settings-save', async (_event, input: unknown) => {
  const patch = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const saved = await saveSettings(dataDir, { retentionDays: clampRetentionDays(patch.retentionDays) });
  Object.assign(settings, saved);
  return { ...settings };
});

/** 墨桥账本钩子开关回显：只读墨桥的 settings.json（%APPDATA%\MoBridge），
 * 不存在/未开启——两态都要如实显示，不猜数。MOBRIDGE_DATA_DIR 可覆盖（测试）。 */
ipcMain.handle('molens:bridge-ledger', async () => {
  const root = process.env.MOBRIDGE_DATA_DIR
    || path.join(process.env.APPDATA || path.join(app.getPath('home'), 'AppData', 'Roaming'), 'MoBridge');
  try {
    const raw = await fs.readFile(path.join(root, 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return { found: true, ledgerEnabled: parsed.ledgerEnabled !== false, path: root };
  } catch {
    return { found: false, ledgerEnabled: null, path: root };
  }
});

// ── registry 互见 + 端点 ─────────────────────────────────────────────

const manifest = defineCapability({
  id: 'molens',
  name: '墨镜 MoLens',
  version: app.getVersion(),
  port: PORT,
  capabilities: ['ledger', 'ledger-health', 'ledger-summary'],
  dataDir,
});

// 隔离运行（MOLENS_DATA_DIR 被覆盖 = verify/测试）不写生产 registry——此前 verify-ui
// 跑一次就把临时 dataDir/token 登记进家族真源，消费方拿到已删除的临时路径（集成审查实锤）。
const isolatedRun = process.env.MOLENS_DATA_DIR !== undefined;

async function registerSelf(port: number): Promise<void> {
  try {
    const registered = await register({ ...manifest, port });
    registryInstanceId = registered.manifest?.instanceId ?? '';
    if (shuttingDown) {
      if (registryInstanceId) await unregister('molens', { instanceId: registryInstanceId }).catch(() => {});
      return;
    }
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (!registryInstanceId || heartbeatPending) return;
      heartbeatPending = heartbeat('molens', { instanceId: registryInstanceId })
        .catch(() => {})
        .finally(() => { heartbeatPending = null; });
    }, 30_000);
    heartbeatTimer.unref();
  } catch (error) {
    console.error('[molens] registry 登记失败:', (error as Error).message);
  }
}

app.whenReady().then(() => {
  // 自动采集（15s 一轮）：墨桥落盘是异步的，墨镜上线即追平，离线期间文件照常堆积
  void ingestOnce().catch(error => console.error('[molens] 首轮采集失败:', (error as Error).message));
  ingestTimer = setInterval(() => {
    void ingestOnce().catch(error => console.error('[molens] 采集失败:', (error as Error).message));
  }, AUTO_INGEST_MS);
  // 清理（6h 一轮）：明细按保留天数删，已消费的旧缓冲文件尝试回收
  cleanupTimer = setInterval(() => {
    void cleanupOnce().catch(error => console.error('[molens] 清理失败:', (error as Error).message));
  }, AUTO_CLEANUP_MS);
  startupPromise = (async () => {
    // 端点就绪后登记实际端口；监听失败诚实降级为 port 0。
    try {
      const handle = await startLedgerEndpoints({ ledger, port: PORT, portEnd: PORT_END, token: endpointToken });
      endpoints = handle;
      console.log(`[molens] 账本端点就绪：http://127.0.0.1:${handle.port}/ledger/health`);
    } catch (error) {
      console.error('[molens] 账本端点监听失败（UI 与采集不受影响）:', (error as Error).message);
    }
    if (shuttingDown) return;
    if (!isolatedRun) await registerSelf(endpoints?.port ?? 0);
  })().catch(error => {
    console.error('[molens] 启动失败:', (error as Error).message);
  });
  createWindow();
  app.on('activate', showWindow);
});

ipcMain.handle('molens:theme-get', () => nativeTheme.themeSource);
ipcMain.handle('molens:set-theme', (_event, choice: unknown) => {
  if (choice !== 'system' && choice !== 'light' && choice !== 'dark') throw new Error('非法主题');
  nativeTheme.themeSource = choice;
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  return { ok: true };
});
nativeTheme.on('updated', () => {
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  window?.webContents.send('molens:native-theme', nativeTheme.shouldUseDarkColors);
});

let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;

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
      if (ingestTimer) clearInterval(ingestTimer);
      if (cleanupTimer) clearInterval(cleanupTimer);
      heartbeatTimer = ingestTimer = cleanupTimer = null;
      await waitFor(startupPromise);
      await waitFor(heartbeatPending);
      await waitFor(endpoints?.close());
      if (ownsInstance && !isolatedRun && registryInstanceId) {
        await waitFor(unregister('molens', { instanceId: registryInstanceId }));
      }
    } catch (error) {
      console.error('[molens] 退出清理失败:', (error as Error).message);
    } finally {
      clearTimeout(watchdog);
      try { ledger.close(); } catch (error) { console.error('[molens] 账本关闭失败:', (error as Error).message); }
      tray?.destroy();
      tray = null;
      app.quit();
    }
  })();
  return shutdownPromise;
}

app.on('before-quit', event => {
  if (shuttingDown) return;
  event.preventDefault();
  void shutdown();
});

