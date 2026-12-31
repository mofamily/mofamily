// 墨镜 MoLens 主进程：窗口 + IPC + 自动采集 + 账本端点 + registry 互见。
// 采集/账本在 main 进程内跑（家族决定：不 fork service——账本是轻量旁路，多一层进程只会多一处故障面）。

import { app, BrowserWindow, ipcMain, nativeTheme, shell, Notification } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

// Windows 控制台 UTF-8 输出：WebStorm Run 控制台/IDEA 控制台默认 GBK（代码页 936），
// Node.js 默认按系统代码页输出——UTF-8 中文变乱码。
// 用子进程执行 chcp 65001 把当前控制台代码页切到 UTF-8（WebStorm 控制台同样受影响）。
if (process.platform === 'win32') {
  try { execSync('chcp 65001', { stdio: 'ignore', windowsHide: true }); } catch { /* 非控制台环境忽略 */ }
  process.stdout?.setEncoding?.('utf8');
  process.stderr?.setEncoding?.('utf8');
}
import { defineCapability, register, heartbeat, unregister, productDir, atomicWrite } from '@mofamily/kernel';
import { Ledger } from '../core/ledger.ts';
import { ingestInbound, inboundDirOf, type IngestResult } from '../core/ingest.ts';
import { ingestMofang, locateMofangDataDir, type MofangIngestResult } from '../core/sources/mofang.ts';
import { ingestDsh, locateDshDir, type DshIngestResult } from '../core/sources/dsh.ts';
import { ingestCustomSources, type CustomIngestResult } from '../core/sources/custom.ts';
import { readDoubaoLocalInfo } from '../core/sources/doubao.ts';
import { ADAPTERS, probeAdapters, type AdapterResult } from '../core/sources/adapters/index.ts';
import { writeCursorState, type CursorState } from '../core/sources/adapters/state.ts';
import type { CallEvent } from '@mofamily/kernel';
import { homeOf, appDataOf } from '../core/sources/env-paths.ts';
import { startTraeArchiveWatcher, discoverTraeCacheRoots, listTraeJsonlFiles, type TraeArchiveWatcher } from '../core/sources/trae-archive.ts';
import { loadSettings, saveSettings, clampRetentionDays, clampPricingMode, clampSourceNavLayout, clampPriceUnit, clampTokenNumberUnit, clampTimePrecision, clampIngestInterval, clampCloseBehavior, clampUiScale, clampCostCurrency, clampCacheHitRateMode, clampIngestHistoryRetentionDays, RETENTION_DEFAULT, RETENTION_MIN, RETENTION_MAX } from '../core/settings.ts';
import { mergePricing } from '../core/default-pricing.ts';
import { pruneEvents, pruneInboundFiles, planInboundCleanup, cleanupCutoff, type CleanupResult } from '../core/cleanup.ts';
import { planTraeArchiveCleanup, pruneTraeArchiveFiles } from '../core/sources/trae-archive.ts';
import { startLedgerEndpoints, ensureToken, type EndpointHandle } from '../core/endpoints.ts';
import { registerPricingIpc } from './pricing-ipc.ts';
import { registerLedgerTransferIpc } from './ledger-transfer.ts';
import { registerCreditsIpc } from './credits-ipc.ts';
import { clampDays, sanitizeEventFilter, sanitizeSummaryOptions } from '../core/query-filter.ts';
import { normalizeLocalRange } from '../core/ledger-time.ts';
import { SerialQueue } from '../core/ingest-queue.ts';
import { loadPricing, type PricingDoc } from '../core/pricing.ts';
import { loadSourceDoc, saveSourceDoc, discoverLocalSources, discoverLocalSourcesDetailed, listSources, type SourceDoc } from '../core/sources/registry.ts';
import { loadNotifications, saveNotifications, upsertNotification, markRead, unreadCount, type AppNotification, type NotificationKind, type NotificationLevel } from '../core/notifications.ts';
import { createTray, windowIconPath, type AppTray } from './tray.ts';
import { taskbarIsDark, readTaskbarIsDark } from './shell-theme.ts';
import { buildIngestReport, ingestReportDetail } from '../core/ingest-report.ts';
import { sourceLabel } from '../core/source-labels.ts';
import { initLog, logInfo, logError, logsDirOf, currentLogFile, readRecentLog, flushLog } from './log.ts';

const PORT = 31330; // 统一规范号段：墨镜 31330，占用时顺序探测至 31349
const PORT_END = 31349;
let autoIngestMs = 30_000;
const AUTO_CLEANUP_MS = 6 * 60 * 60 * 1000; // 清理 6 小时一轮——保留天数是天级概念，不必频繁
// Windows 打包态：AUMID 与 electron-builder appId 对齐，系统通知点击才能回到本应用（开发态沿用 Electron 默认）。
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('cn.mofamily.molens');

let window: BrowserWindow | null = null;
let tray: AppTray | null = null;
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) {
  app.quit();
  process.exit(0);
}
app.on('second-instance', () => {
  showWindow();
});

