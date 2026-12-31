// 墨镜 UI 级验证（CDP 驱动真实 Electron 渲染层）：桥 / 采集 / v1.1 布局与交互。
// 用法：node scripts/verify-ui.mjs（自动启动 electron --remote-debugging-port=9224，结束自动关闭）
// 用独立 MOLENS_DATA_DIR（临时目录 + fixture inbound）——不碰真实账本。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9224;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-verify-'));
const userDataDir = path.join(dataDir, 'electron-profile');
let ledgerBase = 'http://127.0.0.1:31330';
const inboundDir = path.join(dataDir, 'inbound', 'bridge');
await fs.mkdir(inboundDir, { recursive: true });
const now = Date.now();
const iso = offset => new Date(now - offset).toISOString();
const events = [
  { software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode', tokensIn: 1200, tokensOut: 3400, latencyMs: 820, ok: true, time: iso(5 * 60_000), category: null, source: 'bridge', schema_version: 1 },
  { software: 'mofang', model: 'sensenova-6b', upstream: 'atomcode', tokensIn: 600, tokensOut: 1500, latencyMs: 1320, ok: true, time: iso(3 * 60_000), category: null, source: 'bridge', schema_version: 1 },
  { software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode', tokensIn: null, tokensOut: null, latencyMs: 30_000, ok: false, time: iso(60_000), category: 'timeout', source: 'bridge', schema_version: 1 },
];
const eventLine = (e, suffix = '') => JSON.stringify(e) + suffix;
const today = new Date().toISOString().slice(0, 10);
await fs.writeFile(
  path.join(inboundDir, `${today}.jsonl`),
  eventLine(events[0], '\n') + eventLine(events[1], '\n') + eventLine(events[2], '\n')
    + eventLine(events[0], '\n')
    + 'not-json\n'
    + '{"software":"workbuddy","model":"half',
);

const childEnv = {
  ...process.env,
  MOLENS_DATA_DIR: dataDir, MOLENS_BRIDGE_ASSERT: '1', MOFANG_DATA_DIR: path.join(dataDir, 'no-mofang'),
  APPDATA: path.join(dataDir, 'appdata'), LOCALAPPDATA: path.join(dataDir, 'localappdata'),
  USERPROFILE: dataDir, HOME: dataDir,
  DSH_DATA_DIR: path.join(dataDir, 'no-dsh'),
};
// 沙箱宿主会注入 ELECTRON_RUN_AS_NODE / NODE_OPTIONS，导致 Electron 以纯 Node 模式启动、
// 内置 electron 模块不可用（cjsPreparseModuleExports 崩溃）——自检子进程必须清除。
delete childEnv.ELECTRON_RUN_AS_NODE;
delete childEnv.NODE_OPTIONS;

const proc = spawn(
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  [
    'out/main/index.js',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${userDataDir}`,
    // 窗口被别的窗口完全挡住时，Chromium 判定它「不可见」→ 停止出画面、输入事件也不处理
    // → CDP 的 Input.dispatchMouseEvent / captureScreenshot 会一直等到超时
    // （家族 mochannel 的 ui-harness 同样处理）。
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ],
  { cwd: APP_DIR, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv },
);
proc.stderr.on('data', d => {
  const text = String(d).trim();
  if (text && !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(text)) console.log(`  [electron-stderr] ${text}`);
});
proc.stdout.on('data', d => {
  const text = String(d).trim();
  const match = /账本端点就绪：http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
  if (match) ledgerBase = `http://127.0.0.1:${match[1]}`;
  if (text) console.log(`  [electron] ${text}`);
});

const consoleErrors = [];
let ws = null;
let msgId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }, method === 'Page.captureScreenshot' ? 30_000 : 10_000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: err => { clearTimeout(timer); reject(err); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.value;
}
async function waitFor(expression, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await evaluate(expression);
    if (last) return last;
    await sleep(400);
  }
  throw new Error(`等待超时: ${label}（最后值 ${JSON.stringify(last)?.slice(0, 120)}）`);
}
async function waitCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(t => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* electron 还没起 */ }
    await sleep(500);
  }
  throw new Error('CDP 端口未就绪');
}

let passed = 0;
let failed = 0;
function report(name, ok, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}

