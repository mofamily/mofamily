// 墨忆 MoMemo Electron 主进程：窗口 + IPC + registry 互见 + **zvec ABI 冒烟**（壳轮关键验证）。
// 采集/存储逻辑在 src/core 与 src/adapters（service 层），main 只做窗口与 IPC 桥。

import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { defineCapability, register, heartbeat, unregister, productDir, list } from '@mofamily/kernel';
import type { CapabilityManifest } from '@mofamily/kernel';
import { MemoryStore } from '../core/store.ts';
import { VectorIndex } from '../core/vector.ts';
import { embedText, EMBED_DIMENSION } from '../core/embedding.ts';
import { createScheduler, type CollectProgress } from '../core/scheduler.ts';
import {
  readMomemoSettings, writeMomemoSettings, momemoSettingsFile, COLLECT_SOURCE_IDS, type CollectSourceId,
} from '../core/settings.ts';
import { createWorkbuddyCollector } from '../adapters/workbuddy.ts';
import { createTraeCollector } from '../adapters/trae.ts';
import { createQoderCollector } from '../adapters/qoder.ts';
import { createMofangCollector } from '../adapters/mofang.ts';
import type { MomemoCollector } from '../adapters/collector.ts';
import { exportMemoryPack, listExportPacks } from '../core/export-pack.ts';
import { scanSkillLibrary, syncSkillStates, installSkill, uninstallSkill } from '../core/skills.ts';
import { ensureMokbService, waitMokbReady, stopMokbService } from './mokb-service.ts';
import { detectConflicts } from '../core/conflicts.ts';
import { writebackToWorkbuddy } from '../core/writeback.ts';
import { writebackToMofang } from '../core/mofang-writeback.ts';
import { rerankHits } from '../core/forget.ts';
import { discoverMcpServers } from '../core/mcp-discovery.ts';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { createTray, windowIconPath, type AppTray } from './tray.ts';
import { ensureMomemoToken, startMomemoService, type MomemoServiceHandle } from '../service/server.ts';

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
let serviceHandle: MomemoServiceHandle | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.focus();
});
// 墨忆号段 31310（方案 A：只读检索服务在此监听；被占用时系统分配，真实端口写回 registry）