/** 数据根：%APPDATA%\MoFamily\molens；MOLENS_DATA_DIR 可覆盖（测试/verify-ui 隔离）。 */
const dataDir = process.env.MOLENS_DATA_DIR || productDir('molens');
// 运行日志：<dataDir>/logs/molens-YYYY-MM-DD.log（保留 7 天）；启动后先落一行，后面每个关键步骤都会记
await initLog(dataDir);
const bootAt = new Date().toISOString();
const mainScriptStat = await fs.stat(path.join(__dirname, 'index.js')).catch(() => null);
logInfo('boot', `启动 · pid=${process.pid} · 版本=${app.getVersion()} · 数据目录=${dataDir}`
+ (mainScriptStat ? ` · 主进程脚本改于 ${mainScriptStat.mtime.toISOString()}（重启后这行会变，可用来确认真的换上了新代码）` : ''));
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
// 每项可带第三列「受影响来源」：迁移执行成功后作废这些来源的源指纹与游标 ⇒ 下一轮重读（幂等，不会重复计数）。
const invalidatedSources = new Set<string>();
const migrations: Array<[string, () => Promise<number>, string[]?]> = [
  // 注：这三条删的是**适配器来源**的行 ⇒ 必须同时作废该来源的指纹/游标，
  // 否则「删了行但指纹没变 + 游标还在」⇒ 下一轮被门控跳过 ⇒ 被删的历史永远采不回来
  // （2026-12-28 修：原先这三条没有第三列）。
  ['gcswitch-purged.json', () => ledger.purgeSource('gcswitch')],
  ['zcode-rollout-purged.json', () => ledger.purgeLegacyZcode(), ['zcode']],
  ['marvis-estimate-purged.json', () => ledger.purgeSource('marvis'), ['marvis']],
  ['lingxi-dualpath-purged.json', () => ledger.purgeSource('lingxi'), ['lingxi']],
  // 2026-12-27：WPS 灵犀汇总事件重复计量（turn.end / llm.request / component.end / tool.response
  // 与 llm.response 重复计入，当天整整多算一倍）——只删明确的汇总/请求侧行。
  ['lingxi-aggregate-purged.json', () => ledger.purgeLingxiAggregates(), ['lingxi']],
  // 2026-12-27：五款 SQLite 适配器改用**稳定行键**（来源自己的行 id）⇒ 主键不再随内容变化，
  // 上游把同一行更新了（请求 running→completed、token 补齐）时走 upsert 更新而不是新插一行。
  // 旧行的主键是内容 hash ⇒ 与新的稳定主键不同会重复 ⇒ 这里先清一次，下轮按新主键重采（幂等）。
  ['sqlite-stablekey-purged.json', () => ledger.purgeSources(['cagent', 'zcode', 'marvis', 'qoder', 'lingma']), ['cagent', 'zcode', 'marvis', 'qoder', 'lingma']],
  // 2026-12-28：WPS 灵犀与商汤小浣熊拆成两个来源（原先被并成 'lingxi' 一行）。
  // 这里**清空 'lingxi' 全部历史行**（旧判据靠 raw_payload 标记，而 keepRawPayload 默认已改 false
  // ⇒ 会漏删 496 行 ⇒ 小浣熊被算两遍），并作废两个来源的游标/指纹 ⇒ 下一轮按新适配器重采（源文件都在）。
  ['lingxi-raccoon-purged.json', () => ledger.purgeLingxiRows(), ['lingxi', 'xiaohuanxiong']],
  // 2026-12-28：events 新增 dedupe_key / stable_key 两列（导出→导入要能复算主键）。
  // 老行这两列是 NULL ⇒ 导出文件的 id 还原不出来 ⇒ 会被当坏行拒绝。
  // 做法：一次性删掉各适配器游标 ⇒ 下一轮把源文件重读一遍（同一事件 id 不变 ⇒ upsert 只补列，不新增行）。
  ['event-keys-backfilled.json', async () => {
    let removed = 0;
    for (const adapter of ADAPTERS) {
      const file = path.join(dataDir, `${adapter.id}-state.json`);
      if (await fs.stat(file).catch(() => null)) { await fs.rm(file, { force: true }).catch(() => {}); removed++; }
    }
    return removed;
  }, ADAPTERS.map(a => a.id)],
  // 2026-12-28：MiniMax 的 cacheRead 实测是**会话内累计值**（单调递增），旧适配器按行直存
  // ⇒ 缓存读被重复计几十到几百倍（近 7 天实测 input 5.7M vs cacheRead 961.0M，比值中位数 254；
  // 连带把「可计费输入」算成 0、KPI「含缓存读总消耗」虚高 0.96B）。
  // 新适配器把累计值换算成每次调用的增量 ⇒ 主键（内容 hash）变了 ⇒ 先清旧行，
  // 并作废 minimax 的游标/指纹 ⇒ 下一轮按新主键重采（幂等）。
  ['minimax-cache-delta-purged.json', async () => {
    const a = await ledger.purgeSource('minimax');
    const b = await ledger.purgeSource('autoclaw');
    return a + b;
  }, ['minimax', 'autoclaw']],
  // 2026-12-28（晚）：DSH 三重口径修正——tokensOut 不再并入 reasoning、缓存读/写/推理从当日累计改
  // 为差额（旧口径缓存重复计、命中率虚高）⇒ 事件主键（内容 hash）变了。
  // 清空 dsh 全部旧行并作废 dsh-state.json（invalidatedSources 会删）⇒ 下一轮 ingestDsh 无 state
  // ⇒ 全量回填（源 usage-ledger.json 的 days 是真历史聚合，都在本机）⇒ 历史按新口径重建，不重不漏。
  ['dsh-cache-delta-purged.json', () => ledger.purgeSource('dsh'), ['dsh']],
  // 2026-12-28：AtomCode 适配器改为精确 usage——读 sessions/*/*.events 每轮 usage（prompt/completion/cached）
  // 与旧会话 .meta turn_stats/.jsonl；旧的 datalog/bill-* estimated_tokens 只是上下文估算（非实际消耗）。
  // 口径与事件主键都变了 ⇒ 清空旧 atomcode 行并作废游标/指纹 ⇒ 下一轮按新口径全量回填历史（源文件都在本机，幂等）。
  ['atomcode-exact-purged.json', () => ledger.purgeSource('atomcode'), ['atomcode']],
  // 2026-12-28：AtomCode 补齐旧会话 .snapshot 逐轮用量（54683ebe/7f0544e0/7fedbcc4）、events 压缩段回退
  // .index turn_stats（001f50bc 27 轮）、模型从 snapshot System prompt 还原。旧口径：7fedbcc4 只入 jsonl
  // 最后一轮 4 条（实际 snapshot 107 条），001f50bc 漏 27 轮 ⇒ 清空旧行并作废游标/指纹，下一轮全量重建（幂等）。
  ['atomcode-snapshot-complete-purged.json', () => ledger.purgeSource('atomcode'), ['atomcode']],
  // 2026-12-28（实测 16 款适配器时发现）：
  //  · qwen：真实用量行是平铺字段（qwen-code.api_response），旧 extract 只从字典取 cacheRead/reasoning ⇒ 恒为 null
  //    （账本 367 条 tcr 全 0，实测 195 行有缓存命中、合计 11,654,457）。修好后需重采一次把缓存读/推理补上；
  //    dedupeKey 未变（仍是 qwen:<row.uuid>）⇒ 清行 + 作废游标/指纹后重读，不重复。
  //  · claude：4 条 `model:"<synthetic>"` 全 0 token 行以前也入账 ⇒ 改为全 0 行不造事件 ⇒ 清掉这 4 条旧行。
  //  · autoclaw：372 条里有 4 条全 0 token 行（3 条 404 error + 1 条 delivery-mirror）⇒ 同上，清行后重采。
  //    已核对：probe 全量读出的 372 个 dedupeKey 与账本现有 372 个完全一致 ⇒ 重采不会丢行。
  ['qwen-cache-purged.json', () => ledger.purgeSource('qwen'), ['qwen']],
  // 2026-12-30：千问客户端（qianwen）新模型条目带 cache_creation_input_tokens（缓存写，如 38656/256/32000）；
  // 首版适配器只映射 cache_read ⇒ 新事件的缓存写漏记。清空 qianwen 行并作废游标/指纹 ⇒ 下一轮全量重读
  // （dedupeKey 不变，幂等回填，不重复计数）。
  ['qianwen-cache-write-purged.json', () => ledger.purgeSource('qianwen'), ['qianwen']],
  ['claude-zero-purged.json', () => ledger.purgeSource('claude'), ['claude']],
  ['autoclaw-zero-purged.json', () => ledger.purgeSource('autoclaw'), ['autoclaw']],
  // 2026-12-28（实测对账时发现）：minimax 有 4 条「累计值回退（新一轮 run 的首行）」被旧版 delta 记成了 0
  // （旧口径 raw<prev 记 0，现口径按新一轮从 0 起算 = raw）：账本 tcr 0 vs 全量重读 9984/80384/1609/5120。
  // dedupeKey 未变（message_id）⇒ 清行 + 作废游标/指纹后重读即可修正（已核对 1557 个 key 与账本完全一致）。
  ['minimax-reset-cache-purged.json', () => ledger.purgeSource('minimax'), ['minimax']],
  // 2026-12-30（实测校正）：MiniMax 的 `usage.cacheRead` 是**每次调用的真实缓存读**（per-call），
  // 不是会话内累计值。证据（本机 messages.jsonl 实测）：
  //   · 行内恒等式 totalTokens == input + output + cacheRead 1689/1689 行成立；
  //   · cacheRead(i) ≈ input(i-1) + cacheRead(i-1)（上一轮完整上下文）1663/1674（99%）；
  //   · cacheRead > totalTokens 的行 0/1689（单次值不可能超过 total）；
  //   · 692 行会话 raw_sum(cacheRead)=292M vs 最后一行上下文 791K ⇒ 比值 369.6（每轮都在重读整个上下文）。
  // 旧适配器（cumulative-cache 的 delta）把 499M 压成 4.2M（错 117 倍）⇒ 必须清旧行重采。
  // AutoClaw 不同：它的 cacheRead 才是 run 内累计值（cacheRead > contextTokens 111/125 行）⇒ 保留差分。
  ['minimax-per-call-cache-purged.json', () => ledger.purgeSource('minimax'), ['minimax']],
  // 2026-12-28（全适配器验证发现）：iflow / pi 适配器原先没过滤零 token 行（源里 usage 全 0 也造事件）
  // ⇒ 账本里留了 7 条 iflow + 2 条 pi 的零 token 脏行。现在已按其它适配器口径改为全 0 行不造事件，
  // 这里只清掉这两款的零 token 旧行（不动有 token 的行），并作废游标/指纹 ⇒ 下一轮重读。
  ['iflow-pi-zero-token-purged.json', () => ledger.purgeZeroTokenRows(['iflow', 'pi']), ['iflow', 'pi']],
  // 2026-12-28（全适配器验证发现）：workbuddy 的 model-usage 行 / autoclaw 旧版 session 文件行内不带
  // sessionId（上游只在 message 行写）⇒ 账本里 6 条 workbuddy + 58 条 autoclaw 的 session_id 为 NULL。
  // 适配器已补「按文件路径/文件名回退推断」；但源文件没变、指纹门控会跳过 ⇒ 需作废这两款的游标/指纹，
  // 让下一轮全量重读（dedupeKey 未变 ⇒ 只 upsert 补 session_id，不新增行）。
  ['wb-autoclaw-sessionid-backfilled.json', async () => 0, ['workbuddy', 'autoclaw']],
  // 2026-12-30：Trae 适配器最初写死 `model:'unknown'`（token_usage 行没有模型字段，模型名在
  // 另一个 `model_config` 事件里）⇒ 修复前采的 110 条全记成 unknown。用户确认当时用的都是
  // `deepseek-v4.1-flash-1214__max`（模型名已从缓存文件实测确认）⇒ 一次性回填历史行。
  ['trae-model-backfilled.json', () => ledger.backfillModel('trae', 'deepseek-v4.1-flash-1214__max'), ['trae']],
];
for (const [flagName, run, sources] of migrations) {
  const flag = path.join(dataDir, flagName);
  if (await fs.stat(flag).catch(() => null)) continue;
  try {
    const removed = await run();
    await atomicWrite(flag, JSON.stringify({ removed, at: new Date().toISOString() }));
    for (const id of sources ?? []) invalidatedSources.add(id);
    logInfo('migrate', `一次性迁移 ${flagName} 执行完成 · 清理 ${removed} 条${sources?.length ? ` · 作废来源 ${sources.join('/')}` : ''}`);
  } catch (e) {
    logError('migrate', `一次性迁移 ${flagName} 失败，下次启动重试：${(e as Error).message}`);
  }
}
const settings = await loadSettings(dataDir);
let pricing: PricingDoc = await loadPricing(dataDir);
ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
logInfo('pricing', `费率表已载入 · 规则 ${pricing.rules.length} 条 · 版本 v${pricing.version} · 默认价目模式=${settings.defaultPricingMode}`);
// 2026-12-28：成本快照改为「入库即定价」。老账本里的成本原本是查询时现算的 ⇒ 一次性按「事件时间」把快照落库，
// 之后改价 / 规则过期只影响新入库事件；要改历史由用户在费率页显式点「重算历史成本」。只在成功时落标记。
const pricingBackfillFlag = path.join(dataDir, 'pricing-snapshot-backfilled.json');
if (!(await fs.stat(pricingBackfillFlag).catch(() => null))) {
  try {
    const summary = await ledger.recalcPricing({ days: 0 });
    await atomicWrite(pricingBackfillFlag, JSON.stringify({ at: new Date().toISOString(), ...summary }));
    logInfo('pricing', `成本快照回填完成 · 扫描 ${summary.scanned} 条 · 更新 ${summary.changed} 条 · 仍缺价目 ${summary.missing} 条`);
  } catch (error) {
    logError('pricing', `成本快照回填失败，下次启动重试：${(error as Error).message}`);
  }
}
// 默认不留原始负载（体积/写入放大/隐私）；用户可在设置里打开
ledger.setKeepRawPayload(settings.keepRawPayload);
let sourceDoc: SourceDoc = await loadSourceDoc(dataDir);
const endpointToken = await ensureToken(path.join(dataDir, 'token'));
logInfo('boot', `账本就绪 · 事件 ${ledger.countEvents({ days: 0 })} 条 · 适配器 ${ADAPTERS.length} 款 · 自动采集间隔 ${settings.ingestIntervalSec}s · 保留 ${settings.retentionDays} 天`);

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
    logError('notify', `通知落盘失败：${(error as Error).message}`);
  }
  try {
    window?.webContents.send('molens:notifications-changed', notificationPayload());
  } catch { /* 窗口还没起来 */ }
}

