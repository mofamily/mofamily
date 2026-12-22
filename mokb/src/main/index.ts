// 墨库 MoKB Electron 主进程：窗口 + IPC + registry 互见 + DuckDB ABI 冒烟（V4）。
// 业务逻辑全在 src/core 与 src/service（scanner/chunks/kb-store/zg/scanAndAttribute），
// main 只做窗口与 IPC 桥——家族同款分层。V17 多源：扫描源由 kb-settings.json 驱动（可配置）。

import { app, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, shell } from 'electron';
import fsSync from 'node:fs';
import path from 'node:path';
import { defineCapability, register, heartbeat, unregister, list, productDir, newToken, atomicWrite, familyStatus } from '@mofamily/kernel';
import { KbStore } from '../core/kb-store.ts';
import { zgQueryAll, zgIndexAll } from '../core/zg.ts';
import { assembleAnswer } from '../core/answer.ts';
import { graphQuery, graphAll, loadDuckpgq } from '../core/graph.ts';
import { memoSearch } from '../core/memo-bridge.ts';
import { hybridSearch } from '../core/hybrid-search.ts';
import { getVectorIndex, vectorStatus } from '../core/vector-runtime.ts';
import { gitHistoryOfDoc } from '../core/git-history.ts';
import { commitBatch, ensureRepo, isManagedDir, repoStatus } from '../core/managed-repo.ts';
import { scanAndAttribute, treeOf, resetSourceData, zgSourcesOf, pathWithin, type ScanProgress } from '../service/routes.ts';
import { startService, type ServiceHandle } from '../service/server.ts';
import { loadSettings, saveSettings as persistSettings, deleteSource as removeSource, type SettingsMode } from '../core/settings-io.ts';
import { kbSettingsFile, type KbSettings } from '../core/kb-settings.ts';
import { createSerialQueue } from '../core/serialize.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;
let registrationPending: Promise<void> | null = null;
let registryInstanceId = '';
let httpHandle: ServiceHandle | null = null;
let httpPort = 0;

// 单实例锁（V19 数据事故根因修复）：kb.db 是 sql.js 整库快照落盘，两个实例并发写会
// 用旧内存快照互相覆盖（新扫描/操作历史被回滚清零）。第二实例直接退出并唤起已有窗口。
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
} else {
  app.on('second-instance', () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });
}

// kb.db 单例 + 设置（V19 入库：settings 表，json 一次性导入兜底）。
// 若墨忆已持有 kb.db 并启动 HTTP service，本进程进入远程壳模式，绝不抢数据库锁。
const dataDir = productDir('mokb');
const settingsFile = kbSettingsFile(dataDir);
let remoteEndpoint: { port: number; token: string } | null = null;

/** 探测 registry 中可复用的墨库 HTTP service（墨忆拉起或另一实例持有 kb.db 时返回端点）。 */
async function probeRemoteService(): Promise<{ port: number; token: string } | null> {
  try {
    const entries = await list({ maxAgeMs: 90_000 });
    const existing = entries.find(entry => entry.id === 'mokb' && entry.port > 0 && entry.dataDir);
    if (!existing) return null;
    const tokenFile = path.join(existing.dataDir, 'token');
    const token = fsSync.readFileSync(tokenFile, 'utf8').trim();
    if (!token) return null;
    const response = await fetch(`http://127.0.0.1:${existing.port}/api/stats`, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2500),
    });
    return response.ok ? { port: existing.port, token } : null;
  } catch { /* registry/token/探测失败 = 没有可复用服务 */ }
  return null;
}