// 记忆库与向量索引（M1：进程内单例；E1 定案后向量索引接真模型 bge-small-zh-v1.5，512 维）
const dataDir = process.env.MOMEMO_DATA_DIR || productDir('momemo');
let store: MemoryStore;
try {
  store = await MemoryStore.open(path.join(dataDir, 'memory.db'));
} catch (error) {
  // 数据库锁冲突（上一个实例残留锁/进程已死但锁未释放）——友好提示而非原生 Error 弹窗
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[momemo] 记忆库打开失败: ${message}`);
  if (!app.isPackaged) {
    // 开发模式：用 dialog 友好提示
    const { dialog } = await import('electron');
    await dialog.showErrorBox('墨忆启动失败', `记忆库无法打开：${message}\n\n可能原因：上一个墨忆实例未正常退出，数据库锁残留。\n解决方法：重启电脑，或删除 ${path.join(dataDir, 'memory.db.lock')} 文件后重试。`);
  }
  app.quit();
  process.exit(1);
}
const vector = new VectorIndex(dataDir, EMBED_DIMENSION, embedText);

/** 真实建表/打开冒烟：不仅验证 import，还验证原生二进制与集合 API；失败不阻塞窗口。 */
async function smokeVectorIndex(): Promise<void> {
  try {
    await vector.ensureCollection();
    console.log('[momemo] zvec ABI 冒烟通过（Electron main 加载并打开集合成功）');
  } catch (error) {
    console.error('[momemo] zvec ABI 冒烟失败——向量索引不可用（SQLite 真源与标量检索不受影响）:', error);
  }
}

// 采集调度器（M2 + V17 多源）：全部采集器在此注册，按 settings.collectSources 过滤后交给调度器。
// collectors 工厂每轮求值——源开关改完下一轮采集即生效，无需重启。
const settingsFile = momemoSettingsFile(dataDir);
const settings = await readMomemoSettings(settingsFile);
const ALL_COLLECTORS: MomemoCollector[] = [
  createWorkbuddyCollector(),
  createTraeCollector(),
  createQoderCollector(),
  createMofangCollector(),
];
let collectProgress: CollectProgress | null = null;
function broadcastProgress(progress: CollectProgress): void {
  collectProgress = progress;
  if (window && !window.isDestroyed()) window.webContents.send('momemo:collect-progress', progress);
}
const scheduler = createScheduler({
  store,
  vector,
  collectors: () => ALL_COLLECTORS.filter(c => settings.collectSources[c.id as CollectSourceId] === true),
  log: message => console.log(`[momemo] ${message}`),
  onProgress: broadcastProgress,
  // 轮末旁路（M5）：冲突检测（T5.2）+ 遗忘归档（T5.3）——失败只记日志，不影响采集
  postCollect: async entries => {
    const detected = await detectConflicts({
      store, vector, entries,
      log: message => console.log(`[momemo] ${message}`),
    }).catch(error => {
      console.log(`[momemo] 冲突检测失败（跳过本轮）: ${(error as Error).message}`);
      return 0;
    });
    const archived = await store.archiveStale(90).catch(() => 0);
    if (detected) console.log(`[momemo] 冲突入队 ${detected} 条（总览页处理）`);
    if (archived) console.log(`[momemo] 遗忘归档 ${archived} 条（90 天未命中）`);
  },
});
if (settings.autoCollect) {
  scheduler.start(settings.collectIntervalMinutes * 60_000);
  void scheduler.run(); // 启动即跑一轮（积压补索引）
}

const WCO_LIGHT = { color: '#FFFFFF', symbolColor: '#65716C', height: 52 };
const WCO_DARK = { color: '#1C211E', symbolColor: '#A7B0AA', height: 52 };
function titlebarTheme() {
  return nativeTheme.shouldUseDarkColors
    ? { backgroundColor: WCO_DARK.color, titleBarOverlay: WCO_DARK }
    : { backgroundColor: WCO_LIGHT.color, titleBarOverlay: WCO_LIGHT };
}

ipcMain.handle('momemo:theme-get', async () => nativeTheme.themeSource);
ipcMain.handle('momemo:set-theme', async (_event, choice: unknown) => {
  if (choice !== 'system' && choice !== 'light' && choice !== 'dark') throw new Error('主题必须是 system/light/dark');
  nativeTheme.themeSource = choice;
  return nativeTheme.themeSource;
});
nativeTheme.on('updated', () => {
  if (!window || window.isDestroyed()) return;
  window.setBackgroundColor(titlebarTheme().backgroundColor);
  window.setTitleBarOverlay(titlebarTheme().titleBarOverlay);
  window.webContents.send('momemo:native-theme', nativeTheme.shouldUseDarkColors);
});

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
    title: '墨忆 MoMemo',
    ...titlebarTheme(),
    // 标题栏并入应用第一行（墨桥同款 WCO）：原生三键画在 header 右侧，height 与渲染层对齐
    titleBarStyle: 'hidden',
    webPreferences: {
      // electron-vite 对 "type":"module" 工程的 preload 产物是 .mjs（Electron 33 + sandbox:false 支持）——
      // 曾误指 .js 导致文件不存在、preload 从未加载、window.momemo undefined（renderer 全崩）。
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  window.setMenu(null); // 墨桥同款：去掉默认菜单栏
  tray ??= createTray(showWindow, () => app.quit());
  if (process.env.MOMEMO_DEV_URL) {
    void window.loadURL(process.env.MOMEMO_DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  window.on('closed', () => { window = null; });
  // 外链双闸（墨桥手册 E-09，家族安全基线）：全本地内容——新窗口与导航一律阻断。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  // 桥自检（防再犯）：preload 没加载成功时 renderer 会在运行时报 "undefined (reading 'xxx')"
  window.webContents.on('did-finish-load', () => {
    void window?.webContents.executeJavaScript('Boolean(window.momemo)')
      .then(ok => {
        if (!ok) console.error('[momemo] preload 桥未建立：window.momemo 不存在——检查 out/preload/index.mjs 与 webPreferences.preload 路径');
        else if (process.env.MOMEMO_BRIDGE_ASSERT === '1') console.log('[momemo] preload 桥就位（冒烟证据）');
      })
      .catch(() => { /* executeJavaScript 失败说明 renderer 本身已挂，不再叠加噪声 */ });
  });
}

// ── IPC：采集 / 查询 / 统计 ─────────────────────────────────────────

ipcMain.handle('momemo:collect', async () => scheduler.run());
ipcMain.handle('momemo:collect-cancel', async () => { scheduler.cancel(); return { ok: true }; });
ipcMain.handle('momemo:collect-progress', async () => ({ active: scheduler.active(), progress: collectProgress }));

ipcMain.handle('momemo:pending-count', async () => store.pendingCount());

// 源状态（V17 多源总览源卡片）：id/名称/开关/可用性/条数/最近采集时间。probe 逐源异步探测。
const SOURCE_NAMES: Record<string, string> = { workbuddy: 'WorkBuddy', trae: 'Trae', qoder: 'Qoder', mofang: '墨坊' };
ipcMain.handle('momemo:sources-status', async () => {
  const stats = store.stats();
  const latest = store.latestCollectedBySoftware();
  return Promise.all(ALL_COLLECTORS.map(async c => ({
    id: c.id,
    name: SOURCE_NAMES[c.id] ?? c.id,
    enabled: settings.collectSources[c.id as CollectSourceId] === true,
    available: await c.probe().catch(() => false),
    count: stats.bySoftware[c.id] ?? 0,
    lastCollectedAt: latest[c.id] ?? null,
  })));
});

ipcMain.handle('momemo:settings-get', async () => settings);

ipcMain.handle('momemo:settings-set', async (_event, patch: unknown) => {
  const source = (patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}) as Record<string, unknown>;
  const merged = {
    autoCollect: typeof source.autoCollect === 'boolean' ? source.autoCollect : settings.autoCollect,
    collectIntervalMinutes: typeof source.collectIntervalMinutes === 'number'
      ? source.collectIntervalMinutes
      : settings.collectIntervalMinutes,
    // 源开关（V17 多源）：只收合法键的 boolean，其余保持现值（normalize 会兜底）
    collectSources: { ...settings.collectSources },
    // 双写墨库开关：patch 里没给就保持现值——否则每次保存设置都会把它归一化回默认 false
    mokbDualWrite: typeof source.mokbDualWrite === 'boolean' ? source.mokbDualWrite : settings.mokbDualWrite,
  };
  if (source.collectSources && typeof source.collectSources === 'object' && !Array.isArray(source.collectSources)) {
    const patchSources = source.collectSources as Record<string, unknown>;
    for (const id of COLLECT_SOURCE_IDS) {
      if (typeof patchSources[id] === 'boolean') merged.collectSources[id] = patchSources[id] as boolean;
    }
  }
  const normalized = (await import('../core/settings.ts')).normalizeMomemoSettings(merged);
  await writeMomemoSettings(settingsFile, normalized);
  Object.assign(settings, normalized);
  // 调度跟随新设置：停旧周期，autoCollect 开则按新间隔重启
  scheduler.stop();
  if (settings.autoCollect) scheduler.start(settings.collectIntervalMinutes * 60_000);
  return settings;
});

ipcMain.handle('momemo:list', async (_event, query: unknown) => {
  // IPC 边界校验：只透传合法字段，脏类型回落 undefined（=不过滤）
  const source = (query && typeof query === 'object' && !Array.isArray(query) ? query : {}) as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const value = source[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  return store.list({
    project: str('project'),
    software: str('software'),
    timeFrom: str('timeFrom'),
    timeTo: str('timeTo'),
    keyword: str('keyword'),
    includeArchived: source.includeArchived === true,
    limit: typeof source.limit === 'number' && Number.isInteger(source.limit) && source.limit > 0 ? source.limit : undefined,
    offset: typeof source.offset === 'number' && Number.isInteger(source.offset) && source.offset >= 0 ? source.offset : undefined,
  });
});

ipcMain.handle('momemo:stats', async () => ({ ...store.stats(), pending: store.pendingCount() }));

ipcMain.handle('momemo:mcp-discovery', async () => discoverMcpServers());

// 家族 MCP 服务状态：从 registry 发现声明了 MCP 入口的在线产品
ipcMain.handle('momemo:mcp-family-status', async () => {
  const entries = await list({ maxAgeMs: 90_000 }).catch(() => []);
  return entries
    .filter(e => !!e.mcp?.command)
    .map(e => ({
      id: e.id,
      name: e.name,
      online: e.port > 0,
      port: e.port,
      command: e.mcp!.command,
      args: e.mcp!.args ?? [],
      capabilities: e.capabilities ?? [],
    }));
});

// ── IPC：记忆包导出（M3/T3.1）——勾选 ids 优先，否则按项目全量（不含归档）──

ipcMain.handle('momemo:export-pack', async (_event, payload: unknown) => {
  const source = (payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const ids = Array.isArray(source.ids)
    ? source.ids.filter((v): v is string => typeof v === 'string' && !!v.trim())
    : undefined;
  const project = typeof source.project === 'string' && source.project.trim() ? source.project.trim() : undefined;
  return exportMemoryPack(store, dataDir, { ids, project });
});

ipcMain.handle('momemo:exports-list', async () => listExportPacks(dataDir));
// 读取记忆包内容（点击查看用）
ipcMain.handle('momemo:exports-read', async (_event, file: unknown) => {
  if (typeof file !== 'string' || !file.trim()) throw new Error('文件路径必填');
  const raw = await fs.readFile(file.trim(), 'utf8').catch(() => null);
  if (!raw) throw new Error('记忆包文件不存在或不可读');
  return raw;
});

// ── IPC：语义检索（T2.2）——向量召回 + 标量过滤（混合检索）────────────

ipcMain.handle('momemo:search-semantic', async (_event, query: unknown, opts: unknown) => {
  if (typeof query !== 'string' || !query.trim()) throw new Error('查询文本必填');
  const source = (opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {}) as Record<string, unknown>;
  const topk = typeof source.topk === 'number' && Number.isInteger(source.topk) && source.topk > 0 ? source.topk : 30;
  const project = typeof source.project === 'string' && source.project.trim() ? source.project.trim() : undefined;
  const software = typeof source.software === 'string' && source.software.trim() ? source.software.trim() : undefined;
  const includeArchived = source.includeArchived === true;
  const hits = await vector.search(query.trim(), topk).catch(error => {
    console.error('[momemo] 语义检索失败（向量索引不可用）:', error);
    throw error;
  });
  const entries = store.getEntries(hits.map(h => h.id));
  const byId = new Map(entries.map(e => [e.id, e]));
  const filtered = hits.flatMap(h => {
    const e = byId.get(h.id);
    if (!e) return [];
    if (!includeArchived && e.archived) return [];
    if (project && e.project !== project) return [];
    if (software && e.software !== software) return [];
    return [{ id: e.id, score: h.score, entry: e }];
  });
  // 衰减重排（T5.3）：score = similarity × recency × frequency——全入口一致的排序语义
  const meta = store.hitsOf(filtered.map(f => f.id));
  const reranked = rerankHits(filtered, id => {
    const m = meta[id];
    const entry = byId.get(id);
    if (!m || !entry) return undefined;
    return { time: entry.time, hits: m.hits, lastHitAt: m.lastHitAt };
  });
  // 命中计数（frequency 输入；记实际返回的条目）
  await store.incrementHits(reranked.slice(0, 10).map(r => r.id));
  return reranked.map(r => ({
    id: r.id, score: r.score, content: r.entry.content, project: r.entry.project, project_label: r.entry.project_label ?? null,
    software: r.entry.software, time: r.entry.time, confidence: r.entry.confidence, source_path: r.entry.source_path,
  }));
});

// ── IPC：写回（T5.1）——WorkBuddy owner 区块 / 墨坊结构化记忆事务 ──

ipcMain.handle('momemo:writeback', async (_event, payload: unknown) => {
  const ids = Array.isArray(payload)
    ? payload.filter((v): v is string => typeof v === 'string' && !!v.trim())
    : [];
  if (!ids.length) throw new Error('先勾选要写回的条目');
  const entries: MemoryEntry[] = store.getEntries(ids).map(e => normalizeMemoryEntry(e));
  const [workbuddy, mofang] = await Promise.all([
    writebackToWorkbuddy({ entries: entries.filter(e => e.software === 'workbuddy') }),
    writebackToMofang({ entries: entries.filter(e => e.software === 'mofang') }),
  ]);
  return {
    ok: workbuddy.ok && mofang.ok,
    error: [workbuddy.error, mofang.error].filter(Boolean).join('；') || undefined,
    files: [...workbuddy.files, ...mofang.files],
    entryCount: workbuddy.entryCount + mofang.entryCount,
    skipped: [...workbuddy.skipped, ...mofang.skipped],
    backedUp: [...workbuddy.backedUp, ...mofang.backedUp],
  };
});

// ── IPC：冲突仲裁（T5.2）——队列 + 人工裁决 ──────────────────────────

ipcMain.handle('momemo:conflicts-list', async () => store.listConflicts('pending'));

ipcMain.handle('momemo:conflicts-resolve', async (_event, payload: unknown) => {
  const source = (payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const id = typeof source.id === 'string' ? source.id : '';
  const action = source.action === 'merged' || source.action === 'discarded' ? source.action : null;
  if (!id || !action) throw new Error('id 与 action（merged/discarded）必填');
  return { resolved: await store.resolveConflict(id, action) };
});

// ── IPC：技能分区（M4）——源库扫描 + workbuddy 目标三态 + 安装/卸载 ──

function skillTarget(value: unknown): 'workbuddy' | 'mofang' {
  if (value === undefined) return 'workbuddy';
  if (value === 'workbuddy' || value === 'mofang') return value;
  throw new Error('技能目标必须是 workbuddy 或 mofang');
}

const installedSkillsFile = path.join(dataDir, 'installed-skills.json');

async function skillsWithStates(targetValue?: unknown): Promise<unknown> {
  const target = skillTarget(targetValue);
  const packs = await scanSkillLibrary();
  return syncSkillStates(packs, target, undefined, installedSkillsFile);
}

ipcMain.handle('momemo:skills-list', async (_event, target?: unknown) => skillsWithStates(target));

ipcMain.handle('momemo:skills-install', async (_event, id: unknown, targetValue?: unknown) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('技能 id 非法');
  const target = skillTarget(targetValue);
  const packs = await scanSkillLibrary();
  const pack = packs.find(p => p.id === id.trim());
  if (!pack) throw new Error(`源库中找不到技能: ${id}`);
  await installSkill(pack, target, undefined, installedSkillsFile);
  return skillsWithStates(target);
});

ipcMain.handle('momemo:skills-uninstall', async (_event, id: unknown, targetValue?: unknown) => {
  if (typeof id !== 'string' || !id.trim()) throw new Error('技能 id 非法');
  const target = skillTarget(targetValue);
  const pack = (await scanSkillLibrary()).find(p => p.id === id.trim());
  if (!pack) throw new Error(`源库中找不到技能: ${id}`);
  await uninstallSkill(id.trim(), target, undefined, installedSkillsFile, pack);
  return skillsWithStates(target);
});

// ── IPC：墨库模块集成——检测墨库是否在线，在线直接返回嵌入 URL；不在线提示用户先启动墨库。
// 不自动 spawn 子进程——用户可能已在别处启动墨库，也可能不想启动。
ipcMain.handle('momemo:kb-embed', async () => {
  // 先检测 registry：墨库在线且端口 > 0 → 直接返回
  try {
    const entries = await list({ maxAgeMs: 90_000 });
    const mokb = entries.find((e: CapabilityManifest) => e.id === 'mokb');
    if (mokb && mokb.port > 0) {
      const tokenFile = path.join(productDir('mokb'), 'token');
      const token = fsSync.existsSync(tokenFile) ? fsSync.readFileSync(tokenFile, 'utf8').trim() : '';
      if (token) {
        try {
          const res = await fetch(`http://127.0.0.1:${mokb.port}/api/stats`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
          if (res.ok) return { ok: true, url: `http://127.0.0.1:${mokb.port}/`, token };
        } catch { /* 端口可达但 stats 失败——继续走 ensureMokbService */ }
      }
    }
  } catch { /* registry 读不到 */ }
  // 墨库不在线：返回提示，不自动启动
  return { ok: false, error: '墨库未运行——请先启动墨库，再回到墨忆点击「打开墨库」' };
});