/**
 * 系统通知（Windows 托盘气泡）：只在窗口没聚焦时弹，窗口激活时站内通知就够了。
 * 采集是高频动作（自动轮询），所以同一标题的连续系统通知用 lastSystemNotifyAt 节流，
 * 避免 30 秒一轮把系统托盘刷爆。
 */
let lastSystemNotifyAt = 0;
const SYSTEM_NOTIFY_THROTTLE_MS = 30_000;
/** 持有正在显示的系统通知引用：局部变量会被 GC ⇒ click 监听丢失、点了没反应（Windows 常见坑）。 */
const liveSystemNotifications = new Set<Notification>();
function notifySystem(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    const now = Date.now();
    if (now - lastSystemNotifyAt < SYSTEM_NOTIFY_THROTTLE_MS) return;
    lastSystemNotifyAt = now;
    const notification = new Notification({ title, body, silent: false });
    liveSystemNotifications.add(notification);
    let released = false;
    let timer: NodeJS.Timeout | null = null;
    const release = () => {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      timer = null;
      liveSystemNotifications.delete(notification);
    };
    notification.on('click', () => { release(); showWindow(); });
    notification.on('close', release);
    notification.on('failed', release);
    // 兜底：通知长期无人点击（留在通知中心）也不无限持有引用
    timer = setTimeout(release, 10 * 60_000);
    timer.unref?.();
    notification.show();
  } catch (error) {
    logError('notify', `系统通知失败：${(error as Error).message}`);
  }
}
/** 窗口是否处于激活状态：有窗口、可见、且聚焦。 */
function isWindowActive(): boolean {
  return Boolean(window && !window.isDestroyed() && window.isVisible() && window.isFocused());
}
/** 采集结果通知：窗口激活只走站内，未激活追加系统通知。 */
function notifyIngestResult(title: string, detail: string, level: NotificationLevel): void {
  if (!isWindowActive()) notifySystem(`墨镜 · ${title}`, detail);
}

let registryInstanceId = '';
let heartbeatTimer: NodeJS.Timeout | null = null;
let heartbeatPending: Promise<unknown> | null = null;
let startupPromise: Promise<void> | null = null;
let ingestTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let traeArchiveWatcher: TraeArchiveWatcher | null = null;
let lastTraeArchiveLogAt = 0;
let endpoints: EndpointHandle | null = null;
let lastCleanup: { at: string; removedEvents: number } | null = null;
let lastIngest: {
  at: string; ok: boolean; inserted: number; duplicates: number; badLines: number; error?: string;
  adapters?: Array<{ id: string; ok: boolean; inserted: number; rows: number }>;
} | null = null;
/** 上一轮采集的错误信息：用于「失败只在状态变化时通知」，避免同一个错误反复刷屏。 */
let lastIngestError = '';
const WCO_LIGHT = { color: '#FFFFFF', symbolColor: '#65716C', height: 52 };
const WCO_DARK = { color: '#1C211E', symbolColor: '#A7B0AA', height: 52 };
function applyWcoTheme(dark: boolean): void {
  try { window?.setTitleBarOverlay(dark ? WCO_DARK : WCO_LIGHT); } catch { /* 非 WCO 宿主静默 */ }
}

/** 任务栏深浅（Windows 按 SystemUsesLightTheme；与 nativeTheme 的「应用深浅」分开）。
 *  自定义颜色模式（Windows 深色 + 应用浅色）下任务栏是黑的但 nativeTheme 说浅色 ⇒
 *  托盘/任务栏图标必须按这个值选，否则黑图标落在黑任务栏上几乎看不见。 */
