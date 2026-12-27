// 墨镜 MoLens 主进程：窗口 + IPC + 自动采集 + 账本端点 + registry 互见。
// 采集/账本在 main 进程内跑（家族决定：不 fork service——账本是轻量旁路，多一层进程只会多一处故障面）。

import { app, BrowserWindow, ipcMain, nativeTheme, dialog } from 'electron';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { defineCapability, register, heartbeat, unregister, productDir, atomicWrite } from '@mofamily/kernel';
import { Ledger } from '../core/ledger.ts';
import { ingestInbound, inboundDirOf, type IngestResult } from '../core/ingest.ts';
import { ingestMofang, locateMofangDataDir, type MofangIngestResult } from '../core/sources/mofang.ts';
import { ingestDsh, locateDshDir, type DshIngestResult } from '../core/sources/dsh.ts';
import { ingestCustomSources, type CustomIngestResult } from '../core/sources/custom.ts';
import { ADAPTERS, probeAdapters, type AdapterResult } from '../core/sources/adapters/index.ts';
import { writeCursorState } from '../core/sources/adapters/state.ts';
import type { CallEvent } from '@mofamily/kernel';
import { homeOf, appDataOf } from '../core/sources/env-paths.ts';
import { loadSettings, saveSettings, clampRetentionDays, clampPricingMode, clampSourceNavLayout, clampPriceUnit, clampTimePrecision, clampIngestInterval, clampCloseBehavior, clampUiScale, RETENTION_DEFAULT, RETENTION_MIN, RETENTION_MAX } from '../core/settings.ts';
import { findDefaultRule, type PriceRule } from '../core/pricing.ts';
import { mergePricing, defaultPricingDoc } from '../core/default-pricing.ts';
import { validateTemplate, exportTemplate, previewImport, type ImportStrategy, type PricingTemplateV1 } from '../core/pricing-template.ts';
import { pruneEvents, pruneInboundFiles, planInboundCleanup, cleanupCutoff, type CleanupResult } from '../core/cleanup.ts';
import { startLedgerEndpoints, ensureToken, type EndpointHandle } from '../core/endpoints.ts';
import type { EventFilter, SummaryOptions, CreditSnapshotInput, CreditEventInput } from '../core/ledger.ts';
import { loadPricing, savePricing, type PricingDoc } from '../core/pricing.ts';
import { loadSourceDoc, saveSourceDoc, discoverLocalSources, discoverLocalSourcesDetailed, listSources, type SourceDoc } from '../core/sources/registry.ts';
import { loadNotifications, saveNotifications, upsertNotification, markRead, unreadCount, type AppNotification, type NotificationKind, type NotificationLevel } from '../core/notifications.ts';
import {
  EXPORT_SCHEMA, toExportEventRow, toExportCreditSnapshot, toExportCreditEvent,
  eventFromExportRow, exportedEventIsConsistent, parseExportRecord, parseExportManifest,
  type ExportManifest,
} from '../core/ledger-portability.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';

const PORT = 31330; // 统一规范号段：墨镜 31330，占用时顺序探测至 31349
const PORT_END = 31349;
let autoIngestMs = 15_000;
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
// 清理上一次被强杀留下的原子写临时文件（实测残留过 249MB——ledger 271MB 的整份临时副本）。
// 只在启动时清（此时本进程持有账本锁，不会有并发写）。
async function cleanupStaleTempFiles(): Promise<void> {
  const entries = await fs.readdir(dataDir).catch(() => []);
  for (const name of entries) {
    if (!name.startsWith('.tmp-')) continue;
    const p = path.join(dataDir, name);
    const stat = await fs.stat(p).catch(() => null);
    if (!stat) continue;
    await fs.rm(p, { force: true }).catch(() => {});
  }
}
await cleanupStaleTempFiles();
// 一次性迁移：仅在 purge 成功时落标记，失败则下次启动重试，绝不因标记提前写入而永久跳过历史补齐
const migrations: Array<[string, () => Promise<number>]> = [
  ['gcswitch-purged.json', () => ledger.purgeSource('gcswitch')],
  ['zcode-rollout-purged.json', () => ledger.purgeLegacyZcode()],
  ['marvis-estimate-purged.json', () => ledger.purgeSource('marvis')],
  ['lingxi-dualpath-purged.json', () => ledger.purgeSource('lingxi')],
  // 2026-12-27：WPS 灵犀汇总事件重复计量（turn.end / llm.request / component.end / tool.response
  // 与 llm.response 重复计入，当天整整多算一倍）——只删明确的汇总/请求侧行。
  ['lingxi-aggregate-purged.json', () => ledger.purgeLingxiAggregates()],
  // 2026-12-27：五款 SQLite 适配器改用**稳定行键**（来源自己的行 id）⇒ 主键不再随内容变化，
  // 上游把同一行更新了（请求 running→completed、token 补齐）时走 upsert 更新而不是新插一行。
  // 旧行的主键是内容 hash ⇒ 与新的稳定主键不同会重复 ⇒ 这里先清一次，下轮按新主键重采（幂等）。
  ['sqlite-stablekey-purged.json', () => ledger.purgeSources(['cagent', 'zcode', 'marvis', 'qoder', 'lingma'])],
];
for (const [flagName, run] of migrations) {
  const flag = path.join(dataDir, flagName);
  if (await fs.stat(flag).catch(() => null)) continue;
  try {
    const removed = await run();
    await atomicWrite(flag, JSON.stringify({ removed, at: new Date().toISOString() }));
  } catch (e) {
    console.error(`[molens] 一次性迁移 ${flagName} 失败，下次启动重试：`, e);
  }
}
const settings = await loadSettings(dataDir);
let pricing: PricingDoc = await loadPricing(dataDir);
ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
// 默认不留原始负载（体积/写入放大/隐私）；用户可在设置里打开
ledger.setKeepRawPayload(settings.keepRawPayload);
let sourceDoc: SourceDoc = await loadSourceDoc(dataDir);
const endpointToken = await ensureToken(path.join(dataDir, 'token'));

// ── 通知中心（墨桥踩坑手册 U-13）────────────────────────────────────
// 采集完成 / 采集失败 / 价目初始化结果这类关键事件必须告知使用者，并且**留历史**可回看。
// 存储在 dataDir/notifications.json（原子写，永不上云）；同类事件在合并窗口内合并成一条，不刷屏。
let notifications: AppNotification[] = await loadNotifications(dataDir);

