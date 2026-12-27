// 墨镜 MoLens 主进程：窗口 + IPC + 自动采集 + 账本端点 + registry 互见。
// 采集/账本在 main 进程内跑（家族决定：不 fork service——账本是轻量旁路，多一层进程只会多一处故障面）。

import { app, BrowserWindow, ipcMain, nativeTheme } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineCapability, register, heartbeat, unregister, productDir, atomicWrite } from '@mofamily/kernel';
import { Ledger } from '../core/ledger.ts';
import { ingestInbound, inboundDirOf, type IngestResult } from '../core/ingest.ts';
import { ingestMofang, type MofangIngestResult } from '../core/sources/mofang.ts';
import { ingestDsh, type DshIngestResult } from '../core/sources/dsh.ts';
import { ingestCustomSources, type CustomIngestResult } from '../core/sources/custom.ts';
import { ADAPTERS, probeAdapters, type AdapterResult } from '../core/sources/adapters/index.ts';
import { homeOf, appDataOf } from '../core/sources/env-paths.ts';
import { loadSettings, saveSettings, clampRetentionDays, clampPricingMode, clampSourceNavLayout, clampPriceUnit, clampTimePrecision, clampIngestInterval, RETENTION_DEFAULT, RETENTION_MIN, RETENTION_MAX } from '../core/settings.ts';
import { findRule, type PriceRule } from '../core/pricing.ts';
import { mergePricing, defaultPricingDoc } from '../core/default-pricing.ts';
import { validateTemplate, exportTemplate, previewImport, type ImportStrategy, type PricingTemplateV1 } from '../core/pricing-template.ts';
import { pruneEvents, pruneInboundFiles, planInboundCleanup, cleanupCutoff, type CleanupResult } from '../core/cleanup.ts';
import { startLedgerEndpoints, ensureToken, type EndpointHandle } from '../core/endpoints.ts';
import type { EventFilter, SummaryOptions, CreditSnapshotInput, CreditEventInput } from '../core/ledger.ts';
import { loadPricing, savePricing, type PricingDoc } from '../core/pricing.ts';
import { loadSourceDoc, saveSourceDoc, discoverLocalSources, discoverLocalSourcesDetailed, listSources, type SourceDoc } from '../core/sources/registry.ts';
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
// 一次性迁移：仅在 purge 成功时落标记，失败则下次启动重试，绝不因标记提前写入而永久跳过历史补齐
const migrations: Array<[string, () => Promise<number>]> = [
  ['gcswitch-purged.json', () => ledger.purgeSource('gcswitch')],
  ['zcode-rollout-purged.json', () => ledger.purgeLegacyZcode()],
  ['marvis-estimate-purged.json', () => ledger.purgeSource('marvis')],
  ['lingxi-dualpath-purged.json', () => ledger.purgeSource('lingxi')],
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
let sourceDoc: SourceDoc = await loadSourceDoc(dataDir);
const endpointToken = await ensureToken(path.join(dataDir, 'token'));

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
type IngestSummary = IngestResult & {
  mofang?: MofangIngestResult | { ok: false; error: string };
  dsh?: DshIngestResult | { ok: false; error: string };
  custom?: CustomIngestResult;
  adapters?: Array<{ id: string } & AdapterResult>;
};
let ingestInFlight: Promise<IngestSummary> | null = null;
async function ingestOnce(): Promise<IngestSummary> {
  if (ingestInFlight) return ingestInFlight;
  ingestInFlight = doIngest().then(result => {
    lastIngest = {
      at: new Date().toISOString(), ok: true,
      inserted: result.inserted
        + (result.mofang && 'inserted' in result.mofang ? result.mofang.inserted : 0)
        + (result.dsh && 'inserted' in result.dsh ? result.dsh.inserted : 0)
        + (result.custom?.inserted ?? 0)
        + (result.adapters ?? []).reduce((sum, a) => sum + a.inserted, 0),
      duplicates: result.duplicates + (result.custom?.duplicates ?? 0),
      badLines: result.badLines + (result.custom?.badLines ?? 0),
      adapters: (result.adapters ?? []).map(a => ({ id: a.id, ok: a.ok, inserted: a.inserted, rows: a.rows })),
    };
    return result;
  }).catch(error => {
    lastIngest = { at: new Date().toISOString(), ok: false, inserted: 0, duplicates: 0, badLines: 0, error: (error as Error).message };
    throw error;
  }).finally(() => { ingestInFlight = null; });
  return ingestInFlight;
}
async function doIngest(): Promise<IngestSummary> {
  const result = await ingestInbound({ dataDir, ledger });
  // 墨坊源（T4.1）：读 ~/.mofang/sessions.db 增量。墨坊没装是常态——失败静默进 mofang 字段给 UI。
  const mofang = await ingestMofang({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  // DSH 源（V17）：读 ~/.dsh/dsh-usage/usage-ledger.json 日聚合增量。没装 DSH 同样是常态。
  const dsh = await ingestDsh({ dataDir, ledger }).catch(error => ({ ok: false as const, error: (error as Error).message }));
  // L4 自定义来源：用户配置的只读 JSONL/JSON 路径。
  const custom = await ingestCustomSources({ dataDir, ledger, configs: sourceDoc.custom });
  // L3 专用适配器：WorkBuddy / Claude Code 等实测格式，全部只读。
  const adapters: Array<{ id: string } & AdapterResult> = [];
  for (const adapter of ADAPTERS) {
    const located = await adapter.locate().catch(() => null);
    if (!located) continue;
    const res = await adapter.collect({
      ledger, stateFile: path.join(dataDir, `${adapter.id}-state.json`), file: located,
    }).catch(error => ({ ok: false as const, error: (error as Error).message, emitted: 0, inserted: 0, duplicates: 0, rows: 0 }));
    adapters.push({ id: adapter.id, ...res });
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
    limit: typeof input.limit === 'number' ? input.limit : 200,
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
      const suggested = findRule(defaults, row) ?? null;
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
  catch (e) { return { ok: false, errors: [`E_JSON: ${(e as Error).message}`] }; }
  const result = validateTemplate(parsed);
  if (!result.ok) return result;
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
  return { ok: true, added: preview.added, overwritten: preview.overwritten, skipped: preview.skipped, version: pricing.version };
});

ipcMain.handle('molens:ingest-status', async () => lastIngest);

/** 单来源采集：只跑指定适配器/数据源，状态独立回显；顶栏「立即采集」仍为全量。 */
const sourceStates: Record<string, { status: 'collecting' | 'collected' | 'failed'; at: string; inserted: number; error?: string }> = {};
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
        const res = await adapter.collect({ ledger, stateFile: path.join(dataDir, `${id}-state.json`), file: located });
        inserted = res.inserted;
        duplicates = res.duplicates;
        rows = res.rows;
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

function resetIngestTimer(): void {
  if (ingestTimer) clearInterval(ingestTimer);
  autoIngestMs = settings.ingestIntervalSec * 1000;
  ingestTimer = setInterval(() => {
    void ingestOnce().catch(error => console.error('[molens] 采集失败:', (error as Error).message));
  }, autoIngestMs);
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
  });
  Object.assign(settings, saved);
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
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
  void ingestOnce().catch(error => console.error('[molens] 首轮采集失败:', (error as Error).message));
  autoIngestMs = settings.ingestIntervalSec * 1000;
  ingestTimer = setInterval(() => {
    void ingestOnce().catch(error => console.error('[molens] 采集失败:', (error as Error).message));
  }, autoIngestMs);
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