let taskbarDark = false;
let taskbarThemeTimer: NodeJS.Timeout | null = null;
function applyTaskbarTheme(dark: boolean): void {
  if (dark === taskbarDark) return;
  taskbarDark = dark;
  tray?.refreshIcon();
  const nextIcon = windowIconPath(dark);
  if (nextIcon) {
    try { window?.setIcon(nextIcon); } catch { /* 窗口未创建/平台不支持静默 */ }
  }
}
function syncTaskbarTheme(): void {
  applyTaskbarTheme(taskbarIsDark());
}
/** 低频异步校准：Windows 自定义模式下只改任务栏深浅时 nativeTheme.updated 不一定触发。 */
function startTaskbarThemeWatch(): void {
  if (taskbarThemeTimer) return;
  taskbarDark = taskbarIsDark();
  logInfo('boot', `任务栏图标主题：${taskbarDark ? '深色任务栏 → 亮色图标/浅色托盘线条' : '浅色任务栏 → 深墨图标/深色托盘线条'} · 应用主题=${nativeTheme.shouldUseDarkColors ? '深色' : '浅色'}`);
  taskbarThemeTimer = setInterval(() => {
    void readTaskbarIsDark().then(dark => applyTaskbarTheme(dark)).catch(() => {});
  }, 15_000);
  taskbarThemeTimer.unref();
}