function notificationPayload(): { list: AppNotification[]; unread: number } {
  return { list: notifications, unread: unreadCount(notifications) };
}
/** 追加一条通知并广播给渲染层（铃铛即时更新）。写盘失败不阻断业务。 */
async function pushNotification(input: { kind: NotificationKind; level: NotificationLevel; title: string; detail: string }): Promise<void> {
  notifications = upsertNotification(notifications, input);
  try {
    await saveNotifications(dataDir, notifications);
  } catch (error) {
    console.error('[molens] 通知落盘失败：', (error as Error).message);
  }
  try {
    window?.webContents.send('molens:notifications-changed', notificationPayload());
  } catch { /* 窗口还没起来 */ }
}

let registryInstanceId = '';
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;
let startupPromise: Promise<void> | null = null;
let ingestTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let endpoints: EndpointHandle | null = null;
let lastCleanup: { at: string; removedEvents: number } | null = null;
let lastIngest: {
  at: string; ok: boolean; inserted: number; duplicates: number; badLines: number; error?: string;
  adapters?: Array<{ id: string; ok: boolean; inserted: number; rows: number }>;
} | null = null;
/** 上一轮采集的错误信息：用于「失败只在状态变化时通知」，避免同一个错误 15s 一轮反复刷屏。 */
let lastIngestError = '';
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
  // 关窗行为（墨桥踩坑手册 E-07 的家族实现 + 墨镜是常驻采集型）：
  //   先 preventDefault 再决定去留——直接让窗口销毁会连带把托盘带走，用户再也点不回来；
  //   走 app.quit() 才能让服务层收摊（停端点、摘 registry、关账本），不留孤儿进程。
  window.on('close', event => {
    if (shuttingDown) return;                 // 已经在退出流程里 → 放行
    event.preventDefault();
    const toTray = settings.closeBehavior === 'tray' && tray !== null;
    if (!toTray) { app.quit(); return; }      // 选"退出"或托盘不可用 → 正常退出
    window?.hide();                           // 选"最小化到托盘" → 后台继续采集
  });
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
    // 通知中心：把当前状态补推一次——首轮采集可能在渲染层注册监听之前就完成了。
    try {
      window?.webContents.send('molens:notifications-changed', notificationPayload());
    } catch { /* 窗口还没起来 */ }
  });
}

// ── 采集 + 清理 ──────────────────────────────────────────────────────

// 采集互斥（2026-11-28 审查实锤 P1-3）：mofang/DSH 是「读快照→求差额→覆写快照」
// 三步，不是原子——手动采集撞上 15s 自动轮会以同一基线各记一次差额（token 双记，
// 甚至 state 回退后下一轮再记一遍）。共享在跑 Promise：撞车直接复用同一轮结果。
type IngestSummary = IngestResult & {
  mofang?: MofangIngestResult | { ok: false; error: string };
  dsh?: DshIngestResult | { ok: false; error: string };
  custom?: CustomIngestResult;
  adapters?: Array<{ id: string } & AdapterResult>;
};
let ingestInFlight: Promise<IngestSummary> | null = null;
/** 采集新增条数（全来源合计）。 */
function insertedOf(result: IngestSummary): number {
  return result.inserted
    + (result.mofang && 'inserted' in result.mofang ? result.mofang.inserted : 0)
    + (result.dsh && 'inserted' in result.dsh ? result.dsh.inserted : 0)
    + (result.custom?.inserted ?? 0)
    + (result.adapters ?? []).reduce((sum, a) => sum + a.inserted, 0);
}
async function ingestOnce(): Promise<IngestSummary> {
  if (ingestInFlight) return ingestInFlight;
  ingestInFlight = doIngest().then(result => {
    lastIngest = {
      at: new Date().toISOString(), ok: true,
      inserted: insertedOf(result),
      duplicates: result.duplicates + (result.custom?.duplicates ?? 0),
      badLines: result.badLines + (result.custom?.badLines ?? 0),
      adapters: (result.adapters ?? []).map(a => ({ id: a.id, ok: a.ok, inserted: a.inserted, rows: a.rows })),
    };
    lastIngestError = '';                 // 恢复正常 → 下次再失败时重新通知
    return result;
  }).catch(error => {
    lastIngest = { at: new Date().toISOString(), ok: false, inserted: 0, duplicates: 0, badLines: 0, error: (error as Error).message };
    lastIngestError = (error as Error).message;
    throw error;
  }).finally(() => {
    // 落盘兜底：采集轮中途出错时也把攒着的数据写出去（并恢复即时落盘）
    ledger.setPersistDeferred(false);
    void ledger.flushPersist().catch(() => {});
    ingestInFlight = null;
  });
  return ingestInFlight;
}
/** 采集进度（首启全量回填时给 UI 实时反馈，避免几十秒白屏焦虑）。 */
export interface IngestProgress {
  phase: 'read' | 'insert' | 'done';
  /** 已完成的适配器数 / 总数 */
  done: number;
  total: number;
  /** 当前处理的适配器 id */
  source?: string;
  /** 本轮已入账条数 */
  inserted: number;
  /** 本轮是不是「首次全量回填」（账本原本为空） */
  backfill: boolean;
}
let ingestProgress: IngestProgress | null = null;
function publishProgress(patch: Partial<IngestProgress>): void {
  ingestProgress = { phase: 'read', done: 0, total: 0, inserted: 0, backfill: false, ...ingestProgress, ...patch };
  try { window?.webContents.send('molens:ingest-progress', ingestProgress); } catch { /* 窗口还没起来 */ }
}

// 源指纹（2026-07-27 P3-4）：记录每个源「上次采到时的样子」；
// 下一轮指纹没变 ⇒ 源文件一个字节都没动 ⇒ 这一轮不必再读它（省掉整轮读盘）。
// 指纹只在本轮**成功读过**之后更新（读失败不更新 ⇒ 下轮照常重试）。
const fingerprintsFile = path.join(dataDir, 'source-fingerprints.json');
let sourceFingerprints: Record<string, string> = {};
let pendingFingerprints: Record<string, string> = {};
try {
  const raw = await fs.readFile(fingerprintsFile, 'utf8');
  const parsed = JSON.parse(raw) as Record<string, string>;
  if (parsed && typeof parsed === 'object') {
    for (const [id, value] of Object.entries(parsed)) if (typeof value === 'string' && value) sourceFingerprints[id] = value;
  }
} catch { /* 没有指纹文件 = 第一次采，全部照常读 */ }