// ── registry 互见 ────────────────────────────────────────────────────

// registry 真源纪律：端口只能来自真实 listen 的结果。方案 A 已开只读检索端点，
// 服务启动时写真实端口 + 能力列表；服务启动失败仍登记 0 + 空能力，MCP 退到本地只读快照。
function buildManifest() {
  return defineCapability({
    id: 'momemo',
    name: '墨忆 MoMemo',
    version: app.getVersion(),
    // 服务没起来就诚实登记 0 + 空能力——MCP 会退到本地只读快照，不会连一个假端口。
    port: serviceHandle?.port ?? 0,
    capabilities: serviceHandle ? ['memory-search', 'memory-stats'] : [],
    dataDir,
    // Electron 主进程不能当 node 用：声明 node + 绝对脚本，由网关解析成兼容 Node。
    mcp: {
      command: process.env.MOFAMILY_MCP_NODE || 'node',
      args: ['--experimental-strip-types', path.join(__dirname, '..', 'mcp', 'server.ts')],
    },
  });
}

let registryInstanceId = '';
let registryRegistration: Promise<unknown> | null = null;
app.whenReady().then(async () => {
  try {
    const token = await ensureMomemoToken(dataDir);
    serviceHandle = await startMomemoService({
      store, vector, dataDir, port: 31310, token,
    });
    console.log(`[momemo] 只读检索服务就绪：127.0.0.1:${serviceHandle.port}`);
  } catch (error) {
    serviceHandle = null;
    console.error('[momemo] 只读检索服务启动失败——MCP 将退到本地只读快照:', (error as Error).message);
  }
  const manifest = buildManifest();
  registryRegistration = register(manifest).then(result => {
    registryInstanceId = result.manifest?.instanceId ?? '';
  }).catch(error => {
    console.error('[momemo] registry 注册失败:', (error as Error).message);
  });
  heartbeatTimer = setInterval(() => {
    if (!registryInstanceId || heartbeatPending) return;
    heartbeatPending = heartbeat('momemo', { instanceId: registryInstanceId })
      .catch(() => {})
      .finally(() => { heartbeatPending = null; });
  }, 30_000);
  heartbeatTimer.unref();
  createWindow();
  // 窗口先就位，再后台验证真实 zvec 建表/打开；原生依赖故障只记明确错误，不裸崩。
  void smokeVectorIndex();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function waitFor<T>(pending: Promise<T> | null | undefined, timeoutMs = 1500): Promise<T | undefined> {
  if (!pending) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    void pending.then(value => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}

let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
function shutdown(): Promise<void> {
  if (shuttingDown) return shutdownPromise ?? Promise.resolve();
  shuttingDown = true;
  const watchdog = setTimeout(() => app.exit(0), 8000);
  watchdog.unref();
  shutdownPromise = (async () => {
    try {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      await waitFor(heartbeatPending);
      scheduler.stop();
      scheduler.cancel();
      if (serviceHandle) {
        try { await serviceHandle.close(); } catch (error) { console.error('[momemo] 检索服务关闭失败:', (error as Error).message); }
        serviceHandle = null;
      }
      // 先让在途采集完成最后一批持久化，再关闭 sql.js；有界等待避免退出卡死。
      await waitFor(scheduler.idle(), 3000);
      stopMokbService(); // 仅停止本进程 spawn 的 Node 服务，不触碰用户 Electron。
      await waitFor(registryRegistration);
      if (registryInstanceId) await waitFor(unregister('momemo', { instanceId: registryInstanceId }));
    } catch (error) {
      console.error('[momemo] registry 注销失败:', (error as Error).message);
    } finally {
      clearTimeout(watchdog);
      try { store.close(); } catch (error) { console.error('[momemo] 数据库关闭失败:', (error as Error).message); }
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

// ── E1 embedding 冒烟（onnxruntime-node 在 Electron main 的加载与推理）────────
// 后台跑不阻塞窗口；失败仅影响语义检索（标量检索/记忆树/导出不受影响）。
void (async () => {
  try {
    const vec = await embedText('冒烟：墨忆本地 embedding 接入验证');
    if (vec.length !== EMBED_DIMENSION) throw new Error(`维度异常: ${vec.length}（期望 ${EMBED_DIMENSION}）`);
    console.log(`[momemo] embedding 冒烟通过（bge-small-zh-v1.5 q8 · ${EMBED_DIMENSION} 维 · 范数 ${Math.sqrt(vec.reduce((s, v) => s + v * v, 0)).toFixed(4)}）`);
  } catch (error) {
    console.error('[momemo] embedding 冒烟失败——语义检索不可用（标量检索不受影响）:', (error as Error).message);
  }
})();

void window;
void store;