function showWindow(): void {
  syncTaskbarTheme();
  if (!window || window.isDestroyed()) {
    createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  if (process.platform === 'win32') {
    // Windows 前台锁：后台进程仅 show()+focus() 常常只闪任务栏、不把窗口带到最前
    // （系统通知点击/托盘点击/二次启动都反馈「当前界面没变」）。
    // 临时置顶 + moveTop + focus 再取消置顶，强制把墨镜窗口提到最前。
    try {
      window.setAlwaysOnTop(true);
      window.show();
      window.moveTop();
      window.focus();
      window.setAlwaysOnTop(false);
    } catch { /* 窗口刚销毁时忽略，下次点击重试 */ }
  } else {
    window.show();
    window.focus();
  }
  try { app.focus({ steal: true }); } catch { /* 非 macOS 忽略 */ }
  try { window.flashFrame(false); } catch { /* 窗口不存在则忽略 */ }
}

function createWindow(): void {
  taskbarDark = taskbarIsDark();
  const icon = windowIconPath(taskbarDark);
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
      // 保持 sandbox:false：electron-vite 的 preload 产物是 ESM（.mjs），Electron 沙箱 preload 仅支持 CommonJS；
      // 渲染层只用 contextBridge 暴露的 IPC API（nodeIntegration 默认 false），并已加 CSP 限制远程脚本。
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
        if (!ok) logError('boot', 'preload 桥未建立：window.molens 不存在——检查 out/preload/index.mjs 与 webPreferences.preload 路径');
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
/** 采集串行队列（P2-9）：全量采集与单来源采集共用，避免交错读写账本/游标/指纹。 */
const ingestQueue = new SerialQueue();
/** 采集新增条数（全来源合计）。 */
function insertedOf(result: IngestSummary): number {
  return result.inserted
    + (result.mofang && 'inserted' in result.mofang ? result.mofang.inserted : 0)
    + (result.dsh && 'inserted' in result.dsh ? result.dsh.inserted : 0)
    + (result.custom?.inserted ?? 0)
    + (result.adapters ?? []).reduce((sum, a) => sum + a.inserted, 0);
}

/** 把一轮采集的逐来源明细摊平成 ingest_run_sources 的行（status 按 inserted / skipped / error 判定）。 */
function ingestRunSourcesOf(report: ReturnType<typeof buildIngestReport>): Array<{
  id: string; label: string; kind: 'bridge' | 'mofang' | 'dsh' | 'custom' | 'adapter';
  status: 'changed' | 'unchanged' | 'failed'; inserted: number; rows: number; skipped: boolean; error?: string | null;
}> {
  return report.sources.map(s => ({
    id: s.id,
    label: s.label,
    kind: s.kind,
    status: s.ok === false ? 'failed' : s.inserted > 0 ? 'changed' : 'unchanged',
    inserted: s.inserted,
    rows: s.rows,
    skipped: s.skipped,
    error: s.error ?? null,
  }));
}

/** 把一轮采集写入采集历史（失败不影响采集本身——历史是旁路）。返回 run id（写入失败返回 null）。 */
async function recordIngestHistory(
  report: ReturnType<typeof buildIngestReport>,
  input: {
    triggerType: 'manual-all' | 'manual-one' | 'auto';
    triggerSource?: string | null;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    ok: boolean;
    error?: string | null;
    ledgerTotal: number | null;
  },
): Promise<string | null> {
  const runId = crypto.randomUUID();
  try {
    await ledger.recordIngestRun({
      id: runId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs: input.durationMs,
      triggerType: input.triggerType,
      triggerSource: input.triggerSource ?? null,
      ok: input.ok,
      error: input.error ?? null,
      sourceCount: report.sourceCount,
      inserted: report.totalInserted,
      duplicates: report.totalDuplicates,
      badLines: report.totalBadLines,
      failed: report.failed,
      ledgerTotal: input.ledgerTotal,
      sources: ingestRunSourcesOf(report),
    });
    return runId;
  } catch (error) {
    logError('ingest', `采集历史写入失败：${(error as Error).message}`);
    return null;
  }
}

async function ingestOnce(): Promise<IngestSummary> {
  if (ingestInFlight) return ingestInFlight;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  ingestInFlight = ingestQueue.run(() => doIngest()).then(result => {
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
    logError('ingest', `采集失败：${(error as Error).message}`);
    lastIngest = { at: new Date().toISOString(), ok: false, inserted: 0, duplicates: 0, badLines: 0, error: (error as Error).message };
    lastIngestError = (error as Error).message;
    throw error;
  }).finally(() => {
    // 延迟落盘由 doIngest 内部成对释放（P2-13 引用计数），这里不再强制归零以免破坏其他并发方。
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
//
// 2026-12-28 补全失效机制（之前只有「记指纹」，没有「什么时候作废」）：
//   · 指纹与**账本身份**绑定（ledger.db 的 meta.ledger_id）：删库重建 / 损坏降级 / 从旧备份恢复
//     ⇒ 身份变了 ⇒ 指纹全部作废、全量重读（不会出现「账本空了但源没变所以永远不采」）；
//   · 游标类适配器：游标文件被删（清游标 / 迁移）⇒ 不再跳过（否则新游标从 0 开始却因指纹相同被跳过）；
//   · 无游标适配器（SQLite 类）：以前门控要求「游标文件存在」，它们永远不满足 ⇒ 每轮全量重读 + 全量 upsert；
//     现在按「上次读成功时记下的形态」判断，没变的源同样跳过；
//   · 迁移/清理删了某来源的行 ⇒ 作废该来源的指纹与游标（下一轮重读，幂等）；
//   · 账本为空（首启回填）⇒ 不做门控，全部照常读。
interface FingerprintEntry { print: string; cursor: boolean }
const fingerprintsFile = path.join(dataDir, 'source-fingerprints.json');
let sourceFingerprints: Record<string, FingerprintEntry> = {};
let pendingFingerprints: Record<string, FingerprintEntry> = {};
/** 本轮读成功、待推进的游标（等账本落盘成功后才真正写盘，见 doIngest 末尾）。 */
let pendingCursors: Record<string, CursorState> = {};
async function saveFingerprints(): Promise<void> {
  await atomicWrite(fingerprintsFile, JSON.stringify({ ledgerId: ledger.id, entries: sourceFingerprints }, null, 2)).catch(() => {});
}
try {
  const raw = await fs.readFile(fingerprintsFile, 'utf8');
  const parsed = JSON.parse(raw) as { ledgerId?: unknown; entries?: Record<string, { print?: unknown; cursor?: unknown }> };
  if (parsed && parsed.ledgerId === ledger.id && parsed.entries && typeof parsed.entries === 'object') {
    for (const [id, entry] of Object.entries(parsed.entries)) {
      if (entry && typeof entry.print === 'string' && entry.print) sourceFingerprints[id] = { print: entry.print, cursor: entry.cursor === true };
    }
  }
} catch { /* 没有指纹文件 / 旧格式（无 ledgerId）= 第一次采，全部照常读 */ }
// 迁移导致的失效：删指纹 + 删游标 ⇒ 下一轮照常全量重读（幂等）
for (const id of invalidatedSources) {
  delete sourceFingerprints[id];
  await fs.rm(path.join(dataDir, `${id}-state.json`), { force: true }).catch(() => {});
}
if (invalidatedSources.size) await saveFingerprints();

async function doIngest(): Promise<IngestSummary> {
  const startedAt = Date.now();
  // 首启判定：本轮开始前账本是否为空（空 ⇒ 这一轮是「首次全量回填」，进度条要显示得更清楚）
  const beforeCount = ledger.countEvents({ days: 0 });
  const isBackfill = beforeCount === 0;
  logInfo('ingest', `开始一轮采集 · 账本已有 ${beforeCount} 条${isBackfill ? ' · 首启回填' : ''}`);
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
  // 引用计数配对（P2-13）：本轮自己释放自己这一层，出错兜底也只释放自己的，不强制归零。
  ledger.setPersistDeferred(true);
  let deferReleased = false;
  const releaseDefer = async (): Promise<void> => {
    if (deferReleased) return;
    deferReleased = true;
    await ledger.releasePersistDeferred();
  };
  try {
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
      const known = sourceFingerprints[adapter.id];
      if (!isBackfill && print && known && known.print === print && (!known.cursor || cursorExists)) {
        return {
          ok: true as const, error: undefined as string | undefined, emitted: 0, rows: 0,
          events: [] as CallEvent[], state: null, pathsChanged: false, skipped: true, stalled: false, fingerprint: null as string | null,
        };
      }
      return adapter.read({ stateFile, file })
        .then(res => ({ ...res, fingerprint: print, skipped: false as const }))
        .catch(error => ({
          ok: false as const, error: (error as Error).message,
          emitted: 0, rows: 0, events: [] as CallEvent[], state: null, pathsChanged: false, stalled: false, fingerprint: print, skipped: false as const,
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
        logError('ingest', `适配器 ${adapter.id} 读取出错：${String(r.reason)}`);
        adapters.push({ id: adapter.id, ok: false, error: String(r.reason), emitted: 0, inserted: 0, duplicates: 0, rows: 0 });
        sourceStates[adapter.id] = { status: 'failed', at: new Date().toISOString(), inserted: 0, error: String(r.reason) };
        continue;
      }
      const res = r.value;
      if (!res) continue;                       // 未安装（locate 为空）
      const skipped = res.skipped === true;
      adapters.push({ id: adapter.id, ok: res.ok, error: res.error, emitted: res.emitted, inserted, duplicates: Math.max(0, res.emitted - inserted), rows: res.rows, skipped });
      // 每轮都写来源状态 ⇒ 界面上的「采集状态」是活的（不再靠陈旧的 lastIngest 猜）
      sourceStates[adapter.id] = {
        status: res.ok ? 'collected' : 'failed',
        at: new Date().toISOString(),
        inserted,
        skipped,
        error: res.error,
      };
      // 逐源写日志：为什么没采到（未定位 / 源未变化跳过 / 读失败）一眼能查
      logInfo('ingest', `适配器 ${adapter.id} · ${res.ok ? (skipped ? '跳过（源未变化）' : '已读') : '失败'} · 读 ${res.rows} 行 · 解析 ${res.emitted} 条 · 新增 ${inserted} 条${res.stalled ? ' · 疑似协议不匹配：游标暂停，下轮重试（不记指纹）' : ''}${res.error ? ` · ${res.error}` : ''}`, true);
      // 源路径变更（换机 / 改家目录 / 搬盘符）：游标失配会按新路径重扫一遍——
      // 数据不会重复（幂等键是内容 hash），但要告诉用户「为什么又扫了一遍」。
      if (res.pathsChanged) {
        void pushNotification({
          kind: 'system', level: 'warning', title: '检测到来源路径变更',
          detail: `${adapter.label} 的数据目录已变化（换机或改了用户目录），已按新路径重新扫描，历史不会重复计数`,
        });
      }
      // 游标**先不落盘**：等整库 export 落盘成功后再统一写（2026-12-28 修 S2）。
      // 旧写法是「读完一款就写游标」，而账本整库落盘排在循环之后 ⇒ 进程在两者之间被杀/崩溃时，
      // 磁盘上游标已推进、账本里却没有这批行 ⇒ 下轮从游标之后读 ⇒ 这批数据**永久补不回来**。
      // 现在：游标推进 = 「账本已落盘」的承诺 ⇒ 崩了就当没采过，下轮重读（幂等键去重，不丢不重）。
      if (res.ok && res.state) pendingCursors[adapter.id] = res.state;
      // 指纹也只在这一步记：本轮读成功 ⇒ 源的样子记住了；下一轮没变就跳过。
      const print = (res as { fingerprint?: string | null }).fingerprint;
      // 有文件因疑似协议不匹配而停在原游标（stalled）时绝不能记指纹：否则下轮门控会把该源直接跳过 ⇒ 永远不再重试。
      if (res.ok && print && !res.stalled) pendingFingerprints[adapter.id] = { print, cursor: res.state !== null };
    }
    doneAdapters += slice.length;
    publishProgress({ phase: 'read', done: doneAdapters, total: ADAPTERS.length, inserted: insertedTotal, backfill: isBackfill });
  }
  publishProgress({ phase: 'done', done: doneAdapters, total: ADAPTERS.length, inserted: insertedTotal, backfill: isBackfill });
  await releaseDefer();
  } catch (error) {
    await releaseDefer().catch(() => {});
    // 本轮失败：未落盘的游标/指纹承诺一并作废（绝不留到下一轮误写）
    pendingCursors = {};
    pendingFingerprints = {};
    throw error;
  }
  // 账本已落盘 ⇒ 现在才允许推进各来源游标（崩了就当没采过，下轮重读；幂等键去重，不丢不重）。
  for (const [id, state] of Object.entries(pendingCursors)) {
    await writeCursorState(path.join(dataDir, `${id}-state.json`), state).catch(() => {});
  }
  pendingCursors = {};
  // 指纹落盘（只落本轮成功读到的；读失败的源保持旧指纹 ⇒ 下轮照常重试）
  if (Object.keys(pendingFingerprints).length) {
    sourceFingerprints = { ...sourceFingerprints, ...pendingFingerprints };
    pendingFingerprints = {};
    await saveFingerprints();
  }
  // 豆包（2026-12-30）：**逐次 token 用量本机没有**（库加密 / 轨迹只有对话 / 额度在云端），
  // 但豆包把**账户积分余额与会员等级**缓存在自己的 Chromium 配置里（只读，不解密）⇒ 记一条积分快照。
  // 只在**余额真的变了**时才记：余额不变就重复记，一来没信息量，二来每次记都要全库落盘。
  const doubao = await readDoubaoLocalInfo(process.env).catch(() => null);
  if (doubao) {
    const lastDoubao = ledger.creditSnapshots().find(s => s.software === '豆包');
    sourceStates.doubao = { status: 'collected', at: new Date().toISOString(), inserted: 0 };
    if (!lastDoubao || lastDoubao.balance !== doubao.balance) {
      await ledger.recordCreditSnapshot({
        software: '豆包', provider: '会员积分', balance: doubao.balance, unit: '点', source: 'adapter',
        note: [
          doubao.level ? `会员等级 ${doubao.level}` : null,
          doubao.hasSubscription === null ? null : (doubao.hasSubscription ? '有生效订阅' : '无生效订阅'),
          doubao.userName ? `账号 ${doubao.userName}` : null,
          '逐次对话消耗本机不落盘（对话与用量在加密库中，额度数值在云端）⇒ 这里只记账户余额',
        ].filter(Boolean).join(' · '),
      }).catch(error => logError('ingest', `豆包积分快照写入失败：${(error as Error).message}`));
      logInfo('ingest', `豆包 · 积分余额 ${doubao.balance} 点（${doubao.level ?? '等级未知'}）· 已记快照`);
    }
  }
  const report = buildIngestReport({ ...result, mofang, dsh, custom, adapters });
  logInfo('ingest', `采集结束 · 用时 ${Date.now() - startedAt}ms · ${ingestReportDetail(report)}`);
  return { ...result, mofang, dsh, custom, adapters };
}

let cleanupInFlight: Promise<CleanupResult> | null = null;
function cleanupOnce(): Promise<CleanupResult> {
  if (cleanupInFlight) return cleanupInFlight;
  cleanupInFlight = (async () => {
    const removedEvents = await pruneEvents(ledger, settings.retentionDays);
    // inbound 缓冲文件与 events 明细共用同一保留天数设置——预览与执行口径一致（T4.2）。
    const files = await pruneInboundFiles(dataDir, settings.retentionDays).catch(() => ({ removedEvents: 0, removedFiles: [], skippedFiles: [] }));
    // Trae 归档副本与 events 明细/inbound 缓冲共用同一保留天数（retentionDays）——归档也会无限增长。
    const archive = await pruneTraeArchiveFiles(dataDir, settings.retentionDays).catch(() => ({ removed: [] as string[] }));
    const removedFiles = [...files.removedFiles, ...archive.removed];
    lastCleanup = { at: new Date().toISOString(), removedEvents: removedEvents + files.removedEvents };
    return { ...files, removedFiles, removedEvents };
  })().finally(() => { cleanupInFlight = null; });
  return cleanupInFlight;
}

ipcMain.handle('molens:ingest', async () => {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  try {
    const result = await ingestOnce();
    // 手动采集：无论有没有新增都要回一句（用户点了按钮，必须有回音）——
    // 说清「采了哪些来源、各新增多少、跳过/失败多少」，并把逐源明细一并回给 UI。
    const report = buildIngestReport(result);
    const ledgerTotal = ledger.countEvents({ days: 0 });
    const detail = ingestReportDetail(report);
    const level = report.failed > 0 && report.totalInserted === 0 ? 'warning' : 'success';
    void pushNotification({ kind: 'ingest', level, title: '采集完成', detail });
    const runId = await recordIngestHistory(report, {
      triggerType: 'manual-all',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      ok: true,
      ledgerTotal,
    });
    notifyIngestResult('采集完成', detail, level);
    return { ok: true, ...result, report, ledgerTotal, runId };
  } catch (error) {
    const message = (error as Error).message;
    // 采集是旁观者：失败返回给 UI 展示，不抛（更不能影响墨桥转发——那边本来就是 fire-and-forget）
    void pushNotification({ kind: 'ingest', level: 'error', title: '采集失败', detail: message });
    void recordIngestHistory(
      { totalInserted: 0, totalDuplicates: 0, totalBadLines: 0, sourceCount: 0, failed: 1, sources: [] },
      {
        triggerType: 'manual-all',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        ok: false,
        error: message,
        ledgerTotal: ledger.countEvents({ days: 0 }),
      },
    );
    notifyIngestResult('采集失败', message, 'error');
    return { ok: false, error: message };
  }
});

ipcMain.handle('molens:cleanup-preview', async (_event, retentionDays?: unknown) => {
  const days = clampRetentionDays(retentionDays === undefined ? settings.retentionDays : retentionDays);
  // 文件清单与事件计数用同一个保留天数——预览里两个数字承诺的是同一条规则。
  const plan = await planInboundCleanup(dataDir, days);
  const archiveFiles = await planTraeArchiveCleanup(dataDir, days).catch(() => [] as string[]);
  return {
    retentionDays: days,
    removedEvents: ledger.countBefore(cleanupCutoff(days)),
    removedFiles: [...plan.files, ...archiveFiles],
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

ipcMain.handle('molens:summary', async (_event, options: unknown) => ledger.summary(sanitizeSummaryOptions(options)));

ipcMain.handle('molens:events', async (_event, filter: unknown) => {
  const input = (filter && typeof filter === 'object' ? filter : {}) as Record<string, unknown>;
  return ledger.events(sanitizeEventFilter(input));
});

registerPricingIpc({
  dataDir,
  ledger,
  getPricing: () => pricing,
  setPricing: doc => { pricing = doc; },
  getSettings: () => settings,
  notify: input => { void pushNotification(input); },
});

ipcMain.handle('molens:ingest-status', async () => lastIngest);
// 采集进度：首启全量回填时给 UI 实时反馈（避免几十秒白屏焦虑）
ipcMain.handle('molens:ingest-progress-get', async () => ingestProgress);

// ── 运行日志 IPC（设置 → 关于 → 运行日志）──────────────────────────
ipcMain.handle('molens:logs-info', async () => ({ dir: logsDirOf(), file: currentLogFile(), bootAt, pid: process.pid }));
ipcMain.handle('molens:logs-recent', async (_event, lines: unknown) => readRecentLog(typeof lines === 'number' ? lines : 200));
ipcMain.handle('molens:logs-open', async () => {
  const dir = logsDirOf();
  if (!dir) return { ok: false, error: '日志目录未初始化' };
  const err = await shell.openPath(dir);
  return err ? { ok: false, error: err } : { ok: true };
});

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
  // 单来源采集与全量采集共用串行队列（P2-9）：避免并发写同一账本/游标/指纹与延迟落盘计数。
  return ingestQueue.run(async () => {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  sourceStates[id] = { status: 'collecting', at: new Date().toISOString(), inserted: 0 };
  try {
    let inserted = 0;
    let duplicates = 0;
    let rows = 0;
    let ok = true;
    const adapter = ADAPTERS.find(a => a.id === id);
    if (adapter) {
      const located = await adapter.locate();
      if (!located) {
        // 未安装/未找到数据目录不是「已采集」：如实报失败，别让状态列骗人
        const message = `未找到 ${adapter.label} 的数据目录或文件`;
        sourceStates[id] = { status: 'failed', at: new Date().toISOString(), inserted: 0, error: message };
        ok = false;
        throw new Error(message);
      }
      // 单来源采集也走两段式：read（只读）→ 入账 → 游标推进
      // ⚠️ 指纹必须**在读之前**算（2026-12-28 修 S3）：旧写法是「读完再算指纹」——
      // 若源文件正好在「读完」与「算指纹」之间被追加（Agent 会话正在写，这正是最常见的采集时机），
      // 记下的指纹已包含新字节 ⇒ 下一轮自动采集判定「源未变化」跳过 ⇒ 游标又已越过 ⇒
      // **那几行永远采不到**。与自动路径保持一致：指纹 = 读之前的状态（落后 ⇒ 下轮必然发现变化）。
      const printBefore = adapter.fingerprint ? await adapter.fingerprint({ file: located }).catch(() => null) : null;
      const res = await adapter.read({ stateFile: path.join(dataDir, `${id}-state.json`), file: located });
      if (res.events.length) {
        const written = await ledger.insertEvents(res.events);
        inserted = written.inserted;
        duplicates = written.duplicates;
      }
      rows = res.rows;
      if (res.ok && res.state) await writeCursorState(path.join(dataDir, `${id}-state.json`), res.state);
      if (!res.ok) throw new Error(res.error || `${adapter.label} 采集失败`);
      // 手动单采后同步指纹（用**读之前**算的那个）：否则下一轮自动采集发现「指纹没变」还会再读一遍
      if (printBefore && !res.stalled) {
        sourceFingerprints[id] = { print: printBefore, cursor: res.state !== null };
        await saveFingerprints();
      }
    } else if (id === 'bridge') {
      inserted = (await ingestInbound({ dataDir, ledger })).inserted;
    } else if (id === 'mofang') {
      const res = await ingestMofang({ dataDir, ledger });
      if ('inserted' in res) inserted = res.inserted;
      if (!res.ok) throw new Error(res.error || '墨坊采集失败');
    } else if (id === 'dsh') {
      const res = await ingestDsh({ dataDir, ledger });
      if ('inserted' in res) inserted = res.inserted;
      if (!res.ok) throw new Error(res.error || 'DSH 采集失败');
    } else if (id.startsWith('custom-')) {
      // 只采指定来源：不清理其他自定义来源的游标（旧写法会把它们全删掉 ⇒ 下轮全量重读所有文件）
      const res = await ingestCustomSources({ dataDir, ledger, configs: sourceDoc.custom.filter(c => c.id === id), pruneMissingCursors: false });
      inserted = res.inserted;
      const bad = res.errors.find(e => e.id === id);
      if (bad) throw new Error(bad.error);
    }
    sourceStates[id] = { status: 'collected', at: new Date().toISOString(), inserted };
    void recordIngestHistory(
      {
        totalInserted: inserted, totalDuplicates: duplicates, totalBadLines: 0, sourceCount: 1, failed: 0,
        sources: [{
          id, label: sourceLabel(id), kind: id === 'bridge' ? 'bridge' : id === 'mofang' ? 'mofang' : id === 'dsh' ? 'dsh' : id.startsWith('custom-') ? 'custom' : 'adapter',
          ok: true, inserted, rows, skipped: false,
        }],
      },
      {
        triggerType: 'manual-one', triggerSource: id, startedAt,
        finishedAt: new Date().toISOString(), durationMs: Date.now() - startedMs, ok: true,
        ledgerTotal: ledger.countEvents({ days: 0 }),
      },
    );
    return { ok: true, inserted, duplicates, rows, status: 'collected', at: sourceStates[id].at };
  } catch (error) {
    const message = (error as Error).message;
    sourceStates[id] = { status: 'failed', at: new Date().toISOString(), inserted: 0, error: message };
    void recordIngestHistory(
      {
        totalInserted: 0, totalDuplicates: 0, totalBadLines: 0, sourceCount: 1, failed: 1,
        sources: [{
          id, label: sourceLabel(id), kind: id === 'bridge' ? 'bridge' : id === 'mofang' ? 'mofang' : id === 'dsh' ? 'dsh' : id.startsWith('custom-') ? 'custom' : 'adapter',
          ok: false, inserted: 0, rows: 0, skipped: false, error: message,
        }],
      },
      {
        triggerType: 'manual-one', triggerSource: id, startedAt,
        finishedAt: new Date().toISOString(), durationMs: Date.now() - startedMs, ok: false, error: message,
        ledgerTotal: ledger.countEvents({ days: 0 }),
      },
    );
    return { ok: false, error: message, status: 'failed' };
  }
  });
});
ipcMain.handle('molens:adapters-probe', async () => probeAdapters());
ipcMain.handle('molens:env-paths', async () => ({ home: homeOf(), appData: appDataOf(), dataDir }));

registerLedgerTransferIpc({
  dataDir,
  ledger,
  getWindow: () => window,
  getKeepRawPayload: () => settings.keepRawPayload,
  notify: input => { void pushNotification(input); },
});
registerCreditsIpc({ ledger });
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
 * 同一个错误反复报会把通知变成噪音，用户反而不再看。
 * 采集历史策略：自动采集只在有新增或失败时记一条，避免 30 秒一轮的无变化噪声。
 */
function runAutoIngest(): void {
  const prevError = lastIngestError;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  void ingestOnce().then(result => {
    const inserted = insertedOf(result);
    const report = buildIngestReport(result);
    const hasChanges = report.totalInserted > 0 || report.failed > 0;
    if (inserted > 0) {
      const detail = `新增 ${inserted} 条`;
      void pushNotification({ kind: 'ingest', level: 'success', title: '采集完成', detail });
      notifyIngestResult('采集完成', detail, 'success');
    }
    if (hasChanges) {
      void recordIngestHistory(report, {
        triggerType: 'auto',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        ok: true,
        ledgerTotal: ledger.countEvents({ days: 0 }),
      });
    }
  }).catch(error => {
    const message = (error as Error).message;
    if (message !== prevError) {
      void pushNotification({ kind: 'ingest', level: 'error', title: '采集失败', detail: message });
      notifyIngestResult('采集失败', message, 'error');
    }
    void recordIngestHistory(
      { totalInserted: 0, totalDuplicates: 0, totalBadLines: 0, sourceCount: 0, failed: 1, sources: [] },
      {
        triggerType: 'auto',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        ok: false,
        error: message,
        ledgerTotal: ledger.countEvents({ days: 0 }),
      },
    );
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
    tokenNumberUnit: clampTokenNumberUnit(patch.tokenNumberUnit ?? settings.tokenNumberUnit),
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
    costCurrency: clampCostCurrency(patch.costCurrency ?? settings.costCurrency),
    cacheHitRateMode: clampCacheHitRateMode(patch.cacheHitRateMode ?? settings.cacheHitRateMode),
    traeArchiveConsent: patch.traeArchiveConsent === undefined ? settings.traeArchiveConsent : patch.traeArchiveConsent === true,
    ingestHistoryAutoClean: patch.ingestHistoryAutoClean === undefined ? settings.ingestHistoryAutoClean : patch.ingestHistoryAutoClean !== false,
    ingestHistoryRetentionDays: patch.ingestHistoryRetentionDays === undefined
      ? settings.ingestHistoryRetentionDays
      : clampIngestHistoryRetentionDays(patch.ingestHistoryRetentionDays),
  });
  const intervalChanged = saved.ingestIntervalSec !== settings.ingestIntervalSec;
  const changedKeys = Object.keys(saved).filter(k => (saved as unknown as Record<string, unknown>)[k] !== (settings as unknown as Record<string, unknown>)[k]);
  if (changedKeys.length) logInfo('settings', `设置已保存 · 变更 ${changedKeys.join(', ')}`);
  Object.assign(settings, saved);
  ledger.setPricing(mergePricing(pricing, settings.defaultPricingMode));
  ledger.setKeepRawPayload(settings.keepRawPayload);
  // Trae 临时缓存归档授权变更：开启后**立即启动**归档器（不用等下次重启）；关闭则停掉。
  if (saved.traeArchiveConsent && !traeArchiveWatcher) startTraeArchive();
  if (!saved.traeArchiveConsent && traeArchiveWatcher) { traeArchiveWatcher.stop(); traeArchiveWatcher = null; }
  // 只有「采集周期」变了才重置计时器：拖来源栏宽度、日历分配颜色槽等保存不该把 15s 计时器清零
  if (intervalChanged) resetIngestTimer();
  return { ...settings, lastIngest };
});

// ── 采集历史 IPC ────────────────────────────────────────────────────

/** 采集历史列表（分页 + 筛选）。 */
ipcMain.handle('molens:ingest-history', async (_event, input: unknown) => {
  const filter = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const triggerType = filter.triggerType === 'manual-all' || filter.triggerType === 'manual-one' || filter.triggerType === 'auto'
    ? filter.triggerType : 'all';
  const status = filter.status === 'changed' || filter.status === 'failed' || filter.status === 'unchanged'
    ? filter.status : 'all';
  const search = typeof filter.search === 'string' ? filter.search.trim() : '';
  const fromRaw = typeof filter.from === 'string' && filter.from ? filter.from : undefined;
  const toRaw = typeof filter.to === 'string' && filter.to ? filter.to : undefined;
  // P1-5：日期控件传本地日/时刻（yyyy-MM-dd），账本 started_at 是 UTC ISO 文本；先归一化成 ISO 边界再比较，
  // 否则 to=2026-12-29 会排除当天全部记录（'2026-12-29T…' > '2026-12-29'）。
  const { from, to } = normalizeLocalRange(fromRaw, toRaw);
  const limit = typeof filter.limit === 'number' ? filter.limit : 20;
  const offset = typeof filter.offset === 'number' ? filter.offset : 0;
  const result = ledger.ingestRuns({ triggerType, status, search: search || undefined, from, to, limit, offset });
  return { ...result, limit, offset };
});

/** 单次采集详情（含逐来源明细）。 */
ipcMain.handle('molens:ingest-history-detail', async (_event, id: unknown) => {
  if (typeof id !== 'string' || !id) return null;
  return ledger.ingestRun(id);
});

/** 清理采集历史：保留最近 days 天，返回删除的 run 条数。 */
ipcMain.handle('molens:ingest-history-clean', async (_event, days: unknown) => {
  const d = clampIngestHistoryRetentionDays(days === undefined ? settings.ingestHistoryRetentionDays : days);
  const beforeISO = new Date(Date.now() - d * 24 * 60 * 60 * 1000).toISOString();
  const removed = await ledger.pruneIngestRuns(beforeISO);
  return { ok: true, removed, days: d };
});

/** 自动清理采集历史：超过保留天数的记录删除（启动与定时触发；设置关闭时不执行）。 */
async function autoCleanIngestHistory(): Promise<void> {
  if (!settings.ingestHistoryAutoClean) return;
  try {
    const beforeISO = new Date(Date.now() - settings.ingestHistoryRetentionDays * 24 * 60 * 60 * 1000).toISOString();
    const removed = await ledger.pruneIngestRuns(beforeISO);
    if (removed > 0) logInfo('ingest', `采集历史自动清理：删除 ${removed} 条（保留 ${settings.ingestHistoryRetentionDays} 天）`);
  } catch (error) {
    logError('ingest', `采集历史自动清理失败：${(error as Error).message}`);
  }
}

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
    logError('registry', `registry 登记失败：${(error as Error).message}`);
  }
}

/** 启动 Trae 临时缓存归档器（须用户授权后才调用）。 */
function startTraeArchive(): void {
  traeArchiveWatcher = startTraeArchiveWatcher({
    dataDir,
    intervalMs: 500,
    debounceMs: 60,
    onScan: result => {
      if (result.copiedBytes <= 0 && result.finalized <= 0) return;
      const now = Date.now();
      if (result.finalized > 0 || now - lastTraeArchiveLogAt >= 60_000) {
        lastTraeArchiveLogAt = now;
        logInfo('trae-archive', `Trae 临时缓存归档 · 复制 ${result.copiedFiles} 个文件 / ${result.copiedBytes} 字节 · 完结 ${result.finalized} 个任务 · 归档 ${result.archiveFiles} 个文件`);
      }
    },
  });
}

app.whenReady().then(async () => {
  // Trae 临时缓存归档（2026-12-30，**需用户显式授权**）：~/.trae-cn/hub_event_cache 会被 Trae 在任务结束后删除，
  // 主进程常驻监听（fs.watch + 500ms 轮询兜底），只把**完整行**增量复制到 <dataDir>/trae-archive；
  // 源目录按当前用户 home 发现（换笔记本自动跟随），路径不写死；任务结束（源文件消失）标记 finalized。
  // 默认开启（traeArchiveConsent 默认 true）：Trae 临时缓存会被 Trae 删除，不归档就永远采不到；
  // 用户可在设置页关闭。首次检测到 Trae 缓存时推一条告知通知（说明会归档到墨镜数据目录），
  // 不需要用户先去点「授权」——避免用户装完墨镜后 Trae 一直抓不到。
  if (settings.traeArchiveConsent) {
    startTraeArchive();
  } else {
    // 用户显式关闭：不归档，只推告知（说明为什么采不到、在哪打开）
    const traeRoot = await discoverTraeCacheRoots();
    if (traeRoot.length) {
      const anyFile = await listTraeJsonlFiles(traeRoot[0].root).then(f => f.length > 0).catch(() => false);
      if (anyFile) {
        void pushNotification({
          kind: 'system', level: 'warning', title: 'Trae 临时缓存归档已关闭',
          detail: 'Trae 的 hub_event_cache 在任务结束后会被 Trae 删除，当前未归档 ⇒ 这部分用量采不到。'
            + '如需采集，可在「设置 → 通用偏好 → Trae 临时缓存归档」重新打开。',
        });
      }
    }
  }
  // 自动采集（30s 一轮）：墨桥落盘是异步的，墨镜上线即追平，离线期间文件照常堆积
  runAutoIngest();
  autoIngestMs = settings.ingestIntervalSec * 1000;
  ingestTimer = setInterval(() => runAutoIngest(), autoIngestMs);
  // 清理（6h 一轮）：明细按保留天数删，已消费的旧缓冲文件尝试回收；采集历史同样按保留天数清理
  cleanupTimer = setInterval(() => {
    void cleanupOnce().catch(error => logError('cleanup', `清理失败：${(error as Error).message}`));
    void autoCleanIngestHistory();
  }, AUTO_CLEANUP_MS);
  // 启动时先清一次采集历史（保留天数内的保留，超过的删除）
  void autoCleanIngestHistory();
  startupPromise = (async () => {
    // 端点就绪后登记实际端口；监听失败诚实降级为 port 0。
    try {
      const handle = await startLedgerEndpoints({ ledger, port: PORT, portEnd: PORT_END, token: endpointToken, healthThreshold: () => settings.healthDegradedThreshold });
      endpoints = handle;
      logInfo('endpoint', `账本端点就绪：http://127.0.0.1:${handle.port}/ledger/health`);
    } catch (error) {
      logError('endpoint', `账本端点监听失败（UI 与采集不受影响）：${(error as Error).message}`);
    }
    if (shuttingDown) return;
    if (!isolatedRun) await registerSelf(endpoints?.port ?? 0);
  })().catch(error => {
    logError('boot', `启动失败：${(error as Error).message}`);
  });
  createWindow();
  startTaskbarThemeWatch();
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
  // 应用深浅变化可能同时伴随系统主题切换；重新判定任务栏主题并刷新托盘/窗口图标
  syncTaskbarTheme();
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
      traeArchiveWatcher?.stop();
      traeArchiveWatcher = null;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (ingestTimer) clearInterval(ingestTimer);
      if (cleanupTimer) clearInterval(cleanupTimer);
      if (taskbarThemeTimer) clearInterval(taskbarThemeTimer);
      heartbeatTimer = ingestTimer = cleanupTimer = taskbarThemeTimer = null;
      // 等在途采集/清理收尾再关账本：否则 sql.js 在 insertEvents/persist 中途被 close，这轮改动可能丢/抛异常。
      await waitFor(ingestInFlight, 3000);
      await waitFor(cleanupInFlight, 1500);
      await waitFor(startupPromise);
      await waitFor(heartbeatPending);
      await waitFor(endpoints?.close());
      if (ownsInstance && !isolatedRun && registryInstanceId) {
        await waitFor(unregister('molens', { instanceId: registryInstanceId }));
      }
    } catch (error) {
      logError('shutdown', `退出清理失败：${(error as Error).message}`);
    } finally {
      clearTimeout(watchdog);
      try { ledger.close(); } catch (error) { logError('shutdown', `账本关闭失败：${(error as Error).message}`); }
      await flushLog();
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