async function doIngest(): Promise<IngestSummary> {
  // 首启判定：本轮开始前账本是否为空（空 ⇒ 这一轮是「首次全量回填」，进度条要显示得更清楚）
  const isBackfill = ledger.countEvents({ days: 0 }) === 0;
  const result = await ingestInbound({ dataDir, ledger });
  // 墨坊源（T4.1）：读 ~/.mofang/sessions.db 增量。墨坊没装是常态——失败静默进 mofang 字段给 UI。
  const mofang = await ingestMofang({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  // DSH 源（V17）：读 ~/.dsh/dsh-usage/usage-ledger.json 日聚合增量。没装 DSH 同样是常态。
  const dsh = await ingestDsh({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  // L4 自定义来源：用户配置的只读 JSONL/JSON 路径。
  const custom = await ingestCustomSources({ dataDir, ledger, configs: sourceDoc.custom });
  // 非适配器通道（墨桥入站 / 墨坊 / DSH / 自定义来源）**同样在采** ⇒ 也要上报状态。
  // 以前只有适配器循环写 sourceStates ⇒ 设置页里墨桥/墨坊/DSH 这几行永远显示「未采集」，
  // 哪怕它们每轮都采到了东西（口径与实况不符）。
  const channelAt = new Date().toISOString();
  sourceStates.bridge = { status: 'collected', at: channelAt, inserted: result.inserted };
  // 墨坊 / DSH：没装就是没装（本机没有它们的库）⇒ 不报「采集失败」，如实留在「未采集」。
  const mofangInstalled = await fs.stat(path.join(locateMofangDataDir(), 'sessions.db')).then(() => true).catch(() => false);
  if (mofangInstalled) {
    sourceStates.mofang = mofang.ok
      ? { status: 'collected', at: channelAt, inserted: mofang.inserted }
      : { status: 'failed', at: channelAt, inserted: 0, error: mofang.error };
  }
  const dshInstalled = await fs.stat(path.join(locateDshDir(), 'dsh-usage', 'usage-ledger.json')).then(() => true).catch(() => false);
  if (dshInstalled) {
    sourceStates.dsh = dsh.ok
      ? { status: 'collected', at: channelAt, inserted: dsh.inserted }
      : { status: 'failed', at: channelAt, inserted: 0, error: dsh.error };
  }
  for (const one of custom.perSource) {
    sourceStates[one.id] = { status: 'collected', at: channelAt, inserted: one.inserted };
  }
  for (const bad of custom.errors) {
    sourceStates[bad.id] = { status: 'failed', at: channelAt, inserted: 0, error: bad.error };
  }
  // L3 专用适配器：WorkBuddy / Claude Code 等实测格式，全部只读。
  // P3-2 两段式（见设计文档 §15.2）：**读并行**（每款只读自己的数据源与自己的游标，互不干扰）
  // → **顺序入账**（合并成一次事务、一次落盘）→ 入账成功后才推进各适配器游标。
  // 2026-12-27 追加：**分批**（每批 4 款）——首启全量回填 5 万条时一次性攒着会撑爆内存，
  // 分批入账后「边读边出数」，用户看得见进度，历史一条不丢。
  const adapters: Array<{ id: string } & AdapterResult> = [];
  const located = await Promise.all(ADAPTERS.map(a => a.locate().catch(() => null)));
  const CHUNK = 4;
  let insertedTotal = 0;
  let doneAdapters = 0;
  // 一轮只落盘一次（原始负载保留后，每批落盘都是全量重写整个账本 ⇒ 4 批就写 4 次）
  ledger.setPersistDeferred(true);
  publishProgress({ phase: 'read', done: 0, total: ADAPTERS.length, inserted: result.inserted, backfill: isBackfill });
  for (let start = 0; start < ADAPTERS.length; start += CHUNK) {
    const slice = ADAPTERS.slice(start, start + CHUNK);
    const locs = located.slice(start, start + CHUNK);
    const reads = await Promise.allSettled(slice.map(async (adapter, i) => {
      const file = locs[i];
      if (!file) return null;
      sourceStates[adapter.id] = { status: 'collecting', at: new Date().toISOString(), inserted: 0 };
      // 源指纹门控（2026-12-27）：源文件一个字节都没变 ⇒ 这一轮不必再读它（没变就没有新数据）。
      // 门控只在「这个源之前成功采过」（游标文件在）时生效 ⇒ 首次/清过游标 ⇒ 照常全量采。
      const stateFile = path.join(dataDir, `${adapter.id}-state.json`);
      const cursorExists = await fs.stat(stateFile).then(() => true).catch(() => false);
      // 指纹每轮都算（很便宜：stat 一遍源文件），**读成功之后才记账**（读失败不记账 ⇒ 下轮照常重试）
      const print = adapter.fingerprint ? await adapter.fingerprint({ file }).catch(() => null) : null;
      // 只有「这个源之前成功采过」（游标在）且「源一个字节都没变」才跳过 ⇒ 不会漏采
      if (cursorExists && print && sourceFingerprints[adapter.id] === print) {
        return {
          ok: true as const, error: undefined as string | undefined, emitted: 0, rows: 0,
          events: [] as CallEvent[], state: null, pathsChanged: false, skipped: true, fingerprint: null as string | null,
        };
      }
      return adapter.read({ stateFile, file })
        .then(res => ({ ...res, fingerprint: print }))
        .catch(error => ({
          ok: false as const, error: (error as Error).message,
          emitted: 0, rows: 0, events: [] as CallEvent[], state: null, pathsChanged: false, fingerprint: print,
        }));
    }));
    // 本批合并入账（一个事务、一次落盘）
    const batchEvents: CallEvent[] = [];
    const perAdapterEvents: Array<CallEvent[]> = [];
    for (const r of reads) {
      const events = r.status === 'fulfilled' ? (r.value?.events ?? []) : [];
      perAdapterEvents.push(events);
      batchEvents.push(...events);
    }
    const written = batchEvents.length
      ? await ledger.insertEvents(batchEvents)
      : { inserted: 0, duplicates: 0, insertedIndexes: [] as number[] };
    insertedTotal += written.inserted;
    const insertedSet = new Set(written.insertedIndexes);
    // 按适配器回摊新增数（合并入账后仍要能逐款回显「新增 N 条」）
    let cursor = 0;
    for (const [i, r] of reads.entries()) {
      const adapter = slice[i];
      const events = perAdapterEvents[i];
      let inserted = 0;
      for (let k = 0; k < events.length; k++) if (insertedSet.has(cursor + k)) inserted++;
      cursor += events.length;
      if (r.status === 'rejected') {
        adapters.push({ id: adapter.id, ok: false, error: String(r.reason), emitted: 0, inserted: 0, duplicates: 0, rows: 0 });
        sourceStates[adapter.id] = { status: 'failed', at: new Date().toISOString(), inserted: 0, error: String(r.reason) };
        continue;
      }
      const res = r.value;
      if (!res) continue;                       // 未安装（locate 为空）
      const skipped = (res as { skipped?: boolean }).skipped === true;
      adapters.push({ id: adapter.id, ok: res.ok, error: res.error, emitted: res.emitted, inserted, duplicates: Math.max(0, res.emitted - inserted), rows: res.rows });
      // 每轮都写来源状态 ⇒ 界面上的「采集状态」是活的（不再靠陈旧的 lastIngest 猜）
      sourceStates[adapter.id] = {
        status: res.ok ? 'collected' : 'failed',
        at: new Date().toISOString(),
        inserted,
        skipped,
        error: res.error,
      };
      // 源路径变更（换机 / 改家目录 / 搬盘符）：游标失配会按新路径重扫一遍——
      // 数据不会重复（幂等键是内容 hash），但要告诉用户「为什么又扫了一遍」。
      if (res.pathsChanged) {
        void pushNotification({
          kind: 'system', level: 'warning', title: '检测到来源路径变更',
          detail: `${adapter.label} 的数据目录已变化（换机或改了用户目录），已按新路径重新扫描，历史不会重复计数`,
        });
      }
      // 游标只在入账成功后推进（入账失败 → 全部不推进 → 下轮重读，靠幂等键去重，不丢数据）
      if (res.ok && res.state) {
        await writeCursorState(path.join(dataDir, `${adapter.id}-state.json`), res.state).catch(() => {});
      }
      // 指纹也只在这一步记：本轮读成功 ⇒ 源的样子记住了；下一轮没变就跳过。
      const print = (res as { fingerprint?: string | null }).fingerprint;
      if (res.ok && print) pendingFingerprints[adapter.id] = print;
    }
    doneAdapters += slice.length;
    publishProgress({ phase: 'read', done: doneAdapters, total: ADAPTERS.length, inserted: insertedTotal, backfill: isBackfill });
  }
  publishProgress({ phase: 'done', done: doneAdapters, total: ADAPTERS.length, inserted: insertedTotal, backfill: isBackfill });
  await ledger.flushPersist();
  // 指纹落盘（只落本轮成功读到的；读失败的源保持旧指纹 ⇒ 下轮照常重试）
  if (Object.keys(pendingFingerprints).length) {
    sourceFingerprints = { ...sourceFingerprints, ...pendingFingerprints };
    pendingFingerprints = {};
    await atomicWrite(fingerprintsFile, JSON.stringify(sourceFingerprints, null, 2)).catch(() => {});
  }
  return { ...result, mofang, dsh, custom, adapters };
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
    const result = await ingestOnce();
    // 手动采集：无论有没有新增都要回一句（用户点了按钮，必须有回音）。
    void pushNotification({
      kind: 'ingest', level: 'success', title: '采集完成',
      detail: `新增 ${insertedOf(result)} 条，重放跳过 ${result.duplicates + (result.custom?.duplicates ?? 0)} 条`,
    });
    return { ok: true, ...result };
  } catch (error) {
    // 采集是旁观者：失败返回给 UI 展示，不抛（更不能影响墨桥转发——那边本来就是 fire-and-forget）
    void pushNotification({ kind: 'ingest', level: 'error', title: '采集失败', detail: (error as Error).message });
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

function clampDays(input: unknown, fallback = 7, min = 1): number {
  return typeof input === 'number' && Number.isFinite(input) ? Math.min(Math.max(Math.round(input), min), 3650) : fallback;
}

function asDay(input: unknown): string | undefined {
  return typeof input === 'string'
    && (/^\d{4}-\d{2}-\d{2}$/.test(input) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(input))
    && !Number.isNaN(new Date(input).getTime())
    ? input : undefined;
}

function sanitizeFilter(input: Record<string, unknown>): EventFilter {
  return {
    days: clampDays(input.days, 7, 0),
    from: asDay(input.from),
    to: asDay(input.to),
    upstream: typeof input.upstream === 'string' && input.upstream.trim() ? input.upstream.trim() : undefined,
    software: typeof input.software === 'string' && input.software.trim() ? input.software.trim() : undefined,
    model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined,
    source: typeof input.source === 'string' && input.source.trim() ? input.source.trim() : undefined,
    status: input.status === 'ok' || input.status === 'failed' ? input.status : 'all',
    limit: typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.min(100000, Math.max(0, Math.round(input.limit))) : 200,
  };
}

ipcMain.handle('molens:summary', async (_event, options: unknown) => {
  const opts: SummaryOptions = typeof options === 'number'
    ? { days: clampDays(options, 7, 0) }
    : options && typeof options === 'object'
      ? { ...sanitizeFilter(options as Record<string, unknown>),
        fillDays: (options as Record<string, unknown>).fillDays !== false,
        breakdownBySource: (options as Record<string, unknown>).breakdownBySource === true }
      : { days: 7 };
  return ledger.summary(opts);
});

ipcMain.handle('molens:events', async (_event, filter: unknown) => {
  const input = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>;
  return ledger.events(sanitizeFilter(input));
});

ipcMain.handle('molens:pricing-get', async () => pricing);
ipcMain.handle('molens:pricing-save', async (_event, doc: unknown) => {
  const input = (doc && typeof doc === 'object' ? doc : {}) as Partial<PricingDoc>;
  pricing = await savePricing(dataDir, { version: input.version ?? (pricing.version + 1), rules: input.rules ?? [] });
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
  void pushNotification({
    kind: 'pricing', level: 'success', title: '费率表已保存',
    detail: `共 ${pricing.rules.length} 条规则（版本 v${pricing.version}）`,
  });
  return pricing;
});

/** 一键初始化向导：从已采集账本生成费率草稿（不直接写库，由用户确认后调用 pricing-save）。 */
ipcMain.handle('molens:pricing-init', async () => {
  const rows = ledger.events({ days: 0, limit: 1000 });
  const seen = new Map<string, { upstream: string; model: string; calls: number; tokens: number; cost: number; suggested: PriceRule | null }>();
  const defaults = defaultPricingDoc();
  for (const row of rows) {
    const key = `${row.upstream}::${row.model}`;
    const prev = seen.get(key);
    const tokens = (row.tokens_in ?? 0) + (row.tokens_out ?? 0);
    if (prev) { prev.calls++; prev.tokens += tokens; prev.cost += row.cost_amount ?? 0; }
    else {
      const suggested = findDefaultRule(defaults, row) ?? null;
      seen.set(key, { upstream: row.upstream, model: row.model, calls: 1, tokens, cost: row.cost_amount ?? 0, suggested });
    }
  }
  // 补充内置参考价目（本机未出现但已预置的模型），让初始化向导有完整可参考的价目清单
  for (const r of defaults.rules) {
    const key = `${r.upstream}::${r.model}`;
    if (!seen.has(key)) seen.set(key, { upstream: r.upstream, model: r.model, calls: 0, tokens: 0, cost: 0, suggested: r });
  }
  return {
    models: [...seen.values()].sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model)),
    snapshots: ledger.creditSnapshots(),
    mode: settings.defaultPricingMode,
  };
});

ipcMain.handle('molens:pricing-export', async (_event, scope: unknown) => {
  const s = scope === 'defaults' || scope === 'merged' ? scope : 'user';
  const rules = s === 'defaults' ? defaultPricingDoc().rules
    : s === 'merged' ? mergePricing(pricing, settings.defaultPricingMode).rules
      : pricing.rules;
  return exportTemplate(rules, s);
});

/** 墨镜自己的内置默认价目表（唯一真源：core/pricing/defaults-table.json）——导出与一键导入都用它。 */
function defaultsTemplate(): PricingTemplateV1 {
  return exportTemplate(defaultPricingDoc().rules, 'defaults');
}

ipcMain.handle('molens:pricing-validate', async (_event, jsonText: unknown) => {
  let parsed: unknown;
  try { parsed = JSON.parse(String(jsonText ?? '')); }
  catch (e) { return { ok: false, errors: [`E_JSON: 文件不是合法 JSON：${(e as Error).message}`] }; }
  const result = validateTemplate(parsed);
  if (!result.ok) return result;
  const incoming = result.doc.rules.map(r => ({
    upstream: r.upstream, model: r.model, software: r.software || undefined,
    effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
    currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
    cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
    reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
  }));
  const skip = previewImport(pricing.rules, incoming, 'skip');
  const overwrite = previewImport(pricing.rules, incoming, 'overwrite');
  return { ok: true, doc: result.doc, preview: { skip, overwrite } };
});

ipcMain.handle('molens:pricing-import', async (_event, input: unknown) => {
  const payload = (input && typeof input === 'object' ? input : {}) as { jsonText?: string; strategy?: ImportStrategy };
  let parsed: unknown;
  try { parsed = JSON.parse(String(payload.jsonText ?? '')); }
  catch (e) {
    void pushNotification({ kind: 'pricing', level: 'error', title: '价目表导入失败', detail: `文件不是合法 JSON：${(e as Error).message}` });
    return { ok: false, errors: [`E_JSON: ${(e as Error).message}`] };
  }
  const result = validateTemplate(parsed);
  if (!result.ok) {
    void pushNotification({ kind: 'pricing', level: 'error', title: '价目表导入失败', detail: result.errors.slice(0, 2).join('；') });
    return result;
  }
  const incoming: PriceRule[] = result.doc.rules.map(r => ({
    upstream: r.upstream, model: r.model, software: r.software || undefined,
    effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
    currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
    cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
    reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
  }));
  const preview = previewImport(pricing.rules, incoming, payload.strategy === 'overwrite' ? 'overwrite' : 'skip');
  pricing = await savePricing(dataDir, { version: pricing.version + 1, rules: preview.rules });
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
  void pushNotification({
    kind: 'pricing', level: 'success', title: '价目表导入完成',
    detail: `新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条`,
  });
  return { ok: true, added: preview.added, overwritten: preview.overwritten, skipped: preview.skipped, version: pricing.version };
});

/**
 * 首次使用：一键导入**墨镜自己的内置默认价目表**（core/pricing/defaults-table.json）。
 * 与「导入本地模板」走同一条路：表 → 严格校验 → 差异预览 → 写入用户费率表（不联网、不读外部软件的库）。
 */
ipcMain.handle('molens:pricing-import-defaults', async (_event, input: unknown) => {
  const payload = (input && typeof input === 'object' ? input : {}) as { strategy?: ImportStrategy };
  const result = validateTemplate(defaultsTemplate());
  if (!result.ok) {
    void pushNotification({ kind: 'pricing', level: 'error', title: '内置价目表导入失败', detail: result.errors.slice(0, 2).join('；') });
    return result;
  }
  const incoming: PriceRule[] = result.doc.rules.map(r => ({
    upstream: r.upstream, model: r.model, software: r.software || undefined,
    effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
    currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
    cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
    reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
  }));
  const preview = previewImport(pricing.rules, incoming, payload.strategy === 'overwrite' ? 'overwrite' : 'skip');
  pricing = await savePricing(dataDir, { version: pricing.version + 1, rules: preview.rules });
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
  void pushNotification({
    kind: 'pricing', level: 'success', title: '内置价目表导入完成',
    detail: `新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条（内置共 ${incoming.length} 条）`,
  });
  return { ok: true, added: preview.added, overwritten: preview.overwritten, skipped: preview.skipped, total: incoming.length, version: pricing.version };
});

ipcMain.handle('molens:ingest-status', async () => lastIngest);
// 采集进度：首启全量回填时给 UI 实时反馈（避免几十秒白屏焦虑）
ipcMain.handle('molens:ingest-progress-get', async () => ingestProgress);

// ── 通知中心 IPC ────────────────────────────────────────────────────
ipcMain.handle('molens:notifications-list', async () => notificationPayload());

/** 标记已读：传 id 标一条，不传标全部。 */
ipcMain.handle('molens:notifications-read', async (_event, id: unknown) => {
  notifications = markRead(notifications, typeof id === 'string' && id ? id : undefined);
  await saveNotifications(dataDir, notifications).catch(() => {});
  const payload = notificationPayload();
  window?.webContents.send('molens:notifications-changed', payload);
  return payload;
});

/** 清空历史（铃铛归零）。 */
ipcMain.handle('molens:notifications-clear', async () => {
  notifications = [];
  await saveNotifications(dataDir, notifications).catch(() => {});
  const payload = notificationPayload();
  window?.webContents.send('molens:notifications-changed', payload);
  return payload;
});

/** 单来源采集：只跑指定适配器/数据源，状态独立回显；顶栏「立即采集」仍为全量。 */
const sourceStates: Record<string, { status: 'collecting' | 'collected' | 'failed'; at: string; inserted: number; skipped?: boolean; error?: string }> = {};
ipcMain.handle('molens:source-states', async () => sourceStates);
ipcMain.handle('molens:ingest-source', async (_event, sourceId: unknown) => {
  const id = String(sourceId ?? '');
  if (!id) return { ok: false, error: '缺少来源 id' };
  sourceStates[id] = { status: 'collecting', at: new Date().toISOString(), inserted: 0 };
  try {
    let inserted = 0;
    let duplicates = 0;
    let rows = 0;
    const adapter = ADAPTERS.find(a => a.id === id);
    if (adapter) {
      const located = await adapter.locate();
      if (located) {
        // 单来源采集也走两段式：read（只读）→ 入账 → 游标推进
        const res = await adapter.read({ stateFile: path.join(dataDir, `${id}-state.json`), file: located });
        if (res.events.length) {
          const written = await ledger.insertEvents(res.events);
          inserted = written.inserted;
          duplicates = written.duplicates;
        }
        rows = res.rows;
        if (res.ok && res.state) await writeCursorState(path.join(dataDir, `${id}-state.json`), res.state);
      }
    } else if (id === 'bridge') {
      inserted = (await ingestInbound({ dataDir, ledger })).inserted;
    } else if (id === 'mofang') {
      const res = await ingestMofang({ dataDir, ledger });
      if ('inserted' in res) inserted = res.inserted;
    } else if (id === 'dsh') {
      const res = await ingestDsh({ dataDir, ledger });
      if ('inserted' in res) inserted = res.inserted;
    } else if (id.startsWith('custom-')) {
      const res = await ingestCustomSources({ dataDir, ledger, configs: sourceDoc.custom.filter(c => c.id === id) });
      inserted = res.inserted;
    }
    sourceStates[id] = { status: 'collected', at: new Date().toISOString(), inserted };
    return { ok: true, inserted, duplicates, rows, status: 'collected', at: sourceStates[id].at };
  } catch (error) {
    const message = (error as Error).message;
    sourceStates[id] = { status: 'failed', at: new Date().toISOString(), inserted: 0, error: message };
    return { ok: false, error: message, status: 'failed' };
  }
});
ipcMain.handle('molens:adapters-probe', async () => probeAdapters());
ipcMain.handle('molens:env-paths', async () => ({ home: homeOf(), appData: appDataOf(), dataDir }));

// ── 账本导出 / 导入（P3-3）──────────────────────────────────────────
// 纪律：导出只读不写；导入用 INSERT OR IGNORE + 主键校验，不覆盖既有数据；
// raw_payload 默认不导出（可能含提示词/回复片段）；大文件分批流式处理 + 进度回报。

function portabilityProgress(phase: 'export' | 'import', done: number, total: number): void {
  try { window?.webContents.send('molens:ledger-portability-progress', { phase, done, total }); } catch { /* 窗口还没起来 */ }
}

ipcMain.handle('molens:ledger-export', async (_event, input: unknown) => {
  const payload = (input && typeof input === 'object' ? input : {}) as { days?: number; includeRawPayload?: boolean; file?: string };
  const days = typeof payload.days === 'number' && Number.isFinite(payload.days) ? Math.max(0, Math.floor(payload.days)) : 30;
  const includeRawPayload = payload.includeRawPayload === true;
  const stamp = new Date().toISOString().slice(0, 10);
  // 给了 file 就直接写（脚本化/自检用）；否则弹系统对话框让用户选位置。
  let target = typeof payload.file === 'string' && payload.file ? payload.file : '';
  if (!target) {
    const options: Electron.SaveDialogOptions = {
      title: '导出墨镜账本',
      defaultPath: path.join(app.getPath('documents'), `molens-ledger-${stamp}.jsonl`),
      filters: [{ name: 'JSONL（墨镜账本导出）', extensions: ['jsonl'] }],
    };
    const save = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
    if (save.canceled || !save.filePath) return { ok: false, canceled: true };
    target = save.filePath;
  }
  const filter = { days };
  const snapshots = ledger.creditSnapshots();
  const creditEvents = ledger.creditEvents();
  const manifest: ExportManifest = {
    schema: EXPORT_SCHEMA,
    exportedAt: new Date().toISOString(),
    app: 'molens',
    appVersion: app.getVersion(),
    counts: { events: ledger.countEvents(filter), creditSnapshots: snapshots.length, creditEvents: creditEvents.length },
    options: { includeRawPayload, days },
  };
  const out = fsSync.createWriteStream(target, { encoding: 'utf8' });
  const writeLine = (value: unknown): Promise<void> => new Promise((resolve, reject) => {
    out.write(`${JSON.stringify(value)}\n`, (err?: Error | null) => (err ? reject(err) : resolve()));
  });
  try {
    await writeLine(manifest);
    let done = 0;
    await ledger.eventsForExport(filter, async rows => {
      for (const row of rows) await writeLine(toExportEventRow(row, includeRawPayload));
      done += rows.length;
      portabilityProgress('export', done, manifest.counts.events);
    });
    for (const snapshot of snapshots) await writeLine(toExportCreditSnapshot(snapshot));
    for (const event of creditEvents) await writeLine(toExportCreditEvent(event));
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    void pushNotification({
      kind: 'system', level: 'success', title: '账本导出完成',
      detail: `${manifest.counts.events} 条事件 + ${snapshots.length} 条积分快照 + ${creditEvents.length} 条积分变动`,
    });
    return { ok: true, file: target, count: manifest.counts.events, credits: snapshots.length + creditEvents.length, includeRawPayload };
  } catch (error) {
    out.destroy();
    const message = (error as Error).message;
    void pushNotification({ kind: 'system', level: 'error', title: '账本导出失败', detail: message });
    return { ok: false, error: message };
  }
});

ipcMain.handle('molens:ledger-import', async (_event, input: unknown) => {  const payload = (input && typeof input === 'object' ? input : {}) as { file?: string };
  let file = typeof payload.file === 'string' && payload.file ? payload.file : '';
  if (!file) {
    const options: Electron.OpenDialogOptions = {
      title: '导入墨镜账本',
      properties: ['openFile'],
      filters: [{ name: 'JSONL（墨镜账本导出）', extensions: ['jsonl'] }],
    };
    const opened = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (opened.canceled || !opened.filePaths[0]) return { ok: false, canceled: true };
    file = opened.filePaths[0];
  }
  const rl = readline.createInterface({ input: fsSync.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let first = true;
  let manifest: ExportManifest | null = null;
  let added = 0;
  let duplicates = 0;
  let badLines = 0;
  let credits = 0;
  let seen = 0;
  const batch: Array<{ id: string; event: CallEvent }> = [];
  const flush = async (): Promise<void> => {
    if (!batch.length) return;
    const written = await ledger.insertExportedEvents(batch);
    added += written.inserted;
    duplicates += written.duplicates;
    batch.length = 0;
  };
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (first) {
        first = false;
        manifest = parseExportManifest(trimmed);
        if (!manifest) return { ok: false, error: '不是墨镜账本导出文件（首行 manifest 缺失或版本不符）' };
        continue;
      }
      const record = parseExportRecord(trimmed);
      if (!record) { badLines++; continue; }
      if (record.type === 'event') {
        // 主键自洽校验：导出 id 与按列还原后算出的 id 不一致 ⇒ 这行不可信，按坏行跳过
        if (!exportedEventIsConsistent(record)) { badLines++; continue; }
        const event = eventFromExportRow(record);
        if (!event) { badLines++; continue; }
        batch.push({ id: record.id, event });
        if (batch.length >= 2000) await flush();
      } else if (record.type === 'creditSnapshot') {
        const source = record.source;
        if (source !== 'manual' && source !== 'adapter' && source !== 'points-rule') { badLines++; continue; }
        await ledger.recordCreditSnapshot({
          software: record.software, provider: record.provider, balance: record.balance,
          unit: record.unit, source, note: record.note ?? null, time: record.time,
        });
        credits++;
      } else if (record.type === 'creditEvent') {
        const reason = record.reason;
        if (reason !== 'grant' && reason !== 'consume' && reason !== 'reset') { badLines++; continue; }
        const basis = record.basis === 'reported' || record.basis === 'priced' || record.basis === 'estimated' ? record.basis : null;
        await ledger.recordCreditEvent({
          software: record.software, provider: record.provider, delta: record.delta,
          reason, refEventId: record.ref_event_id ?? null, basis, time: record.time,
        });
        credits++;
      }
      seen++;
      if (seen % 2000 === 0) portabilityProgress('import', seen, manifest?.counts.events ?? 0);
    }
    await flush();
    void pushNotification({
      kind: 'system', level: added > 0 ? 'success' : 'info', title: '账本导入完成',
      detail: `新增 ${added} 条，重复 ${duplicates} 条，坏行 ${badLines} 条，积分 ${credits} 条`,
    });
    return { ok: true, added, duplicates, badLines, credits, file };
  } catch (error) {
    const message = (error as Error).message;
    void pushNotification({ kind: 'system', level: 'error', title: '账本导入失败', detail: message });
    return { ok: false, error: message };
  }
});

/** 账本里原始负载的占用（设置页回显 + 瘦身预览）。 */
ipcMain.handle('molens:ledger-raw-usage', async () => ({ bytes: ledger.rawPayloadBytes(), keepRawPayload: settings.keepRawPayload }));

/**
 * 瘦身：清除账本里已存的**原始负载**（原始行原文）。
 * 不可撤销 ⇒ 先整份备份 ledger.db 再清；原始行的权威在源文件（还在本机，按「来源+会话+时间」可回源现查）。
 */
ipcMain.handle('molens:ledger-slim', async () => {
  try {
    const bytes = ledger.rawPayloadBytes();
    if (!bytes) return { ok: true, freed: 0, backup: null };
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
    const backup = path.join(dataDir, `ledger.db.bak-slim-${stamp}`);
    await fs.copyFile(path.join(dataDir, 'ledger.db'), backup).catch(error => {
      throw new Error(`备份账本失败，未执行瘦身：${(error as Error).message}`);
    });
    const changed = await ledger.stripRawPayload();
    void pushNotification({
      kind: 'system', level: 'success', title: '账本瘦身完成',
      detail: `清除 ${changed} 条原始负载（约 ${(bytes / 1024 / 1024).toFixed(0)}MB），备份 ${path.basename(backup)}`,
    });
    return { ok: true, freed: bytes, changed, backup };
  } catch (error) {
    const message = (error as Error).message;
    void pushNotification({ kind: 'system', level: 'error', title: '账本瘦身失败', detail: message });
    return { ok: false, error: message };
  }
});

ipcMain.handle('molens:credits-get', async () => ({ snapshots: ledger.creditSnapshots(), events: ledger.creditEvents() }));
ipcMain.handle('molens:credit-snapshot', async (_event, input: unknown) => {
  const payload = (input && typeof input === 'object' ? input : {}) as Partial<CreditSnapshotInput>;
  return ledger.recordCreditSnapshot({
    software: String(payload.software ?? 'unknown'),
    provider: String(payload.provider ?? 'unknown'),
    balance: Number(payload.balance) || 0,
    unit: String(payload.unit ?? 'points'),
    source: payload.source === 'adapter' || payload.source === 'points-rule' ? payload.source : 'manual',
    note: typeof payload.note === 'string' ? payload.note : null,
    time: typeof payload.time === 'string' ? payload.time : undefined,
  });
});
ipcMain.handle('molens:credit-event', async (_event, input: unknown) => {
  const payload = (input && typeof input === 'object' ? input : {}) as Partial<CreditEventInput>;
  return ledger.recordCreditEvent({
    software: String(payload.software ?? 'unknown'),
    provider: String(payload.provider ?? 'unknown'),
    delta: Number(payload.delta) || 0,
    reason: payload.reason === 'grant' || payload.reason === 'reset' ? payload.reason : 'consume',
    refEventId: typeof payload.refEventId === 'string' ? payload.refEventId : null,
    basis: payload.basis === 'reported' || payload.basis === 'priced' || payload.basis === 'estimated' ? payload.basis : null,
    time: typeof payload.time === 'string' ? payload.time : undefined,
  });
});

ipcMain.handle('molens:sources-get', async () => sourceDoc);
ipcMain.handle('molens:sources-list', async () => listSources(sourceDoc, await discoverLocalSources()));
ipcMain.handle('molens:sources-discover', async () => discoverLocalSources());
ipcMain.handle('molens:sources-detailed', async () => discoverLocalSourcesDetailed());
ipcMain.handle('molens:sources-save', async (_event, doc: unknown) => {
  const input = (doc && typeof doc === 'object' ? doc : {}) as Partial<SourceDoc>;
  sourceDoc = await saveSourceDoc(dataDir, {
    version: input.version ?? sourceDoc.version,
    custom: Array.isArray(input.custom) ? input.custom : sourceDoc.custom,
    enabledCandidates: Array.isArray(input.enabledCandidates) ? input.enabledCandidates : sourceDoc.enabledCandidates,
  });
  return listSources(sourceDoc, await discoverLocalSources());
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
  lastIngest,
}));

/**
 * 自动采集一轮（后台轮询）。
 * 通知策略：**只在真的有新增、或失败状态发生变化时才通知**——
 * 同一个错误 15s 一轮反复报会把通知变成噪音，用户反而不再看。
 */
function runAutoIngest(): void {
  const prevError = lastIngestError;
  void ingestOnce().then(result => {
    const inserted = insertedOf(result);
    if (inserted > 0) {
      void pushNotification({ kind: 'ingest', level: 'success', title: '采集完成', detail: `新增 ${inserted} 条` });
    }
  }).catch(error => {
    console.error('[molens] 采集失败:', (error as Error).message);
    const message = (error as Error).message;
    if (message !== prevError) {
      void pushNotification({ kind: 'ingest', level: 'error', title: '采集失败', detail: message });
    }
  });
}

function resetIngestTimer(): void {
  if (ingestTimer) clearInterval(ingestTimer);
  autoIngestMs = settings.ingestIntervalSec * 1000;
  ingestTimer = setInterval(() => runAutoIngest(), autoIngestMs);
}

ipcMain.handle('molens:settings-save', async (_event, input: unknown) => {
  const patch = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const saved = await saveSettings(dataDir, {
    retentionDays: clampRetentionDays(patch.retentionDays ?? settings.retentionDays),
    defaultPricingMode: clampPricingMode(patch.defaultPricingMode ?? settings.defaultPricingMode),
    sourceNavLayout: clampSourceNavLayout(patch.sourceNavLayout ?? settings.sourceNavLayout),
    priceUnit: clampPriceUnit(patch.priceUnit ?? settings.priceUnit),
    timePrecision: clampTimePrecision(patch.timePrecision ?? settings.timePrecision),
    followCurrentTime: patch.followCurrentTime === undefined ? settings.followCurrentTime : patch.followCurrentTime === true,
    ingestIntervalSec: clampIngestInterval(patch.ingestIntervalSec ?? settings.ingestIntervalSec),
    showLatency: patch.showLatency === undefined ? settings.showLatency : patch.showLatency !== false,
    colorSlots: patch.colorSlots === undefined ? settings.colorSlots : (patch.colorSlots as Record<string, number>),
    calendarFollowWindow: patch.calendarFollowWindow === undefined ? settings.calendarFollowWindow : patch.calendarFollowWindow === true,
    calendarIntensityMetric: patch.calendarIntensityMetric === 'calls' || patch.calendarIntensityMetric === 'cost'
      ? patch.calendarIntensityMetric : settings.calendarIntensityMetric,
    sourceSort: patch.sourceSort === 'name' || patch.sourceSort === 'calls' ? patch.sourceSort : settings.sourceSort,
    sourceRailWidth: patch.sourceRailWidth === undefined ? settings.sourceRailWidth
      : Math.min(280, Math.max(140, Math.round(Number(patch.sourceRailWidth) || 158))),
    closeBehavior: clampCloseBehavior(patch.closeBehavior ?? settings.closeBehavior),
    uiScale: clampUiScale(patch.uiScale ?? settings.uiScale),
    healthDegradedThreshold: patch.healthDegradedThreshold === undefined ? settings.healthDegradedThreshold
      : (Number(patch.healthDegradedThreshold) >= 0 && Number(patch.healthDegradedThreshold) <= 1
        ? Math.round(Number(patch.healthDegradedThreshold) * 100) / 100 : settings.healthDegradedThreshold),
    keepRawPayload: patch.keepRawPayload === undefined ? settings.keepRawPayload : patch.keepRawPayload === true,
    onboarded: patch.onboarded === undefined ? settings.onboarded : patch.onboarded === true,
  });
  Object.assign(settings, saved);
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
  ledger.setKeepRawPayload(settings.keepRawPayload);
  resetIngestTimer();
  return { ...settings, lastIngest };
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
  capabilities: ['ledger', 'ledger-health', 'ledger-summary', 'ledger-credits'],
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
  runAutoIngest();
  autoIngestMs = settings.ingestIntervalSec * 1000;
  ingestTimer = setInterval(() => runAutoIngest(), autoIngestMs);
  // 清理（6h 一轮）：明细按保留天数删，已消费的旧缓冲文件尝试回收
  cleanupTimer = setInterval(() => {
    void cleanupOnce().catch(error => console.error('[molens] 清理失败:', (error as Error).message));
  }, AUTO_CLEANUP_MS);
  startupPromise = (async () => {
    // 端点就绪后登记实际端口；监听失败诚实降级为 port 0。
    try {
      const handle = await startLedgerEndpoints({ ledger, port: PORT, portEnd: PORT_END, token: endpointToken, healthThreshold: settings.healthDegradedThreshold });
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