remoteEndpoint = await probeRemoteService();
ipcMain.on('mokb:remote-info', event => { event.returnValue = remoteEndpoint; });
let store!: KbStore;
let settings!: KbSettings;
if (!remoteEndpoint) {
  try {
    store = await KbStore.open(path.join(dataDir, 'kb.db'));
    settings = await loadSettings(store, settingsFile);
  } catch (error) {
    // 首次探测时对方可能正忙（如扫描中）未应答，实际持有数据库锁——复查一次远程壳，
    // 复查仍失败才报错退出。绝不在持锁进程存活时强行打开（整库快照模型下必然互相覆盖）。
    remoteEndpoint = await probeRemoteService();
    if (remoteEndpoint) {
      console.log('[mokb] 本地 kb.db 被占用，回退远程壳模式：', (error as Error).message);
    } else {
      dialog.showErrorBox('墨库启动失败', `本地 kb.db 打开失败，且未发现可复用的墨库服务：\n${(error as Error).message}`);
      app.exit(1);
      throw error; // 终止模块后续执行（窗口/IPC 均依赖 store，不能带 undefined 继续跑）
    }
  }
}

function broadcast(channel: string, payload?: unknown): void {
  if (!window || window.isDestroyed()) return;
  window.webContents.send(channel, payload);
}

function pushScanProgress(p: ScanProgress): void {
  const now = Date.now();
  if (p.phase !== 'done' && now - lastProgressPushAt < 200) return;
  lastProgressPushAt = now;
  broadcast('mokb:scan-progress', p);
}

type SettingsUpdater = KbSettings | ((current: KbSettings) => KbSettings);

async function saveSettings(next: SettingsUpdater): Promise<KbSettings> {
  return serializeSettings(async () => {
    const resolved = typeof next === 'function' ? next(settings) : next;
    settings = await persistSettings(store, resolved);
    broadcast('mokb:settings-changed');
    return settings;
  });
}

async function deleteSource(prefix: string, mode: SettingsMode): Promise<KbSettings> {
  return serializeSettings(async () => {
    settings = await removeSource(store, settings, prefix, mode);
    broadcast('mokb:settings-changed');
    return settings;
  });
}

// IPC/HTTP 的设置读改写串行化：两个并发 settings-set/source-delete 不得基于
// 同一份旧 settings 整份覆盖（后完成者会抹掉先完成者的源变更）。
let settingsQueue = createSerialQueue();
function serializeSettings<T>(work: () => Promise<T>): Promise<T> {
  return settingsQueue(work);
}