try {
  const url = await waitCdp();
  ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg.result ?? msg);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(`exception: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(`console.error: ${msg.params.args?.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 200)}`);
    }
  };
  await send('Runtime.enable');
  await send('Page.bringToFront').catch(() => {});   // 把窗口提到前面：被遮挡时输入事件不会被处理

  console.log('=== 墨镜 v1.1 UI 验证（CDP 真实渲染层） ===');

  report('preload 桥（window.molens）', await waitFor('Boolean(window.molens)', 'preload 桥') === true);
  await waitFor(`document.querySelector('.usage-view') ? true : false`, '用量页出现');
  const statsLine = await waitFor(`document.querySelector('.usage-view .stats-line')?.textContent ?? ''`, '统计行', 20000);
  report('ledger.db 统计渲染', /ledger\.db/.test(String(statsLine)), String(statsLine).trim().slice(0, 80));
  const total = Number(await evaluate(`document.querySelectorAll('.usage-view .metric-card')[0]?.querySelector('.metric-value')?.textContent ?? '0'`) ?? 0);
  report('自动采集入账', total === 3, `调用量 ${total}`);
  // 通知中心（U-13）：启动期的「采集完成」必须能到 UI——
  // 主进程的首轮采集发生在页面加载完之前，那次推送会被丢弃（preload 的 ipcRenderer.on 还没注册），
  // 靠渲染层的兜底轮询补上；这里守的就是这条链路。
  const notifBadge = await waitFor(`document.querySelector('.notif-bell .notif-unread')?.textContent ?? ''`, '通知角标', 20000).catch(() => '');
  report('通知中心：启动期采集完成即点亮角标', String(notifBadge).trim() === '1', `角标「${String(notifBadge).trim()}」`);
  report('品牌图标与中英文上下排版', await evaluate(`getComputedStyle(document.querySelector('.brand-copy')).flexDirection === 'column' && document.querySelector('.brand-mark')?.getAttribute('viewBox') === '0 0 32 32'`));
  // 采集进度：主进程保留最近一次进度（首启全量回填时推送），UI 用它显示「回填到第几款适配器」
  const prog = await evaluate(`(async () => await window.molens.ingestProgressGet())()`);
  report('采集进度通道可用（首启回填进度实时反馈）', Boolean(prog) && Number(prog.total) > 0,
    prog ? `阶段 ${prog.phase} · 适配器 ${prog.done}/${prog.total} · 已入账 ${prog.inserted} 条${prog.backfill ? ' · 首启回填' : ''}` : '无');
  // KPI 双口径：输入/输出 与「含缓存读总消耗」（= cc-switch 口径），两个数必须同时在页面上
  report('KPI 双口径（含缓存读总消耗，与 cc-switch 对账口径）', await evaluate(`(() => {
    const text = document.querySelector('.usage-view .metrics')?.textContent ?? '';
    return /Tokens/.test(text) && /含缓存读总消耗/.test(text);
  })()`));
  // P3-1 骨架屏：数据到位后不得残留骨架（骨架只在「首次加载且无数据」时出现）
  report('骨架屏：数据到位后无骨架残留', await evaluate(`!document.querySelector('.skeleton-wrap')`));
  // 已有数据时刷新不闪白：旧 KPI 仍在（骨架不替换已有数据）
  await evaluate(`[...document.querySelectorAll('.app-header button')].find(b => b.textContent.trim() === '刷新')?.click()`);
  await sleep(150);
  report('刷新不闪白：旧 KPI 仍在（不换成骨架）', await evaluate(`document.querySelectorAll('.usage-view .metric-card').length >= 3 && !document.querySelector('.skeleton-wrap')`));
  report('KPI 四卡 + 12 月块固定日历', await evaluate(`document.querySelectorAll('.usage-view .metric-card').length === 4 && document.querySelectorAll('.heatmap-view .month-block').length === 12`),
    await evaluate(`document.querySelectorAll('.usage-view .metric-card').length + ' KPI / ' + document.querySelectorAll('.heatmap-view .month-block').length + ' 月块'`));
  report('日期控件 + 全部选项 + 来源导航', await evaluate(`Boolean(document.querySelector('.usage-view .n-date-picker')) && [...document.querySelectorAll('.usage-view .filter-row .n-button')].some(b => b.textContent.trim() === '全部') && document.querySelectorAll('.usage-view .source-item').length >= 2`));
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '全部')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('账本全部')`, '全部范围');
  const allTotal = Number(await evaluate(`document.querySelectorAll('.usage-view .metric-card')[0]?.querySelector('.metric-value')?.textContent ?? '0'`) ?? 0);
  report('20.6 全部范围不被钳成 1 天', allTotal === 3, `调用量 ${allTotal}`);
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '近 7 天')?.click()`);
  report('software 归一化（无 undici/node 裸值）', await evaluate(`(() => { const el = document.querySelector('.usage-view .event-table'); return el ? !/undici|curl\\/8/.test(el.textContent) : true; })()`));
  report('21:48 分页大小默认 15 且选择器加宽', await evaluate(`(() => {
    const sel = document.querySelector('.usage-view .pager .n-select');
    return Boolean(sel) && Math.round(sel.getBoundingClientRect().width) >= 90
      && /15/.test(sel.textContent ?? '');
  })()`));
  report('18:49 表格行高固定 + 固定420px高 + 分页大小选择', await evaluate(`(() => {
    const rows = [...document.querySelectorAll('.usage-view .event-table tbody tr.event-row')];
    const hs = rows.map(r => Math.round(r.getBoundingClientRect().height));
    const sel = document.querySelector('.usage-view .pager .n-select');
    const ft = document.querySelector('.usage-view .fixed-table');
    return rows.length > 0 && rows.length <= 15
      && hs.length > 0 && Math.max(...hs) - Math.min(...hs) <= 1
      && Boolean(sel) && ft && Math.round(ft.getBoundingClientRect().height) === 420;
  })()`));
  await evaluate(`document.querySelector('.usage-view .event-table tbody tr.event-row')?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .detail-grid'))`, '详情展开');
  report('18:49 原始负载按需折叠', await evaluate(`(() => {
    const g = document.querySelector('.usage-view .detail-grid');
    return Boolean(g) && /查看原始负载/.test(g.textContent) && !g.querySelector('.raw-payload');
  })()`));
  await evaluate(`document.querySelector('.usage-view .event-table tbody tr.event-row')?.click()`);
  await evaluate(`[...document.querySelectorAll('.data-section .head-actions .n-button')].find(b => b.textContent.includes('供应商'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .rank-row'))`, '供应商榜单');
  report('18:49 每个切换视图都有分页', await evaluate(`Boolean(document.querySelector('.usage-view .pager .n-select'))
    && document.querySelectorAll('.usage-view .rank-row').length <= 15`));
  await evaluate(`[...document.querySelectorAll('.data-section .head-actions .n-button')].find(b => b.textContent.includes('请求日志'))?.click()`);
  report('KPI 缓存命中率与延迟次级口径', /缓存命中|未上报 Token/.test(String(await evaluate(`document.querySelector('.usage-view .metrics')?.textContent ?? ''`))));
  report('22:21 Tokens 悬浮用 NTooltip 主题化（非原生白底 title）', await evaluate(`(() => {
    const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? ''));
    return Boolean(c) && !c.hasAttribute('title');
  })()`));

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('来源：'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .source-pills'))`, '顶部来源胶囊');
  report('来源导航切换（左侧 ⇄ 顶部）+ 顶部吸顶', await evaluate(`(() => {
    const pills = document.querySelector('.usage-view .source-pills');
    return Boolean(pills) && !document.querySelector('.usage-view .source-rail')
      && getComputedStyle(pills).position === 'sticky';
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('来源：'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .source-rail'))`, '切回左侧来源导航');
  const railLayout = await evaluate(`(() => { const r = document.querySelector('.usage-view .source-rail'); const m = document.querySelector('.usage-main'); const v = document.querySelector('.usage-view'); return r && m ? { rw: Math.round(r.getBoundingClientRect().width), rh: Math.round(r.getBoundingClientRect().height), mh: Math.round(m.getBoundingClientRect().height), top: Math.round(r.getBoundingClientRect().top - m.getBoundingClientRect().top), cls: document.querySelector('.layout')?.className, cols: getComputedStyle(v).gridTemplateColumns } : null; })()`);
  report('来源栏撑满整列高度', railLayout && Math.abs(railLayout.rh - railLayout.mh) <= 2 && Math.abs(railLayout.top) <= 2,
    JSON.stringify(railLayout));
  report('01:41 来源栏按量排序 + 排序切换 + 可拖动 + 不换行', await evaluate(`(() => {
    const rail = document.querySelector('.usage-view .source-rail');
    const btn = document.querySelector('.usage-view .sort-toggle');
    const resizer = document.querySelector('.usage-view .rail-resizer');
    const items = [...document.querySelectorAll('.usage-view .source-item')].slice(1).map(e => Number(e.querySelector('.source-count')?.textContent || 0));
    const desc = items.every((v, i) => i === 0 || items[i - 1] >= v);
    const label = document.querySelector('.usage-view .source-label');
    return Boolean(btn && resizer && desc && label && getComputedStyle(label).whiteSpace === 'nowrap'
      && rail.getBoundingClientRect().width >= 150);
  })()`));
  await evaluate(`document.querySelector('.usage-view .sort-toggle')?.click()`);
  await waitFor(`document.querySelector('.usage-view .sort-toggle')?.textContent.includes('名')`, '切换按名称排序');
  await evaluate(`document.querySelector('.usage-view .sort-toggle')?.click()`);
  await waitFor(`document.querySelector('.usage-view .sort-toggle')?.textContent.includes('量')`, '切回按调用量排序');
  report('23:07 名称⇄调用量排序可双向切换', true);
  const railBefore = Number(await evaluate(`Math.round(document.querySelector('.usage-view .source-rail').getBoundingClientRect().width)`));
  const dragRail = (delta) => evaluate(`(() => {
    const h = document.querySelector('.usage-view .rail-resizer');
    const r = h.getBoundingClientRect();
    const x = r.left + r.width / 2;
    h.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x }));
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x + ${delta} }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  })()`);
  await dragRail(60);
  await sleep(150);
  const railAfter = Number(await evaluate(`Math.round(document.querySelector('.usage-view .source-rail').getBoundingClientRect().width)`));
  report('02:25 拖动来源栏真实改变宽度', railAfter >= railBefore + 45, `${railBefore} → ${railAfter}`);
  await dragRail(-60);
  await sleep(150);
  const allBefore = await evaluate(`document.querySelector('.usage-view .source-item')?.textContent`);
  await evaluate(`document.querySelectorAll('.usage-view .source-item')[1]?.click()`);
  await waitFor(`document.querySelector('.usage-view .source-item.active')?.textContent.includes('墨桥')`, '来源切换');
  const allAfter = await evaluate(`document.querySelector('.usage-view .source-item')?.textContent`);
  report('切来源后「全部」角标不变', allBefore === allAfter, `${String(allBefore).trim()} → ${String(allAfter).trim()}`);
  report('21.12 筛选条时间精度切换按钮', await evaluate(`[...document.querySelectorAll('.usage-view .filter-row .n-button')].some(b => b.textContent.includes('到日'))`));
  report('23:07 移除重复顶部渠道下拉，保留采集来源导航', await evaluate(`(() => {
    const rail = document.querySelector('.source-rail-title')?.textContent ?? '';
    const ph = [...document.querySelectorAll('.usage-view [class*=placeholder]')].map(e => e.textContent ?? '');
    return rail.includes('采集来源') && !ph.some(x => x.includes('全部模型渠道'));
  })()`));
  await evaluate(`(() => { const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? '')); c?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); })()`);
  await sleep(600);
  const tipInfo = await evaluate(`(() => { const t = document.querySelector('.n-tooltip'); const g = t?.querySelector('.tip-grid'); return { show: Boolean(t), grid: g ? getComputedStyle(g).display : '', bg: t ? getComputedStyle(t).backgroundColor : '', text: t?.textContent ?? '' }; })()`);
  report('12-25 Tooltip 家族主题 + 多行网格', tipInfo.show && tipInfo.grid === 'grid' && /输入：/.test(tipInfo.text), JSON.stringify(tipInfo));
  report('08:01 悬浮层增加独立中文量级展示（保留精确数字）',
    tipInfo.text.includes('中文量级（万 / 亿 / 万亿）') && /输入：[\d,]+/.test(tipInfo.text));
  await evaluate(`document.querySelectorAll('.usage-view .source-item')[1]?.click()`);
  await evaluate(`[...document.querySelectorAll('.usage-view .filter-row .n-button')].find(b => b.textContent.trim() === '近 30 天')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('近 30 天')`, '来源+时间组合');
  const comboOk = await evaluate(`(() => {
    const src = document.querySelector('.usage-view .source-item.active')?.textContent ?? '';
    const win = document.querySelector('.usage-view .win-label')?.textContent ?? '';
    return src.includes('墨桥') && win.includes('近 30 天');
  })()`);
  report('21.11 来源+时间组合筛选一致', comboOk);
  await evaluate(`document.querySelectorAll('.usage-view .source-item')[0]?.click()`);
  await waitFor(`document.querySelector('.usage-view .source-item.active')?.textContent.includes('全部')`, '恢复全部来源');
  await evaluate(`[...document.querySelectorAll('.usage-view .filter-row .n-button')].find(b => b.textContent.trim() === '近 7 天')?.click()`);

  report('v2.1 月份主导色点 + 左侧同色 + 三视图切换', await evaluate(`(() => {
    const dots = document.querySelectorAll('.heatmap-view .month-dots .mini-dot').length;
    const left = document.querySelectorAll('.usage-view .source-dot').length;
    const btns = [...document.querySelectorAll('.heatmap-view .view-switch .n-button')].map(b => b.textContent.trim());
    return dots > 0 && left > 0 && btns.includes('年总览') && btns.includes('按月放大') && btns.includes('来源矩阵');
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .head-actions .n-button')).find(b => b.textContent.includes('按月放大'))?.click()`);
  const zoomLayout = await evaluate(`(() => { const g = document.querySelector('.heatmap-view .zoom-grid'); const c = document.querySelector('.heatmap-view'); return g && c ? { gw: Math.round(g.getBoundingClientRect().width), cw: Math.round(c.getBoundingClientRect().width - 36) } : null; })()`);
  const monthControl = await evaluate(`(() => { const inp = document.querySelector('.heatmap-view .detail-toolbar .n-date-picker input'); return inp ? inp.value : null; })()`);
  report('按月放大 7 列横向铺满 + 年月控件', zoomLayout && zoomLayout.gw >= zoomLayout.cw - 50 && /^\d{4}-\d{2}$/.test(monthControl ?? ''),
    JSON.stringify({ ...zoomLayout, monthControl }));
  await evaluate(`document.querySelector('.heatmap-view .usage-main, .heatmap-view .zoom-cell')?.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }))`);
  report('01:41 固定席位子格矩阵 + 自然铺开无滚动条', await evaluate(`(() => {
    const cells = document.querySelectorAll('.heatmap-view .zoom-cell .sub-grid').length;
    const sc = document.querySelector('.heatmap-view .detail-scroll');
    return cells > 0 && sc && getComputedStyle(sc).overflowY === 'visible' && sc.scrollHeight <= sc.clientHeight + 2;
  })()`));
  // 年月控件（2026-12-27）：选月即按整月查询；切年保留月份
  await evaluate(`document.querySelector('.heatmap-view .detail-toolbar .n-date-picker input')?.click()`);
  await sleep(250);
  report('年月控件可打开月份面板', await evaluate(`Boolean(document.querySelector('.n-date-panel--month'))`));
  // 月份面板两列：左列年份（快速跳转）、右列 12 个月；选 3 月后点「确认」提交
  await evaluate(`(() => {
    const cols = document.querySelectorAll('.n-date-panel--month .n-date-panel-month-calendar__picker-col');
    const months = cols[1]?.querySelectorAll('.n-date-panel-month-calendar__picker-col-item') ?? [];
    months[2]?.click();
  })()`);
  await sleep(200);
  await evaluate(`[...document.querySelectorAll('.n-date-panel--month .n-button')].find(b => b.textContent.trim() === '确认')?.click()`);
  await sleep(400);
  const marchLabel = await evaluate(`document.querySelector('.usage-view .win-label')?.textContent ?? ''`);
  report('选 3 月 → 主筛选收窄到整月', /2026-03-01/.test(marchLabel) && /2026-03-31/.test(marchLabel), marchLabel);
  try {
    const pickedShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v21-month-picked.png'), Buffer.from(pickedShot.data, 'base64'));
  } catch { console.log('  [shot] 按月选中截图跳过'); }
  if (await evaluate(`Boolean(document.querySelector('.n-date-panel--month'))`)) {
    await evaluate(`document.querySelector('.heatmap-view .detail-toolbar .n-date-picker input')?.click()`);
    await sleep(150);
  }
  await evaluate(`document.querySelector('.heatmap-view .view-switch .n-date-picker input')?.click()`);
  await sleep(250);
  await evaluate(`(() => {
    const cells = [...document.querySelectorAll('.n-date-panel--month .n-date-panel-month-calendar__picker-col-item')];
    cells.find(c => (c.textContent || '').includes('2025'))?.click();
  })()`);
  await sleep(400);
  const yearApplied = await evaluate(`document.querySelector('.usage-view .win-label')?.textContent ?? ''`);
  const keptMonth = await evaluate(`document.querySelector('.heatmap-view .detail-toolbar .n-date-picker input')?.value ?? ''`);
  report('切年 2025 → 主筛选整年且月份保留 03', /2025-01-01/.test(yearApplied) && /2025-12-31/.test(yearApplied) && keptMonth === '2025-03',
    JSON.stringify({ yearApplied, keptMonth }));
  // 恢复现场：回到「近 7 天 + 今年 + 年总览」，后续断言依赖这份状态
  await evaluate(`[...document.querySelectorAll('.usage-view .filter-row .n-button')].find(b => b.textContent.trim() === '近 7 天')?.click()`);
  await sleep(400);
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .view-switch .n-button')).find(b => b.textContent.includes('年总览'))?.click()`);
  await sleep(200);
  try {
    const zoomShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v21-month.png'), Buffer.from(zoomShot.data, 'base64'));
  } catch { console.log('  [shot] 按月放大截图跳过'); }
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .view-switch .n-button')).find(b => b.textContent.includes('来源矩阵'))?.click()`);
  try {
    const mxShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v21-matrix.png'), Buffer.from(mxShot.data, 'base64'));
  } catch { console.log('  [shot] 来源矩阵截图跳过'); }
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .view-switch .n-button')).find(b => b.textContent.includes('年总览'))?.click()`);
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .head-actions .n-button')).find(b => b.textContent.includes('年总览'))?.click()`);
  await evaluate(`document.querySelectorAll('.usage-view .metric-card').forEach(c => c.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true })))`);
  try {
    const usageShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v11-usage.png'), Buffer.from(usageShot.data, 'base64'));
  } catch { console.log('  [shot] 用量截图跳过（CDP 截图超时，不影响功能断言）'); }

  async function verifyViewport(width, height, label) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    const layout = await evaluate(`(() => {
      const body = document.querySelector('.usage-main');
      const view = body?.firstElementChild;
      return { viewport: [innerWidth, innerHeight], pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth, viewRight: view?.getBoundingClientRect().right ?? 0, bodyRight: body?.getBoundingClientRect().right ?? 0 };
    })()`);
    if (layout.pageOverflow > 0 || layout.bodyOverflow > 0) {
      const offenders = await evaluate(`(() => { const br = document.querySelector('.usage-main').getBoundingClientRect().right;
        return [...document.querySelectorAll('.usage-main *')].filter(e => e.getBoundingClientRect().right > br + 2)
          .slice(0, 6).map(e => e.className + ':' + Math.round(e.getBoundingClientRect().right - br)); })()`);
      console.log('  [overflow-diag]', JSON.stringify({ layout, offenders }));
    }
    report(`${label} 无页面级溢出`, layout.viewport[0] === width && layout.viewport[1] === height
      && layout.pageOverflow <= 0 && layout.bodyOverflow <= 0 && layout.viewRight <= layout.bodyRight + 1,
    `视口 ${layout.viewport.join('×')}，溢出 ${layout.pageOverflow}px`);
    const cols = await evaluate(`getComputedStyle(document.querySelector('.heatmap-view .month-grid')).gridTemplateColumns.split(' ').length`);
    const cw = await evaluate(`Math.round(document.querySelector('.heatmap-view').getBoundingClientRect().width)`);
    const expected = cw < 1080 ? 3 : cw < 1500 ? 4 : 6;
    report(`${label} 日历列数自适应`, cols === expected, `${cols} 列（容器 ${cw}px，预期 ${expected}）`);
    const square = await evaluate(`(() => { const c = document.querySelector('.heatmap-view .day-cell'); if (!c) return false; const r = c.getBoundingClientRect(); return Math.abs(r.width - r.height) <= 1.5; })()`);
    const hint = await evaluate(`document.querySelector('.heatmap-view .heat-hint')?.textContent ?? ''`);
    report(`${label} 日期格正方形 + 描述不含布局尺寸`, square && !/3×4|4×3|6×2/.test(hint));
  }
  await verifyViewport(1160, 720, '用量 1160×720');
  await verifyViewport(900, 640, '用量 900×640');
  await send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  report('02:18 超宽窗每日格放大铺子格矩阵', await evaluate(`(() => {
    const s = document.querySelector('.heatmap-view .day-subgrid');
    return Boolean(s) && getComputedStyle(s).display === 'grid';
  })()`));
  try {
    const xlShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v23-xl.png'), Buffer.from(xlShot.data, 'base64'));
  } catch { console.log('  [shot] 超宽窗截图跳过'); }
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  const scrollBefore = await evaluate(`(() => { const el = document.querySelector('.usage-main'); return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight }; })()`);
  await evaluate(`(() => { const el = document.querySelector('.usage-main'); el.scrollTop = 60; el.dispatchEvent(new Event('scroll')); return el.scrollTop; })()`);
  await sleep(200);
  const scrollAfter = await evaluate(`document.querySelector('.usage-main').scrollTop`);
  const stickyTop = await evaluate(`(() => { const head = document.querySelector('.usage-view .filter-head'); const box = document.querySelector('.usage-main'); return Math.round(head.getBoundingClientRect().top - box.getBoundingClientRect().top); })()`);
  report('滚动容器生效 + sticky 筛选 + KPI 压缩',
    scrollAfter > 0 && stickyTop === 0 && Boolean(await evaluate(`document.querySelector('.usage-view .compact-kpi')`)),
    `最大 ${Math.round(scrollBefore.max)}px，滚动 ${Math.round(scrollAfter)}px，sticky 偏移 ${stickyTop}px`);
  await evaluate(`document.querySelector('.usage-main').scrollTop = 0`);
  await sleep(200);

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('全部采集'))?.click()`);
  const note = await waitFor(`document.querySelector('.usage-view .notice-line')?.textContent ?? ''`, '采集完成提示', 20000);
  report('全部采集流程', /采集完成/.test(String(note)), String(note).trim().slice(0, 80));
  // 摘要行（V19）：报告块改一行，不再铺 22 个来源；有「查看详情」入口
  const summary = await evaluate(`(() => {
    const box = document.querySelector('.usage-view .ingest-summary');
    if (!box) return null;
    return { text: box.textContent.replace(/\\s+/g, ' ').trim().slice(0, 120), hasDetail: /查看详情/.test(box.textContent) };
  })()`);
  report('本次采集摘要行：一行展示 + 查看详情入口', Boolean(summary?.hasDetail) && /新增/.test(String(summary?.text)), String(summary?.text ?? '无摘要行'));
  report('顶部一级导航：首页 / 采集报告 / 设置', await evaluate(`(() => {
    const texts = [...document.querySelectorAll('.app-header .n-button')].map(b => b.textContent.replace(/\\s+/g, ' ').trim());
    return texts.some(t => t === '首页') && texts.some(t => t.includes('采集报告')) && texts.some(t => t.includes('设置'));
  })()`));
  // 采集历史整页：点「采集报告」进入，左侧表格有记录，右侧可展开详情
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('采集报告'))?.click()`);
  await sleep(700);
  report('采集历史：整页打开 + 表格有记录', await evaluate(`Boolean(document.querySelector('.ingest-history-view')) && document.querySelectorAll('.ih-table tbody tr').length >= 1`),
    `行数 ${await evaluate(`document.querySelectorAll('.ih-table tbody tr').length`)}`);
  const psel = await evaluate(`(() => { const r = document.querySelector('.ih-pager .n-select')?.getBoundingClientRect(); return r ? { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) } : null; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: psel.x, y: psel.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: psel.x, y: psel.y, button: 'left', clickCount: 1 });
  await waitFor(`document.querySelectorAll('.n-base-select-option').length === 5`, '采集历史分页选项');
  report('13:24 采集历史默认 30 条 + 分页大小 30/50/100/500/1000', await evaluate(`(() => {
    const opts = [...document.querySelectorAll('.n-base-select-option')].map(e => e.textContent.trim());
    return JSON.stringify(opts) === JSON.stringify(['30','50','100','500','1000']);
  })()`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate(`document.querySelector('.ih-table tbody tr')?.click()`);
  await waitFor(`document.querySelector('.ih-detail-head')`, '采集历史详情面板', 8000);
  const detailText = String(await evaluate(`document.querySelector('.ih-detail-body')?.textContent ?? ''`) ?? '');
  report('采集历史：详情只展示有结果的来源，无变化折叠', /有采集结果/.test(detailText) && /无变化/.test(detailText), detailText.replace(/\s+/g, ' ').slice(0, 80));
  // 首页跳转（2026-12-30）：采集报告再次点击 / 品牌标识点击都可回到首页（用量总览）
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('采集报告'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .metric-card'))`, '采集报告再次点击返回首页');
  report('采集报告页再次点击返回首页', await evaluate(`Boolean(document.querySelector('.usage-view .metric-card')) && !document.querySelector('.ingest-history-view')`));
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('采集报告'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.ingest-history-view'))`, '重新进入采集报告');
  await evaluate(`document.querySelector('.app-brand')?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .metric-card'))`, '品牌标识返回首页');
  report('品牌标识点击返回首页', await evaluate(`Boolean(document.querySelector('.usage-view .metric-card')) && !document.querySelector('.ingest-history-view')`));
  // 切回用量页：设置按钮两次点击（设置 → 用量）
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('设置'))?.click()`);
  await sleep(300);
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('设置'))?.click()`);
  await sleep(400);

  await evaluate(`document.querySelector('.heatmap-view .day-cell.has-data')?.click()`);
  await waitFor(`document.querySelector('.heatmap-view .range-summary')`, '日历选日');
  report('18:56 单日来源占比条 + 完整明细（非横柱）', await evaluate(`(() => {
    const rows = document.querySelectorAll('.heatmap-view .share-row');
    const track = document.querySelector('.heatmap-view .share-track');
    return rows.length > 0 && Boolean(track) && !document.querySelector('.heatmap-view .range-bars');
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .range-summary .n-button')).find(b => b.textContent.includes('应用到主筛选'))?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('自然范围')`, '日历下钻生效');
  report('年度日历导航 + J 日期控件双向同步', await evaluate(`(() => { const inp = document.querySelector('.usage-view .n-date-picker input'); return Boolean(inp?.value); })()`));
  await evaluate(`(() => {
    const cells = [...document.querySelectorAll('.heatmap-view .day-cell')];
    const active = cells.findIndex(c => c.classList.contains('has-data'));
    if (active < 7) return;
    cells[active - 6].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    cells[active].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  })()`);
  await waitFor(`document.querySelector('.heatmap-view .range-summary')`, '日历短区间');
  report('21.10 日历单击当日汇总 + Shift 区间', await evaluate(`/应用到主筛选/.test(document.querySelector('.heatmap-view .range-summary')?.textContent ?? '')`));
  report('21:21 来源≤5 按日分组柱（每个 agent 独立一根）', await evaluate(`(() => {
    const days = document.querySelectorAll('.heatmap-view .group-day');
    const cols = document.querySelectorAll('.heatmap-view .group-col');
    return days.length > 1 && cols.length >= days.length && Boolean(document.querySelector('.heatmap-view .grouped-legend'));
  })()`));
  report('01:41 柱高按区间最大值归一化', await evaluate(`(() => {
    const hs = [...document.querySelectorAll('.heatmap-view .group-col')].map(e => parseFloat(e.style.height));
    return hs.length > 1 && Math.max(...hs) >= 95 && Math.min(...hs) < Math.max(...hs);
  })()`));
  report('02:25 柱子有固定槽位色', await evaluate(`(() => {
    const fills = [...document.querySelectorAll('.heatmap-view .group-col, .heatmap-view .bar-fill')];
    return fills.length > 0 && fills.every(f => getComputedStyle(f).backgroundColor !== 'rgba(0, 0, 0, 0)');
  })()`));
  const barWidth = await evaluate(`(() => { const b = document.querySelector('.grouped-track, .range-bars'); const s = document.querySelector('.range-summary'); return b && s ? { bw: Math.round(b.getBoundingClientRect().width), sw: Math.round(s.getBoundingClientRect().width) } : null; })()`);
  report('12-25 短区间柱状图铺满宽度', barWidth && barWidth.sw - barWidth.bw <= 30, JSON.stringify(barWidth));
  await evaluate(`(() => {
    const cells = [...document.querySelectorAll('.heatmap-view .day-cell')];
    const active = cells.findIndex(c => c.classList.contains('has-data'));
    if (active < 30) return;
    // 跳过月首空白格（:data-day 为空），否则跨月/换日时点击落空 → 区间图表不出现（日期敏感）
    let start = active - 30;
    while (start > 0 && !cells[start].dataset.day) start--;
    cells[start].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    cells[active].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  })()`);
  await waitFor(`Boolean(document.querySelector('.heatmap-view .range-line'))`, '长区间折线图');
  report('12-25 超过 16 天自动折线展示', await evaluate(`Boolean(document.querySelector('.heatmap-view .line-path')) && !document.querySelector('.heatmap-view .range-bars')`));
  report('22:14 折线区高度舒展（非扁平）', await evaluate(`(() => {
    const svg = document.querySelector('.heatmap-view .line-svg');
    return Boolean(svg) && svg.getBoundingClientRect().height >= 140 && svg.getAttribute('viewBox') === '0 0 1000 160';
  })()`));
  report('01:41 折线有真实连线（非贴底）', await evaluate(`(() => {
    const pl = document.querySelector('.heatmap-view .line-path');
    if (!pl) return false;
    const ys = pl.getAttribute('points').split(' ').map(p => Number(p.split(',')[1]));
    return ys.length > 2 && Math.max(...ys) - Math.min(...ys) > 5;
  })()`));
  report('23:07 折线圆点对齐折线且最右不越界', await evaluate(`(() => {
    const pl = document.querySelector('.heatmap-view .line-path');
    const dots = [...document.querySelectorAll('.heatmap-view .line-dot')];
    if (!pl || !dots.length) return false;
    const pts = new Set(pl.getAttribute('points').split(' ').map(p => p.split(',').map(Number).map(n => n.toFixed(1)).join(',')));
    const xs = dots.map(d => Number(d.getAttribute('cx')));
    return dots.every(d => pts.has(Number(d.getAttribute('cx')).toFixed(1) + ',' + Number(d.getAttribute('cy')).toFixed(1)))
      && Math.min(...xs) >= 15 && Math.max(...xs) <= 985;
  })()`));
  report('12-27 折线图左侧刻度轴与网格线对齐', await evaluate(`(() => {
    const svg = document.querySelector('.heatmap-view .line-svg');
    const ticks = [...document.querySelectorAll('.heatmap-view .y-tick')];
    const grids = [...document.querySelectorAll('.heatmap-view .line-grid')];
    if (!svg || ticks.length < 2 || !grids.length) return false;
    const sr = svg.getBoundingClientRect();
    return ticks.every(t => {
      const r = t.getBoundingClientRect();
      const cy = r.top + r.height / 2;
      return grids.some(g => {
        const y = Number(g.getAttribute('y1'));
        return Math.abs((sr.top + (y / 160) * sr.height) - cy) <= 2;
      });
    });
  })()`));
  // 悬浮气泡：真实鼠标移到圆点上 → 气泡出现并带当日信息（旧版是左上角固定一行文字）
  await evaluate(`(() => { document.querySelector('.heatmap-view .range-line')?.scrollIntoView({ block: 'center' }); })()`);
  await sleep(400);
  const dotXY = await evaluate(`(() => {
    const dots = [...document.querySelectorAll('.heatmap-view .line-dot')];
    // 只取**视口内**的圆点（否则鼠标事件落在视口外，气泡不会出现 → 假红）
    const boxes = dots.map(d => d.getBoundingClientRect())
      .filter(r => r.width > 0 && r.top > 60 && r.bottom < innerHeight - 60 && r.left > 0 && r.right < innerWidth);
    if (!boxes.length) return null;
    const pick = boxes[Math.floor(boxes.length / 2)];
    return { x: Math.round(pick.left + pick.width / 2), y: Math.round(pick.top + pick.height / 2) };
  })()`);
  if (dotXY) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dotXY.x, y: dotXY.y });
  await sleep(400);
  report('12-27 折线悬浮气泡跟随鼠标', await evaluate(`(() => {
    const t = document.querySelector('.heatmap-view .calendar-tip');
    return Boolean(t) && /\\d{4}-\\d{2}-\\d{2}/.test(t.querySelector('.tip-head')?.textContent ?? '');
  })()`));
  report('12-27 旧版左上角固定信息行已移除', await evaluate(`!document.querySelector('.heatmap-view .line-tip-slot')`));
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .range-summary .n-button')).find(b => b.textContent.includes('清除'))?.click()`);
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '近 7 天')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('自然范围')`, '回到自然范围');

  await evaluate(`Array.from(document.querySelectorAll('.data-section .n-button')).find(b => b.textContent.trim() === '接出方')?.click()`);
  await waitFor(`document.querySelectorAll('.usage-view .rank-row').length >= 1`, '接出方榜单');
  report('23:00 CodeArts 与 CodeBuddy 不再合并展示', await evaluate(`!(document.querySelector('.data-section')?.textContent ?? '').includes('CodeArts / CodeBuddy')`));
  await evaluate(`document.querySelector('.usage-view .rank-row .rank-name')?.click()`);
  await waitFor(`document.querySelectorAll('.downshift-bar .n-tag').length >= 1`, '下钻标记');
  report('23:00 下钻明细非空', await evaluate(`!/没有符合条件的明细/.test(document.querySelector('.data-section')?.textContent ?? '')`));
  await evaluate(`Array.from(document.querySelectorAll('.data-section .back-row .n-button')).find(b => b.textContent.includes('返回榜单'))?.click()`);
  await waitFor(`document.querySelectorAll('.downshift-bar .n-tag').length === 0`, '返回榜单');
  report('23:00 返回榜单恢复「接出方」而非固定「供应商/渠道」', await evaluate(`(() => {
    const active = [...document.querySelectorAll('.data-section .n-button')].find(b => b.textContent.trim() === '接出方');
    return Boolean(active) && !document.querySelector('.downshift-bar');
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.data-section .n-button')).find(b => b.textContent.trim() === '模型')?.click()`);
  await waitFor(`document.querySelectorAll('.usage-view .rank-row').length >= 2`, '模型榜单');
  report('分布榜单分段切换 + 缓存命中列', /缓存命中/.test(String(await evaluate(`document.querySelector('.data-section thead')?.textContent ?? ''`))),
    `${await evaluate(`document.querySelectorAll('.usage-view .rank-row').length`)} 行`);
  await evaluate(`document.querySelector('.usage-view .rank-row .n-checkbox')?.click()`);
  await waitFor(`document.querySelectorAll('.downshift-bar .n-tag').length >= 1`, '下钻标记');
  report('榜单多选下钻（仅作用于明细）', await evaluate(`document.querySelectorAll('.downshift-bar .n-tag').length >= 1`));
  report('下钻后隐藏分类按钮（仅返回上一级）', await evaluate(`!document.querySelector('.data-section .head-actions .n-button')`));
  await evaluate(`Array.from(document.querySelectorAll('.downshift-bar .n-button')).find(b => b.textContent.includes('清空下钻'))?.click()`);
  await waitFor(`document.querySelectorAll('.downshift-bar .n-tag').length === 0`, '清空下钻');

  await evaluate(`Array.from(document.querySelectorAll('.data-section .n-button')).find(b => b.textContent.trim() === '按日')?.click()`);
  await waitFor(`/显示全部/.test(document.querySelector('.data-section')?.textContent ?? '')`, '按日全貌切换');
  await evaluate(`Array.from(document.querySelectorAll('.data-section .n-button')).find(b => /显示全部/.test(b.textContent))?.click()`);
  const dayRowCount = Number(await evaluate(`document.querySelectorAll('.data-section .rank-row').length`) ?? 0);
  report('A 按日榜单补齐窗口全貌', dayRowCount >= 7, `${dayRowCount} 天（含零调用日）`);
  await evaluate(`Array.from(document.querySelectorAll('.data-section .n-button')).find(b => b.textContent.trim() === '模型')?.click()`);

  // C 成本卡一键生成 → 自动进入设置页并打开初始化向导（含 D 余额登记行）
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .metric-card')).find(c => /成本/.test(c.textContent))?.querySelector('.n-button')?.click()`);
  await waitFor(`document.querySelector('.settings-shell') ? true : false`, '一键生成跳转设置页');
  await waitFor(`/余额登记（只需填数字/.test(document.querySelector('.settings-extras')?.textContent ?? '')`, '向导余额登记行');
  report('23:07 向导写入按钮 + 查询条件 + 固定高度内滚', await evaluate(`(() => {
    const t = document.querySelector('.settings-extras')?.textContent ?? '';
    const box = document.querySelector('.wizard-card .table-scroll');
    const page = document.querySelector('.settings-page');
    const content = document.querySelector('.settings-content');
    const boxH = box ? Math.round(box.getBoundingClientRect().height) : 0;
    return t.includes('写入初始化数据') && t.includes('查询渠道 / 模型') && t.includes('全部渠道')
      && Boolean(box) && boxH >= 100 && getComputedStyle(box).overflowY === 'auto'
      && Boolean(page) && Math.round(content.getBoundingClientRect().height) >= boxH
      && /余额登记（只需填数字/.test(t);
  })()`));
  report('C+D 一键生成自动开向导且含余额登记', true);
  await evaluate(`Array.from(document.querySelectorAll('.wizard-card .n-button')).find(b => b.textContent.includes('取消'))?.click()`);
  report('21.9 初始化向导独立 tab + 导出默认模板', await evaluate(`[...document.querySelectorAll('.settings-nav-item')].some(b => b.textContent.includes('初始化向导'))
    && /导出默认模板/.test(document.querySelector('.settings-content')?.textContent ?? '')`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.source-table tbody tr').length >= 3`, '预置 agent 清单加载');

  report('设置页内联两列分栏（非抽屉/弹窗）',
    await evaluate(`Boolean(document.querySelector('.settings-nav')) && !document.querySelector('.n-drawer') && document.querySelectorAll('.settings-nav-item').length === 7`));
  report('21:24 通用偏好独立拆分 + 去掉多余「设置」标题', await evaluate(`(() => {
    const nav = document.querySelector('.settings-nav');
    const items = [...document.querySelectorAll('.settings-nav-item')].map(b => b.textContent.trim());
    const src = document.querySelector('.settings-content')?.textContent ?? '';
    return Boolean(nav) && !document.querySelector('.settings-nav-title')
      && items.includes('通用偏好') && !src.includes('来源导航位置');
  })()`));
  await evaluate(`document.querySelector('.notif-bell')?.click()`);
  await waitFor(`Boolean(document.querySelector('.notif-drawer'))`, '通知抽屉展开');
  report('21:24 通知抽屉避开 52px 标题栏', await evaluate(`getComputedStyle(document.querySelector('.notif-drawer')).top === '52px'`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  report('02:11 四列状态 + 单采按钮 + enabled 来源不再误标', await evaluate(`(() => {
    const t = document.querySelector('.source-table');
    const head = t?.querySelector('thead')?.textContent ?? '';
    const txt = t?.textContent ?? '';
    const firstRow = t?.querySelector('tbody tr')?.textContent ?? '';
    return Boolean(t) && head.includes('适配状态') && head.includes('用量状态') && head.includes('接入状态') && head.includes('采集状态')
      && /单采/.test(txt) && /精确记录/.test(txt) && /估算记录/.test(txt)
      && firstRow.includes('已适配') && !firstRow.includes('未发现');
  })()`));
  report('18:05 四列状态各自独立筛选下拉 + 关键词框不含状态', await evaluate(`(() => {
    const bar = document.querySelector('#sec-sources .filter-bar');
    const sels = [...(bar?.querySelectorAll('.n-select') ?? [])];
    const phs = sels.map(e => e.textContent.trim());
    const kw = bar?.querySelector('input')?.getAttribute('placeholder') ?? '';
    return sels.length === 4
      && phs.includes('适配状态') && phs.includes('用量状态') && phs.includes('接入状态') && phs.includes('采集状态')
      && !kw.includes('状态');
  })()`));
  report('18:20 路径换行 + 类型左固定 + 采集状态右侧操作列左边固定', await evaluate(`(() => {
    const head = [...document.querySelectorAll('.source-table thead th')].map(e => e.className);
    const kind = document.querySelector('.source-table td.col-kind');
    const collect = document.querySelector('.source-table td.col-collect');
    const path = document.querySelector('.source-table td.col-path');
    return head.indexOf('col-collect') === head.indexOf('col-op') - 1
      && getComputedStyle(kind).position === 'sticky' && getComputedStyle(kind).left === '174px'
      && getComputedStyle(collect).position === 'sticky' && getComputedStyle(collect).right === '132px'
      && getComputedStyle(path).whiteSpace === 'normal';
  })()`));
  report('21:35 来源表填满剩余高度+分页+采集状态无「已接入」+圆角Tag', await evaluate(`(() => {
    const wrap = document.querySelector('.source-wrap');
    const ceils = [...document.querySelectorAll('.source-table tbody .col-collect')].map(c => c.textContent.trim());
    const pager = wrap?.parentElement?.querySelector('.pager');
    const tags = [...document.querySelectorAll('.source-table tbody .col-status .n-tag, .source-table tbody .col-usage .n-tag, .source-table tbody .col-access .n-tag, .source-table tbody .col-collect .n-tag')];
    const page = wrap?.closest('.settings-page');
    const content = document.querySelector('.settings-content');
    const h = wrap ? Math.round(wrap.getBoundingClientRect().height) : 0;
    return Boolean(wrap && pager && page) && h >= 200 && getComputedStyle(wrap).overflowY === 'auto'
      && Math.round(page.getBoundingClientRect().height) <= Math.round(content.getBoundingClientRect().height) + 1
      && ceils.length > 0 && ceils.every(t => t !== '已接入')
      && tags.length > 0 && tags.every(t => /n-tag--round/.test(t.className));
  })()`));
  report('10:21 纯色块图标触发 NColorPicker 完整渐变面板', await evaluate(`(() => {
    const btn = document.querySelector('.source-table tbody .n-color-picker');
    const val = btn?.querySelector('.n-color-picker__value');
    const th = document.querySelector('.source-table thead .col-op');
    const thIdx = document.querySelector('.source-table thead .col-idx');
    const op = document.querySelector('.source-table tbody .col-op');
    return Boolean(btn && th && thIdx && op) && btn.getBoundingClientRect().width <= 28
      && val && getComputedStyle(val).display === 'none'
      && op.getBoundingClientRect().width >= 130
      && getComputedStyle(th).position === 'sticky' && getComputedStyle(thIdx).left === '0px';
  })()`));
  // 2026-12-30 回归：横向+纵向滚到最右下后，「操作 / 色槽」表头必须仍吸顶在表头可见区（th 不能是 inline-flex）
  await evaluate(`(() => { const w = document.querySelector('.source-wrap'); w.scrollTop = w.scrollHeight; w.scrollLeft = w.scrollWidth; })()`);
  await sleep(150);
  report('来源表横纵滚动后「操作 / 色槽」表头仍吸顶可见', await evaluate(`(() => {
    const w = document.querySelector('.source-wrap');
    const th = document.querySelector('.source-table thead th.col-op');
    if (!w || !th) return false;
    const wr = w.getBoundingClientRect();
    const tr = th.getBoundingClientRect();
    return Math.abs(tr.top - wr.top) <= 3 && tr.right <= wr.right && tr.right >= wr.right - 24
      && getComputedStyle(th).display === 'table-cell' && tr.height > 0 && tr.width >= 130;
  })()`));
  await evaluate(`(() => { const w = document.querySelector('.source-wrap'); w.scrollTop = 0; w.scrollLeft = 0; })()`);
  await sleep(150);
  await evaluate(`document.querySelector('.source-table tbody .n-color-picker')?.click()`);
  await waitFor(`Boolean(document.querySelector('.n-color-picker-panel'))`, 'NColorPicker 渐变面板');
  await waitFor(`Boolean(document.querySelector('.n-color-picker-panel'))`, 'NColorPicker 渐变面板', 5000);
  report('10:21 弹出完整渐变取色面板（含色域与 hex 输入）', await evaluate(`Boolean(document.querySelector('.n-color-picker-panel .n-color-picker-control'))`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  // 自定义 hex 颜色在切 tab 与日历 loadYear 之后仍保持，不被 ensureColorSlots 抹回
  await evaluate(`window.molens.settingsSave({ colorSlots: { zcode: '#12AB34' } })`);
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('费率与定价'))?.click()`);
  await sleep(250);
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.source-table tbody tr').length > 0`, '切回来源表校验颜色');
  await sleep(400);
  report('13:50 自定义颜色持久化且不被日历自动分配抹回', await evaluate(`(async () => {
    const s = await window.molens.settingsGet();
    return String(s.colorSlots?.zcode ?? '').toLowerCase() === '#12ab34';
  })()`));
  await evaluate(`window.molens.settingsSave({ colorSlots: {} })`);
  const settingRows = Number(await evaluate(`document.querySelectorAll('.settings-extras tbody tr').length`) ?? 0);
  const settingsText = String(await evaluate(`document.querySelector('.settings-content')?.textContent ?? ''`) ?? '');
  report('预置 agent 清单 + 四列状态',
    settingRows >= 3 && /用量状态/.test(settingsText),
    `${settingRows} 行（隔离 HOME 仅内置来源，本机真实扫描另见设计文档 6.5 节）`);
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('通用偏好'))?.click()`);
  const prefsText = String(await evaluate(`document.querySelector('.settings-content')?.textContent ?? ''`) ?? '');
  report('v1.2 偏好与查询（通用偏好独立 tab）',
    /自动采集周期/.test(prefsText) && /单价显示单位/.test(prefsText) && /显示延迟指标/.test(prefsText)
    && /日历跟随时间窗口/.test(prefsText) && /来源导航位置/.test(prefsText) && /界面字号/.test(prefsText)
    && /Token 数量单位/.test(prefsText) && /中文量级（万\/亿）/.test(prefsText)
    && /查询软件/.test(settingsText) && /口径说明/.test(settingsText) && !/导出默认模板/.test(settingsText));
  console.log('  [zoom-diag]', JSON.stringify(await evaluate(`(() => document.querySelector('.settings-content .pref-row')?.outerHTML.slice(0, 400))()`)));
  const zsel = await evaluate(`(() => { const row = [...document.querySelectorAll('.settings-content .pref-row')].find(r => r.textContent.includes('界面字号')); const r = row?.querySelector('.n-select')?.getBoundingClientRect(); return r ? { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) } : null; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: zsel.x, y: zsel.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: zsel.x, y: zsel.y, button: 'left', clickCount: 1 });
  await waitFor(`[...document.querySelectorAll('.n-base-select-option')].some(e => e.textContent.includes('115%'))`, '字号选项');
  await sleep(250); // 等 NSelect 下拉过渡结束，避免坐标漂移点空
  const opt = await evaluate(`(() => { const e = [...document.querySelectorAll('.n-base-select-option')].find(x => x.textContent.includes('115%')); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: opt.x, y: opt.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: opt.x, y: opt.y, button: 'left', clickCount: 1 });
  await waitFor(`document.documentElement.style.zoom === '1.15'`, '字号生效', 5000);
  report('21:55 界面字号配置生效（85%~135% 限幅）', await evaluate(`document.documentElement.style.zoom === '1.15'`));
  await evaluate(`window.molens.settingsSave({ uiScale: 1 }); document.documentElement.style.zoom = '1';`);
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.settings-extras tbody .col-idx').length > 0`, '来源表重载');
  await evaluate(`[...document.querySelectorAll('.settings-extras .ex-head .n-button')].find(b => b.textContent.includes('自定义来源'))?.click()`);
  await waitFor(`Boolean(document.querySelector('#sec-custom')) && (document.querySelector('.n-drawer')?.getBoundingClientRect().width ?? 0) > 0`, '自定义来源抽屉');
  report('22:30 费率序号非 NaN + 自定义来源抽屉可选适配器模板', await evaluate(`(() => {
    const idx = [...document.querySelectorAll('.settings-extras tbody .col-idx')].map(c => c.textContent.trim());
    const custom = document.querySelector('#sec-custom')?.textContent ?? '';
    return idx.length > 0 && !idx.some(v => /NaN/.test(v)) && /适配器模板|通用字段映射/.test(custom) && !document.querySelector('#sec-custom table');
  })()`));
  await evaluate(`document.querySelector('.n-drawer .n-base-close')?.click()`);
  await sleep(450);
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('费率与定价'))?.click()`);
  await waitFor(`Boolean(document.querySelector('#sec-pricing'))`, '费率页加载');
  report('21:55 费率表填满剩余高度（表内滚动）+ 统一分页选项', await evaluate(`(() => {
    const sec = document.querySelector('#sec-pricing');
    const box = sec?.querySelector('.fixed-table');
    return Boolean(sec && sec.querySelector('.pager'))
      && (!box || (Math.round(box.getBoundingClientRect().height) >= 120 && getComputedStyle(box).overflowY === 'auto'));
  })()`));
  const rsel = await evaluate(`(() => { const e = document.querySelector('#sec-pricing .rule-form .n-select'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), txt: e.textContent.trim() }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rsel.x, y: rsel.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rsel.x, y: rsel.y, button: 'left', clickCount: 1 });
  await sleep(250);
  await waitFor(`document.querySelectorAll('.n-base-select-option').length > 3`, '费率渠道全量选项');
  report('20:15 费率渠道下拉覆盖全部已配置来源与默认价目', await evaluate(`document.querySelectorAll('.n-base-select-option').length > 3`));
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.settings-extras tbody .col-idx').length > 0`, '来源表重载');
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('关于'))?.click()`);
  await waitFor(`/关于墨镜/.test(document.querySelector('.settings-content')?.textContent ?? '')`, '关于页');
  report('23:15 本机数据根与换机覆盖提示（关于页折叠区）', await evaluate(`(() => {
    const t = document.querySelector('.settings-content')?.textContent ?? '';
    return Boolean(document.querySelector('.about-paths')) && /本机数据根/.test(t);
  })()`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.settings-extras tbody .col-idx').length > 0`, '来源表重载');
  report('21:48 数据源页无探针/重复向导按钮', await evaluate(`(() => {
    const btns = [...document.querySelectorAll('.settings-extras .n-button')].map(b => b.textContent.trim());
    return !btns.some(t => /适配器探针|初始化向导/.test(t));
  })()`));
  try {
    const srcShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v11-sources.png'), Buffer.from(srcShot.data, 'base64'));
  } catch { console.log('  [shot] 来源表截图跳过'); }
  // 2026-12-28：适配器数量已不是固定的 16 款（后续又接入 pi / iflow / teleagent 等）⇒ 断言改为「≥16 款」。
  // 注：来源表分页（每页 15 条），不能在当前页里点名找 Qoder CN / marvis / lingma（可能翻到后面几页）。
  report('02:11 专用适配器已注册（≥16 款）', await evaluate(`(() => {
    const txt = document.querySelector('.settings-extras')?.textContent ?? '';
    const m = txt.match(/(\\d+) 个本机来源/);
    return Boolean(m) && Number(m[1]) >= 16 && document.querySelectorAll('.source-table tbody .col-name').length > 0;
  })()`));
  report('12-27 Qoder CN 与 QoderWork CN 分列为两个来源', await evaluate(`(() => {
    const names = [...document.querySelectorAll('.source-table tbody .col-name')].map(td => td.textContent.trim());
    return names.includes('Qoder CN') && names.includes('QoderWork CN');
  })()`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('积分消耗'))?.click()`);
  await waitFor(`/不推算 token/.test(document.querySelector('.settings-extras')?.textContent ?? '')`, '积分消耗独立 tab');
  report('12:41 积分消耗独立 tab（纯本机统计）', await evaluate(`(() => {
    const t = document.querySelector('.settings-extras')?.textContent ?? '';
    return /积分消耗/.test(t) && /不推算 token/.test(t) && !/导入额度模板/.test(t)
      && !document.querySelector('.source-table') && !document.querySelector('.settings-extras .sub-tabs');
  })()`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('费率与定价'))?.click()`);
  await waitFor(`/本地费率表/.test(document.querySelector('.settings-extras')?.textContent ?? '')`, '费率与定价独立 tab');
  report('10:37 费率与定价独立 tab', await evaluate(`(() => {
    const t = document.querySelector('.settings-extras')?.textContent ?? '';
    const idx = [...document.querySelectorAll('.settings-extras tbody .col-idx')].map(c => c.textContent.trim());
    return /导出用户费率/.test(t) && /导出合并视图/.test(t) && /导入本地模板/.test(t) && /默认价目模式/.test(t)
      && !document.querySelector('.source-table') && !idx.some(v => /NaN/.test(v));
  })()`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('数据来源'))?.click()`);
  await waitFor(`document.querySelectorAll('.source-table tbody tr').length > 0`, '切回数据来源加载');
  report('10:37 颜色在表格内配置 + 跟随窗口开关', await evaluate(`(() => {
    const head = document.querySelector('.source-table thead')?.textContent ?? '';
    return head.includes('操作 / 色槽') && document.querySelectorAll('.source-table .n-color-picker').length > 0
      && !document.querySelector('.color-map');
  })()`));
  await evaluate(`[...document.querySelectorAll('.settings-extras .ex-head .n-button')].find(b => b.textContent.includes('自定义来源'))?.click()`);
  await waitFor(`Boolean(document.querySelector('#sec-custom')) && (document.querySelector('.n-drawer')?.getBoundingClientRect().width ?? 0) > 0`, '自定义来源抽屉');
  report('21:55 自定义来源并入主表 + 类型列 + 抽屉表单', await evaluate(`(() => {
    const sec = document.querySelector('#sec-custom');
    const head = document.querySelector('.source-table thead')?.textContent ?? '';
    const kinds = [...document.querySelectorAll('.source-table tbody .col-kind')].map(c => c.textContent.trim());
    return Boolean(sec) && !sec.querySelector('table') && /添加来源/.test(sec.textContent ?? '')
      && head.includes('类型') && kinds.length > 0
      && kinds.every(k => k.startsWith('预置') || k.startsWith('自定义'));
  })()`));
  await evaluate(`document.querySelector('.n-drawer .n-base-close')?.click()`);
  await sleep(450);
  report('20.1~20.5 序号/固定列/口径截断/查询/无二级tab/适配器状态', await evaluate(`(() => {
    const t = document.querySelector('.source-table');
    const head = t?.querySelector('thead')?.textContent ?? '';
    const cell = t?.querySelector('tbody .col-note');
    const btns = [...document.querySelectorAll('.settings-extras .ex-head .n-button')].map(b => b.textContent.trim());
    return Boolean(t) && head.includes('#') && Boolean(cell) && cell.getAttribute('title')
      && !document.querySelector('.settings-extras .sub-tabs')
      && btns.some(x => x.includes('自定义来源'))
      && /查询软件/.test(document.querySelector('.settings-extras')?.textContent ?? '')
      && /个本机来源/.test(document.querySelector('.settings-extras')?.textContent ?? '');
  })()`));

  await evaluate(`Array.from(document.querySelectorAll('.settings-nav-item')).find(b => b.textContent.includes('数据管理'))?.click()`);
  await waitFor(`document.querySelector('.danger-zone') ? true : false`, '危险区');
  report('数据管理：存储清理危险区 + 仅清理墨镜自身存储', await evaluate(`(() => {
    const t = document.querySelector('.danger-zone')?.textContent ?? '';
    return Boolean(document.querySelector('.danger-zone .danger-icon')) && /仅清理墨镜自身存储/.test(t) && /本机明细保留天数/.test(t);
  })()`));
  report('数据管理：账本迁移 + 原始负载瘦身 + 运行日志', await evaluate(`(() => {
    const t = document.querySelector('.settings-content')?.textContent ?? '';
    const buttons = [...document.querySelectorAll('.settings-content button')].map(b => b.textContent.trim());
    const content = document.querySelector('.settings-content');
    return /账本迁移/.test(t) && /换机/.test(t) && /明细原始负载/.test(t) && /运行日志/.test(t)
      && buttons.some(b => b.includes('导出账本')) && buttons.some(b => b.includes('导入账本'))
      && buttons.some(b => b.includes('清除已存的原始负载')) && buttons.some(b => b.includes('查看最近日志'))
      && Math.round(content.scrollHeight) <= Math.round(content.clientHeight) + 2;
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.danger-zone .n-button')).find(b => b.textContent.includes('只清理'))?.click()`);
  await waitFor(`document.querySelector('.n-modal') ? true : false`, '清理确认弹窗');
  await sleep(400); // 等 enter 动画完成，避免与 leave 状态机冲突
  const cleanupText = String(await evaluate(`document.querySelector('.n-modal')?.textContent ?? ''`) ?? '');
  report('清理前预览与不可恢复勾选', /确认清理数据/.test(cleanupText) && /我已了解此操作不可恢复/.test(cleanupText));
  const cancelModal = () => evaluate(`Array.from(document.querySelectorAll('.n-modal .n-button')).find(b => b.textContent.includes('取消'))?.click()`);
  const modalOpen = () => evaluate(`(() => { const m = document.querySelector('.n-modal'); return Boolean(m && getComputedStyle(m).display !== 'none' && m.getBoundingClientRect().width > 0); })()`);
  for (let i = 0; i < 6; i++) {
    if (!await modalOpen()) break;
    await cancelModal();
    await evaluate(`document.querySelector('.n-modal-mask')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
    await sleep(300);
  }
  report('清理弹窗取消关闭', !await modalOpen());

  await evaluate(`Array.from(document.querySelectorAll('.settings-nav-item')).find(b => b.textContent.includes('关于'))?.click()`);
  await waitFor(`/关于墨镜/.test(document.querySelector('.settings-content')?.textContent ?? '')`, '关于页');
  report('关于页（红线 / 数据位置折叠 / 内置声明入口）', await evaluate(`(() => {
    const text = document.querySelector('.settings-content')?.textContent ?? '';
    const btns = [...document.querySelectorAll('.settings-content button')].map(b => b.textContent.trim());
    return /永不上云/.test(text) && Boolean(document.querySelector('.about-hero')) && Boolean(document.querySelector('.about-paths'))
      && btns.some(b => b === '免责声明') && btns.some(b => b === '开发文档')
      && !text.includes('docs/molens') && !text.includes('mokernel/') && !text.includes('resources/docs')
      && !/导出账本|清除已存的原始负载|运行日志/.test(text);
  })()`));
  await evaluate(`[...document.querySelectorAll('.about-docs .n-button')].find(b => b.textContent.trim() === '免责声明')?.click()`);
  await waitFor(`(document.querySelector('.n-modal .doc-view')?.textContent?.length ?? 0) > 100`, '免责声明弹窗');
  report('声明与文档：内置内容弹窗查看（不依赖开发路径）', await evaluate(`(() => {
    const modal = document.querySelector('.n-modal');
    return Boolean(modal && /免责声明/.test(modal.textContent ?? '') && (modal.querySelector('.doc-view')?.textContent?.length ?? 0) > 100);
  })()`));
  await evaluate(`[...document.querySelectorAll('.n-modal .n-button')].find(b => b.textContent.trim() === '关闭')?.click()`);
  await sleep(350);

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('跟随系统'))?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '深色')`, '主题菜单');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '深色')?.click()`);
  await waitFor(`document.documentElement.classList.contains('dark')`, '深色主题生效');
  report('三态主题（深色 + 本地持久化）', await evaluate(`localStorage.getItem('molens-theme')`) === 'dark');
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('设置'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .metric-card'))`, '深色返回用量页');
  await evaluate(`(() => { const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? '')); c?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); })()`);
  await waitFor(`[...document.querySelectorAll('.n-tooltip')].some(t => getComputedStyle(t).display !== 'none' && t.textContent.includes('精确总量'))`, '深色 tooltip');
  const darkTipBg = await evaluate(`(() => { const t = [...document.querySelectorAll('.n-tooltip')].find(x => getComputedStyle(x).display !== 'none' && x.textContent.includes('精确总量')); return t ? getComputedStyle(t).backgroundColor : ''; })()`);
  report('12-25 深色 Tooltip 跟随家族主题', darkTipBg === 'rgb(34, 40, 36)', darkTipBg);
  try {
    const darkShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v11-dark.png'), Buffer.from(darkShot.data, 'base64'));
  } catch { console.log('  [shot] 深色截图跳过（CDP 截图超时，不影响功能断言）'); }

  const token = (await fs.readFile(path.join(dataDir, 'token'), 'utf8')).trim();
  const healthRes = await fetch(`${ledgerBase}/ledger/health?windowHours=24`, { headers: { Authorization: `Bearer ${token}` } });
  const healthJson = await healthRes.json();
  report('账本端点 /ledger/health（Bearer+24h 速率）', healthRes.status === 200 && healthJson.payload?.calls === 3 && healthJson.payload?.burnRate24h?.calls === 3);
  const todayStr = new Date().toISOString().slice(0, 10);
  const rangeRes = await fetch(`${ledgerBase}/ledger/summary?from=${todayStr}&to=${todayStr}`, { headers: { Authorization: `Bearer ${token}` } });
  const rangeJson = await rangeRes.json();
  report('账本端点 /ledger/summary（from/to + 补零日）', rangeRes.status === 200 && rangeJson.payload?.windowFrom === todayStr && rangeJson.payload?.byDay?.length === 1);
  const days0Res = await fetch(`${ledgerBase}/ledger/summary?days=0`, { headers: { Authorization: `Bearer ${token}` } });
  const days0Json = await days0Res.json();
  report('账本端点 /ledger/summary?days=0（全量不钳制）', days0Res.status === 200 && days0Json.payload?.calls === 3);
  const eventDay = days0Json.payload?.byDay?.find(d => d.calls > 0)?.key ?? todayStr;
  const minuteRes = await fetch(`${ledgerBase}/ledger/summary?from=${eventDay}T00:00&to=${eventDay}T23:59`, { headers: { Authorization: `Bearer ${token}` } });
  const minuteJson = await minuteRes.json();
  report('账本端点 /ledger/summary（到时分 ISO 范围）', minuteRes.status === 200 && minuteJson.payload?.calls === 3 && minuteJson.payload?.byDay?.length === 1);
  const creditsRes = await fetch(`${ledgerBase}/ledger/credits`, { headers: { Authorization: `Bearer ${token}` } });
  const creditsJson = await creditsRes.json();
  report('账本端点 /ledger/credits', creditsRes.status === 200 && Array.isArray(creditsJson.payload?.snapshots));
  const noAuthRes = await fetch(`${ledgerBase}/ledger/health`);
  report('端点鉴权（无令牌 401）', noAuthRes.status === 401);

  // 真实滚轮回归：注入 30 行制造溢出，把表格定位到视口内后直接在表格上滚轮（不再预滚表格自身）
  await evaluate(`(() => {
    const tb = document.querySelector('.usage-view .fixed-table tbody');
    for (let i = 0; i < 30; i++) tb.insertAdjacentHTML('beforeend', '<tr><td colspan="11" style="height:38px">diag</td></tr>');
    const m = document.querySelector('.usage-main');
    m.scrollTop = Math.max(0, m.scrollHeight - m.clientHeight);
  })()`);
  await sleep(200);
  const sd2 = await evaluate(`(() => { const r = document.querySelector('.usage-view .fixed-table').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.min(Math.max(Math.round(r.top + r.height/2), 40), 700) }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sd2.x, y: sd2.y, deltaX: 0, deltaY: 300 });
  await sleep(250);
  report('14:16 表格固定 420px 视口内滚轮直接生效', await evaluate(`(() => {
    const ft = document.querySelector('.usage-view .fixed-table');
    const r = ft.getBoundingClientRect();
    const main = document.querySelector('.usage-main');
    return ft.scrollTop > 0 && Math.round(r.height) === 420
      && ft.scrollHeight > ft.clientHeight
      && getComputedStyle(ft).flexBasis === '420px'
      && r.right <= main.getBoundingClientRect().right + 1
      && main.scrollWidth <= main.clientWidth + 1;
  })()`));
  // ── 2026-12-27 15:05 追加：滚轮接管回归（根因 = 外层容器无条件 preventDefault 抢了内层滚轮）
  //  ① 表还有余量时，表内滚轮只能滚表，外层不得跟着动；
  //  ② 表滚到底后，滚轮继续滚外层（滚动链不截断＝「表内滚动、滚到底冒泡外层」）。
  //  做法：只调 scrollTop，**不往 Vue 管理的 DOM 里插节点**（插入会与虚拟 DOM 打架）。
  await evaluate(`(() => {
    const m = document.querySelector('.usage-main');
    const ft = document.querySelector('.usage-view .fixed-table');
    if (!m || !ft) return 'missing';
    ft.scrollTop = 0;
    const mr = m.getBoundingClientRect();
    const ftTop = ft.getBoundingClientRect().top - mr.top + m.scrollTop;
    // 让表格只露出顶部 150px：此时外层**有**滚动余量（表格下半截还在视口下方）
    m.scrollTop = Math.max(0, ftTop - (mr.height - 150));
  })()`);
  // 等外层的滚轮动量彻底停稳（否则上一段测试留下的缓动会带着外层再走十几像素 → 误判"外层被带动"）
  await sleep(900);
  await evaluate(`(() => { const m = document.querySelector('.usage-main'); if (m) m.scrollTop = m.scrollTop; })()`);
  await sleep(250);
  const sd3 = await evaluate(`(() => {
    const m = document.querySelector('.usage-main');
    const ft = document.querySelector('.usage-view .fixed-table');
    if (!m || !ft) return null;
    const mr = m.getBoundingClientRect(), fr = ft.getBoundingClientRect();
    return { x: Math.round(fr.left + fr.width / 2), y: Math.round(Math.min(Math.max(fr.top + 60, mr.top + 10), mr.bottom - 10)) };
  })()`);
  const outerBefore = await evaluate(`Math.round(document.querySelector('.usage-main')?.scrollTop ?? -1)`);
  if (sd3) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sd3.x, y: sd3.y, deltaX: 0, deltaY: 300 });
  await sleep(400);
  const innerWheel = await evaluate(`(() => {
    const m = document.querySelector('.usage-main');
    const ft = document.querySelector('.usage-view .fixed-table');
    if (!m || !ft) return null;
    return { ft: Math.round(ft.scrollTop), main: Math.round(m.scrollTop) };
  })()`);
  report('滚轮接管：表有余量时表内滚轮不带动外层',
    !!innerWheel && innerWheel.ft > 0 && Math.abs(innerWheel.main - outerBefore) <= 2,
    `表 ${innerWheel?.ft ?? '?'}px，外层 ${outerBefore}→${innerWheel?.main ?? '?'}px`);
  await evaluate(`(() => { const ft = document.querySelector('.usage-view .fixed-table'); if (ft) ft.scrollTop = ft.scrollHeight; })()`);
  await sleep(200);
  const outerBefore2 = await evaluate(`Math.round(document.querySelector('.usage-main')?.scrollTop ?? -1)`);
  if (sd3) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sd3.x, y: sd3.y, deltaX: 0, deltaY: 300 });
  await sleep(400);
  const outerAfter2 = await evaluate(`Math.round(document.querySelector('.usage-main')?.scrollTop ?? -1)`);
  report('滚轮接管：表滚到底后滚轮继续滚外层', outerAfter2 > outerBefore2, `外层 ${outerBefore2}→${outerAfter2}px`);

  // ── 通知中心（U-13）：采集完成要告知使用者，且留历史可回看 ──
  report('通知中心：顶栏铃铛在位', await evaluate(`Boolean(document.querySelector('.notif-bell'))`));
  const notifFile = path.join(dataDir, 'notifications.json');
  const notifOnDisk = await fs.readFile(notifFile, 'utf8').then(t => JSON.parse(t)).catch(() => null);
  report('通知中心：采集完成已落盘并留历史', Array.isArray(notifOnDisk) && notifOnDisk.some(n => n.title === '采集完成'),
    Array.isArray(notifOnDisk) ? `${notifOnDisk.length} 条历史：${notifOnDisk.map(n => n.title).join('/')}` : '无 notifications.json');
  await evaluate(`document.querySelector('.notif-bell')?.click()`);
  await sleep(600);
  const notifItems = Number(await evaluate(`document.querySelectorAll('.notif-item').length`) ?? 0);
  report('通知中心：抽屉打开并列出历史条目', notifItems >= 1, `${notifItems} 条`);
  const notifText = String(await evaluate(`document.querySelector('.notif-item')?.textContent ?? ''`) ?? '');
  report('通知中心：条目含标题与详情', /采集完成/.test(notifText) && /新增/.test(notifText), notifText.replace(/\s+/g, ' ').slice(0, 80));
  const badgeBefore = Number(await evaluate(`document.querySelector('.notif-bell .notif-unread')?.textContent ?? '0'`) ?? 0);
  await evaluate(`(() => { const b = Array.from(document.querySelectorAll('.notif-toolbar .n-button')).find(x => x.textContent.includes('全部已读')); b?.click(); })()`);
  await sleep(500);
  const badgeAfter = Number(await evaluate(`document.querySelector('.notif-bell .notif-unread')?.textContent ?? '0'`) ?? 0);
  report('通知中心：全部已读后未读角标归零', badgeBefore >= 1 && badgeAfter === 0, `${badgeBefore}→${badgeAfter}`);
  await evaluate(`(() => { const b = Array.from(document.querySelectorAll('.notif-toolbar .n-button')).find(x => x.textContent.includes('清空历史')); b?.click(); })()`);
  await sleep(500);
  const cleared = Number(await evaluate(`document.querySelectorAll('.notif-item').length`) ?? -1);
  report('通知中心：清空历史后列表为空', cleared === 0, `剩 ${cleared} 条`);
  await evaluate(`document.querySelector('.n-drawer__close')?.click()`);
  await sleep(300);
  const realErrors = consoleErrors.filter(e => !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(e));
  report('全程无 renderer 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
} catch (e) {
  report('验证流程中断', false, e.message);
  if (consoleErrors.length) console.log('  [renderer-errors]', consoleErrors.slice(0, 5).join(' | '));
} finally {
  try { send('Browser.close').catch(() => {}); } catch { /* 已退出 */ }
  await sleep(1200);
  try { proc.kill(); } catch { /* 已退出 */ }
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 结果：${passed} PASS / ${failed} FAIL ===`);
process.exit(failed > 0 ? 1 : 0);