// ── WCO 标题栏主题（手册 T-04：渲染层主导的主题，启动时向主进程同步一次 + 切换时同步）──
const WCO_LIGHT = { color: '#FFFFFF', symbolColor: '#65716C' };
const WCO_DARK = { color: '#1C211E', symbolColor: '#A7B0AA' };
function applyWcoTheme(dark: boolean): void {
  try {
    // setTitleBarOverlay 仅 Windows（WCO 生效）支持——其他平台静默跳过
    window?.setTitleBarOverlay(dark ? WCO_DARK : WCO_LIGHT);
  } catch { /* 非 WCO 宿主静默 */ }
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
    title: '墨库 MoKB',
    backgroundColor: dark ? '#141816' : '#F3F5F2',
    // 标题栏并入应用第一行（家族同款 WCO）——初始色按系统主题，renderer 启动后经 set-theme 校正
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
  // 外链双闸（手册 E-09）：墨库全量本地内容——新窗口与导航一律阻断。
  // 打开源文件走 shell.openPath（open-doc IPC 已做源内越界校验），不经过页面导航。
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  tray ??= createTray(showWindow, () => app.quit());
  if (remoteEndpoint) {
    // 同源加载远程 service 的 UI，避免 file:// → http 的 CORS 放宽；token 由 preload 注入。
    void window.loadURL(`http://127.0.0.1:${remoteEndpoint.port}/`);
  } else if (process.env.MOKB_DEV_URL) {
    void window.loadURL(process.env.MOKB_DEV_URL);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  window.on('closed', () => { window = null; });
  window.webContents.on('did-finish-load', () => {
    void window?.webContents.executeJavaScript('Boolean(window.mokb)')
      .then(ok => {
        if (!ok) console.error('[mokb] preload 桥未建立：window.mokb 不存在——检查 out/preload/index.mjs 与 webPreferences.preload 路径');
        else if (process.env.MOKB_BRIDGE_ASSERT === '1') console.log('[mokb] preload 桥就位（冒烟证据）');
      })
      .catch(() => { /* executeJavaScript 失败说明 renderer 本身已挂 */ });
  });
}

function handleLocal(channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void {
  if (!remoteEndpoint) ipcMain.handle(channel, listener);
}

// ── IPC：扫描 / 检索 / 时间线 / 统计 / 打开文件（V17 多源 + 配置化）──

// 扫描互斥 + 硬中断（手册 S-20）：同一时刻只允许一个扫描；停止 = AbortController 掐断
// （文件循环标志位 + zg 子进程 kill），被中止的扫描不算完整结论（结果带 aborted 标记）。
let scanAbort: AbortController | null = null;
let lastProgressPushAt = 0;

function beginScan(): AbortController | null {
  if (scanAbort) return null;
  scanAbort = new AbortController();
  return scanAbort;
}

function endScan(controller: AbortController): void {
  if (scanAbort === controller) scanAbort = null;
  // 外部 HTTP 扫描结束后，源卡的 loading/树/统计也需要收尾。
  broadcast('mokb:scan-finished');
}

handleLocal('mokb:scan', async (_event, prefixes: unknown, mode?: unknown) => {
  // prefixes（V19 源卡单源扫描）：prefix 数组——只扫指定源；缺省 = 全部启用源
  const scanPrefixes = Array.isArray(prefixes) ? prefixes.filter((v): v is string => typeof v === 'string') : undefined;
  const controller = beginScan();
  if (!controller) throw new Error('已有扫描在进行——请先停止或等待完成');
  try {
    return await scanAndAttribute(store, settings.sources, settings.chunking, scanPrefixes, {
      mode: mode === 'full' ? 'full' : 'incremental',
      signal: controller.signal,
      // 进度推送（U-18 动态感知）：scanAndAttribute 内 300ms 节流，这里再按窗口兜底节流推送
      onProgress: pushScanProgress,
    });
  } finally {
    endScan(controller);
  }
});

handleLocal('mokb:scan-stop', async () => {
  scanAbort?.abort();
  return { ok: true };
});

// 三态主题同步（T-04）：渲染层主导三态（system/light/dark），主进程 nativeTheme 跟随
ipcMain.handle('mokb:set-theme', async (_event, choice: unknown) => {
  if (choice !== 'system' && choice !== 'light' && choice !== 'dark') throw new Error('非法主题选择');
  nativeTheme.themeSource = choice;
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  return { ok: true };
});
nativeTheme.on('updated', () => {
  applyWcoTheme(nativeTheme.shouldUseDarkColors);
  try { window?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#141816' : '#F3F5F2'); } catch { /* 平台不支持静默 */ }
  window?.webContents.send('mokb:native-theme', nativeTheme.shouldUseDarkColors);
});

// 远程壳的扫描进度由 HTTP 轮询获取；不在此注册本地 scan IPC（store 未打开）。

handleLocal('mokb:search', async (_event, query: unknown, limit: unknown, prefixes: unknown) => {
  if (typeof query !== 'string' || !query.trim()) throw new Error('查询文本必填');
  const topk = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : 7;
  // 源过滤（V19）：prefixes 为 prefix 数组；缺省 = 全部启用源
  const active = settings.sources.filter(s => s.enabled);
  const scoped = Array.isArray(prefixes) && prefixes.length
    ? active.filter(s => (prefixes as unknown[]).includes(s.prefix))
    : active;
  // V22：混合检索（zvec 跨源向量 + zg 关键词 → RRF 合并）；向量路不可用时如实降级
  const search = await hybridSearch({
    query: query.trim(),
    topk,
    sources: scoped.map(s => s.type === 'file'
      ? { root: path.dirname(s.root), prefix: s.prefix, enabled: true, fileRel: path.basename(s.root) }
      : { root: s.root, prefix: s.prefix, enabled: true }),
    index: getVectorIndex(store),
    store,
    prefixes: scoped.map(s => s.prefix),
  });
  // 四段式答案组装（T2.1）：检索命中 + kb.db 关系/时间线
  const answer = assembleAnswer(store, query.trim(), search.hits);
  await store.recordOp('search', `「${query.trim()}」命中 ${answer.latest.length} 段${search.degraded ? `（降级：${search.note}）` : ''}`);
  return { ...answer, search: { degraded: search.degraded, note: search.note, vectorHits: search.vectorHits, keywordHits: search.keywordHits } };
});

handleLocal('mokb:timeline', async (_event, docPath: unknown) => {
  // docPath 可选（V18）：缺省 → 全局变更流（跨文档按时间统一排序）
  const p = typeof docPath === 'string' ? docPath.trim() : '';
  return p ? store.timelineOfDoc(p) : store.timelineAll(200);
});

handleLocal('mokb:timeline-page', async (_event, offset: unknown, limit: unknown, docPath: unknown) => {
  // 全局变更流滚动分页（V19）：历史全在库
  const o = typeof offset === 'number' && offset >= 0 ? Math.floor(offset) : 0;
  const l = typeof limit === 'number' && limit >= 1 ? Math.min(200, Math.floor(limit)) : 50;
  const p = typeof docPath === 'string' && docPath.trim() ? docPath.trim() : undefined;
  return store.timelinePage(o, l, p);
});

handleLocal('mokb:tree', async () => treeOf(store, settings.sources));

handleLocal('mokb:ops', async (_event, limit: unknown) => {
  const l = typeof limit === 'number' && limit >= 1 ? Math.min(200, Math.floor(limit)) : 50;
  return store.listOps(l);
});

handleLocal('mokb:source-reset', async (_event, prefix: unknown) => {
  // prefix='' 合法（默认源）——只拒绝未传
  if (typeof prefix !== 'string') throw new Error('prefix 必传');
  return resetSourceData(store, settings.sources, prefix.trim());
});

ipcMain.handle('mokb:pick-path', async (_event, kind: unknown) => {
  // 系统选路径弹窗（V19 第四轮）：dir=openDirectory / file=openFile（可读文本过滤器）
  if (kind !== 'dir' && kind !== 'file') throw new Error('kind 必填 dir|file');
  const options = kind === 'dir'
    ? { title: '选择扫描目录', properties: ['openDirectory' as const] }
    : {
        title: '选择可读文本文件',
        properties: ['openFile' as const],
        filters: [
          { name: '可读文本', extensions: ['md', 'txt', 'json', 'yaml', 'yml', 'py', 'js', 'ts', 'java', 'go', 'rs', 'c', 'cpp', 'cs', 'csv', 'xml', 'html', 'css', 'sql', 'sh', 'toml', 'ini', 'log'] },
          { name: '全部文件', extensions: ['*'] },
        ],
      };
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  return { path: result.canceled ? '' : result.filePaths[0] ?? '' };
});

handleLocal('mokb:docs', async () => store.docsList());

// V21：git 版本历史（独立轨道——不是墨库变更史；变更史走 mokb:timeline）
handleLocal('mokb:git-history', async (_event, docPath: unknown) => {
  if (typeof docPath !== 'string' || !docPath.trim()) throw new Error('docPath 必填');
  return gitHistoryOfDoc(store, docPath.trim());
});

// V22：近似重复族（向量识别）+ 向量运行时状态（原生模块/ABI/集合规模）
handleLocal('mokb:near-duplicates', async (_event, limit: unknown) => {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  return { groups: store.nearGroups(n) };
});

handleLocal('mokb:vector-status', async () => vectorStatus(store));

// V21：受管目录（墨库自己管的落库目录——只有这些目录才建仓与版本提交；外部目录一律只读）
handleLocal('mokb:managed-dirs', async (_event, dirs: unknown) => {
  if (Array.isArray(dirs)) {
    const list = dirs.filter((v): v is string => typeof v === 'string');
    await store.setManagedDirs(list);
    await store.recordOp('config', `受管目录更新：${list.length ? list.join('、') : '（清空）'}`);
  }
  return { managedDirs: store.managedDirs() };
});

handleLocal('mokb:managed-repo-status', async (_event, dir: unknown) => {
  const dirs = store.managedDirs();
  const target = typeof dir === 'string' ? dir.trim() : '';
  if (!target) {
    const repos = [];
    for (const d of dirs) repos.push(await repoStatus(d, dirs));
    return { managedDirs: dirs, repos };
  }
  return repoStatus(target, dirs);
});

handleLocal('mokb:managed-repo-commit', async (_event, dir: unknown, message: unknown) => {
  const dirs = store.managedDirs();
  const target = typeof dir === 'string' ? dir.trim() : '';
  if (!target) throw new Error('dir 必填');
  if (!isManagedDir(target, dirs)) throw new Error('该目录不是受管目录——墨库不写入外部目录');
  await ensureRepo(target);
  const msg = typeof message === 'string' && message.trim() ? message.trim() : '墨库入库：手动打标版本';
  const result = await commitBatch(target, msg);
  await store.recordOp('config', `版本提交：${target} → ${result.ok ? (result.sha ? result.sha.slice(0, 7) : '无变更') : '失败'}${result.reason ? `（${result.reason}）` : ''}`);
  return result;
});

handleLocal('mokb:doc-chunks', async (_event, docPath: unknown) => {
  if (typeof docPath !== 'string' || !docPath.trim()) throw new Error('docPath 必填');
  return store.chunksOfDoc(docPath.trim());
});

handleLocal('mokb:graph', async (_event, docPath: unknown) => {
  if (typeof docPath !== 'string' || !docPath.trim()) throw new Error('docPath 必填');
  // 以文档为中心的两跳子图（T4.2 DuckPGQ 主路径 + BFS 降级，engine 如实标记）——V17 起为下钻态
  return graphQuery(store, `doc:${docPath.trim()}`, 2);
});

handleLocal('mokb:graph-all', async () => graphAll(store));

handleLocal('mokb:graph-stats', async () => store.graphStats());

handleLocal('mokb:projects', async () => {
  // T4.4 项目视图数据：docsList 按项目聚合（多源后 prefix 源即项目分组）
  const docs = store.docsList();
  const byProject = new Map<string, Array<{ doc_path: string; chunks: number; updated_at: string }>>();
  for (const d of docs) {
    const list = byProject.get(d.project) ?? [];
    list.push({ doc_path: d.doc_path, chunks: d.chunks, updated_at: d.updated_at });
    byProject.set(d.project, list);
  }
  return [...byProject.entries()].map(([project, items]) => ({ project, docs: items.length, chunks: items.reduce((s, i) => s + i.chunks, 0), items: items.sort((a, b) => b.updated_at.localeCompare(a.updated_at)) }));
});

handleLocal('mokb:reindex', async () => {
  const active = settings.sources.filter(s => s.enabled);
  // 单文件源必须映射成父目录 + fileRel（zg 子进程 cwd 必须是目录）
  const results = await zgIndexAll(zgSourcesOf(active));
  return { output: results.map(r => `${r.source}: ${r.ok ? 'ok' : `失败 ${r.error ?? ''}`}`) };
});

handleLocal('mokb:stats', async () => store.stats());

// 设置 + 删除源三选 + 系统通知（V19）
handleLocal('mokb:settings-get', async () => settings);

handleLocal('mokb:settings-set', async (_event, incoming: unknown) => {
  const raw = (incoming ?? {}) as { sources?: unknown; chunking?: unknown; notifyEnabled?: unknown };
  await saveSettings(current => ({
    sources: (raw.sources ?? current.sources) as KbSettings['sources'],
    chunking: (raw.chunking ?? current.chunking) as KbSettings['chunking'],
    notifyEnabled: (raw.notifyEnabled ?? current.notifyEnabled) as boolean,
  }));
  await store.recordOp('config', '更新墨库配置（源/分片参数/通知）');
  return settings;
});

// agent 标注状态卡（2026-12-08 用户定案：无手拨开关——实时探测墨坊在线状态，
// 只打健康端点不发模型请求；渲染层设置抽屉打开时 10s 轮询）
handleLocal('mokb:agent-status', async () => {
  const status = (await familyStatus(['mofang']))[0];
  return { online: status?.online ?? false, detail: status?.detail ?? '探测失败' };
});

handleLocal('mokb:source-delete', async (_event, prefix: unknown, mode: unknown) => {
  // prefix='' 合法（默认源无前缀）——只拒绝未传
  if (typeof prefix !== 'string') throw new Error('prefix 必传');
  const m: SettingsMode = mode === 'purge' || mode === 'keep-data' ? mode : 'disable';
  settings = await deleteSource(prefix.trim(), m);
  await store.recordOp('source', `删除源「${prefix.trim() || '(默认源)'}」（${m}）`);
  return settings;
});

// 系统通知（V19）：扫描完成/检索完成等——Electron main 进程 Notification；不支持的宿主静默跳过（页内 toast 兜底）
ipcMain.handle('mokb:notify', async (_event, title: unknown, body: unknown) => {
  if (typeof title !== 'string' || !title) return { ok: false };
  try {
    if (!Notification.isSupported()) return { ok: false, error: '宿主不支持系统通知' };
    new Notification({ title, body: typeof body === 'string' ? body : '', silent: false }).show();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
});

// 联合检索（T5.2）：记忆门面——只读桥接墨忆 memory.db（未安装返回空数组）
handleLocal('mokb:memo-search', async (_event, keyword: unknown, limit: unknown) => {
  if (typeof keyword !== 'string' || !keyword.trim()) return [];
  const topk = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 10;
  return memoSearch(keyword, topk);
});

handleLocal('mokb:open-doc', async (_event, docPath: unknown) => {
  if (typeof docPath !== 'string' || !docPath.trim()) throw new Error('docPath 必填');
  // 越界防护（V17 多源 + V19 单文件源）：按 prefix 找所属源；file 源只允许打开源文件本身
  const explicit = settings.sources
    .filter(s => s.prefix !== '' && docPath.startsWith(`${s.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  const source = explicit ?? settings.sources.find(s => s.prefix === '');
  if (!source) throw new Error('文档不属于任何已配置扫描源');
  const rel = source.prefix ? docPath.slice(source.prefix.length + 1) : docPath;
  const resolved = source.type === 'file' ? source.root : path.resolve(source.root, rel);
  if (!pathWithin(source.root, resolved)) throw new Error('路径越界（只允许扫描源内文件）');
  const result = await shell.openPath(resolved);
  return { ok: !result, error: result || undefined };
});

// 打开源目录（真机反馈 2026-12-04）：资源管理器打开源 root——shell.openPath 同款打开文件 API
ipcMain.handle('mokb:open-source-dir', async (_event, prefix: unknown) => {
  if (typeof prefix !== 'string') throw new Error('prefix 必传');
  const source = settings.sources.find(s => s.prefix === prefix.trim());
  if (!source) throw new Error('源不存在');
  const result = await shell.openPath(source.root);
  return { ok: !result, error: result || undefined };
});

// ── registry 互见 ────────────────────────────────────────────────────

const manifest = defineCapability({
  id: 'mokb',
  name: '墨库 MoKB',
  version: app.getVersion(),
  port: 0,
  capabilities: ['kb-search', 'kb-timeline', 'kb-graph'],
  dataDir,
  // Electron 主进程不能当 node 用：声明 node + 绝对脚本，由网关解析成兼容 Node。
  mcp: {
    command: process.env.MOFAMILY_MCP_NODE || 'node',
    args: ['--experimental-strip-types', path.join(__dirname, '..', 'mcp', 'server.ts')],
  },
});

/** 独立窗口也托管 HTTP API：墨渠等家族产品不必依赖墨忆内嵌即可自动注册扫描源。 */
async function startEmbeddedHttp(): Promise<number> {
  const tokenFile = path.join(dataDir, 'token');
  fsSync.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let token = fsSync.existsSync(tokenFile) ? fsSync.readFileSync(tokenFile, 'utf8').trim() : '';
  if (!token) {
    token = newToken();
    await atomicWrite(tokenFile, token, { mode: 0o600 });
  }
  fsSync.chmodSync(tokenFile, 0o600);
  const basePort = Number(process.env.MOKB_SERVICE_PORT || 31320);
  let lastError: unknown = null;
  for (let port = basePort; port < basePort + 20; port++) {
    try {
      httpHandle = await startService({
        store, settingsFile, port, token,
        staticRoot: path.join(app.getAppPath(), 'out', 'renderer'),
        state: {
          getSettings: () => settings,
          saveSettings: next => saveSettings(next),
          deleteSource: (prefix, mode) => deleteSource(prefix, mode),
          beginScan, endScan,
          onScanProgress: pushScanProgress,
          abortScan: () => { const active = scanAbort !== null; scanAbort?.abort(); return active; },
          scanActive: () => scanAbort !== null,
        },
      });
      httpPort = httpHandle.port;
      manifest.port = httpPort;
      console.log(`[mokb] 家族 HTTP 服务就绪 http://127.0.0.1:${httpPort}/`);
      return httpPort;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('31320-31339 端口均不可用');
}

/** 旧 registry 分片可能尚未过 TTL：PID 已死则允许新实例覆盖，避免重启后 90s 假离线。 */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

app.whenReady().then(() => {
  if (remoteEndpoint) {
    // 远程壳不注册自己、不心跳、不摘别人的 registry 分片。
    createWindow();
    app.on('activate', showWindow);
    return;
  }
  registrationPending = (async () => {
    try {
      // 已有独立 service（通常由墨忆拉起）持有数据库锁时，本窗口其实打不开 store；
      // 能走到这里说明当前进程就是属主。先起 HTTP，再以真实端口注册。
      await startEmbeddedHttp();
      const entries = await list({ maxAgeMs: 90_000 });
      const existing = entries.find(entry => entry.id === 'mokb' && entry.port > 0);
      if (existing && existing.pid && existing.pid !== process.pid && processAlive(existing.pid)) {
        // 已有另一个活跃墨库实例：不覆盖它的 registry 分片，也不启动心跳/摘除。
        manifest.port = 0;
        httpPort = 0;
        await httpHandle?.close();
        httpHandle = null;
        return;
      }
      const result = await register(manifest);
      registryInstanceId = result.manifest?.instanceId ?? '';
    } catch (error) {
      console.error('[mokb] HTTP/registry 启动失败（IPC 功能不受影响）:', (error as Error).message);
      manifest.port = 0;
    }
  })();
  heartbeatTimer = setInterval(() => {
    if (!registryInstanceId || heartbeatPending) return;
    heartbeatPending = heartbeat('mokb', { instanceId: registryInstanceId })
      .catch(() => {})
      .finally(() => { heartbeatPending = null; });
  }, 30_000);
  heartbeatTimer.unref();
  createWindow();
  app.on('activate', showWindow);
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
      scanAbort?.abort();
      await waitFor(registrationPending);
      if (httpHandle) await waitFor(httpHandle.close(), 3000);
      httpHandle = null;
      await waitFor(heartbeatPending);
      if (registryInstanceId) await waitFor(unregister('mokb', { instanceId: registryInstanceId }));
    } catch (error) {
      console.error('[mokb] 退出清理失败:', (error as Error).message);
    } finally {
      clearTimeout(watchdog);
      try { if (store) store.close(); } catch (error) { console.error('[mokb] 数据库关闭失败:', (error as Error).message); }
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

// ── V4 DuckDB ABI 冒烟（启动即验证 onnxruntime 同款关注点：原生模块在 Electron main 的加载）──
// 失败仅影响 M4 图谱（检索/时间线不受影响——检索走 zg，时间线走 SQLite）。
void (async () => {
  try {
    const { DuckDBInstance } = await import('@duckdb/node-api');
    const db = await DuckDBInstance.create(':memory:');
    const conn = await db.connect();
    await loadDuckpgq(conn);
    const r = await conn.runAndReadAll('SELECT version() AS v');
    const v = String(r.getRowObjects()[0]?.v ?? '?');
    console.log(`[mokb] DuckDB ABI 冒烟通过（${v} + duckpgq 已加载——图谱查询可用）`);
  } catch (error) {
    console.error('[mokb] DuckDB ABI 冒烟失败——图谱查询降级独立 Node 子进程（检索/时间线不受影响）:', (error as Error).message);
  }
})();
