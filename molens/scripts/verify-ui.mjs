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
  APPDATA: path.join(dataDir, 'appdata'), USERPROFILE: dataDir, HOME: dataDir,
  DSH_DATA_DIR: path.join(dataDir, 'no-dsh'),
};
// 沙箱宿主会注入 ELECTRON_RUN_AS_NODE / NODE_OPTIONS，导致 Electron 以纯 Node 模式启动、
// 内置 electron 模块不可用（cjsPreparseModuleExports 崩溃）——自检子进程必须清除。
delete childEnv.ELECTRON_RUN_AS_NODE;
delete childEnv.NODE_OPTIONS;

const proc = spawn(
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['out/main/index.js', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`],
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

  console.log('=== 墨镜 v1.1 UI 验证（CDP 真实渲染层） ===');

  report('preload 桥（window.molens）', await waitFor('Boolean(window.molens)', 'preload 桥') === true);
  await waitFor(`document.querySelector('.usage-view') ? true : false`, '用量页出现');
  const statsLine = await waitFor(`document.querySelector('.usage-view .stats-line')?.textContent ?? ''`, '统计行', 20000);
  report('ledger.db 统计渲染', /ledger\.db/.test(String(statsLine)), String(statsLine).trim().slice(0, 80));
  const total = Number(await evaluate(`document.querySelectorAll('.usage-view .metric-card')[0]?.querySelector('.metric-value')?.textContent ?? '0'`) ?? 0);
  report('自动采集入账', total === 3, `调用量 ${total}`);
  report('品牌图标与中英文上下排版', await evaluate(`getComputedStyle(document.querySelector('.brand-copy')).flexDirection === 'column' && document.querySelector('.brand-mark')?.getAttribute('viewBox') === '0 0 32 32'`));
  report('KPI 四卡 + 12 月块固定日历', await evaluate(`document.querySelectorAll('.usage-view .metric-card').length === 4 && document.querySelectorAll('.heatmap-view .month-block').length === 12`),
    await evaluate(`document.querySelectorAll('.usage-view .metric-card').length + ' KPI / ' + document.querySelectorAll('.heatmap-view .month-block').length + ' 月块'`));
  report('日期控件 + 全部选项 + 来源导航', await evaluate(`Boolean(document.querySelector('.usage-view .n-date-picker')) && [...document.querySelectorAll('.usage-view .filter-row .n-button')].some(b => b.textContent.trim() === '全部') && document.querySelectorAll('.usage-view .source-item').length >= 2`));
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '全部')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('账本全部')`, '全部范围');
  const allTotal = Number(await evaluate(`document.querySelectorAll('.usage-view .metric-card')[0]?.querySelector('.metric-value')?.textContent ?? '0'`) ?? 0);
  report('20.6 全部范围不被钳成 1 天', allTotal === 3, `调用量 ${allTotal}`);
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '近 7 天')?.click()`);
  report('software 归一化（无 undici/node 裸值）', await evaluate(`(() => { const el = document.querySelector('.usage-view .event-table'); return el ? !/undici|curl\\/8/.test(el.textContent) : true; })()`));
  report('KPI 缓存命中率与延迟次级口径', /缓存命中|未上报 Token/.test(String(await evaluate(`document.querySelector('.usage-view .metrics')?.textContent ?? ''`))));
  report('22:21 Tokens 悬浮用 NTooltip 主题化（非原生白底 title）', await evaluate(`(() => {
    const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? ''));
    return Boolean(c) && !c.hasAttribute('title');
  })()`));

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('来源：'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .source-pills'))`, '顶部来源胶囊');
  report('来源导航切换（左侧 ⇄ 顶部）', await evaluate(`Boolean(document.querySelector('.usage-view .source-pills')) && !document.querySelector('.usage-view .source-rail')`));
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('来源：'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .source-rail'))`, '切回左侧来源导航');
  const railLayout = await evaluate(`(() => { const r = document.querySelector('.usage-view .source-rail'); const m = document.querySelector('.usage-main'); const v = document.querySelector('.usage-view'); return r && m ? { rw: Math.round(r.getBoundingClientRect().width), rh: Math.round(r.getBoundingClientRect().height), mh: Math.round(m.getBoundingClientRect().height), top: Math.round(r.getBoundingClientRect().top - m.getBoundingClientRect().top), cls: document.querySelector('.layout')?.className, cols: getComputedStyle(v).gridTemplateColumns } : null; })()`);
  report('来源栏窄且撑满整列高度', railLayout && railLayout.rw <= 130 && Math.abs(railLayout.rh - railLayout.mh) <= 2 && Math.abs(railLayout.top) <= 2,
    JSON.stringify(railLayout));
  const allBefore = await evaluate(`document.querySelector('.usage-view .source-item')?.textContent`);
  await evaluate(`document.querySelectorAll('.usage-view .source-item')[1]?.click()`);
  await waitFor(`document.querySelector('.usage-view .source-item.active')?.textContent.includes('墨桥')`, '来源切换');
  const allAfter = await evaluate(`document.querySelector('.usage-view .source-item')?.textContent`);
  report('切来源后「全部」角标不变', allBefore === allAfter, `${String(allBefore).trim()} → ${String(allAfter).trim()}`);
  report('21.12 筛选条时间精度切换按钮', await evaluate(`[...document.querySelectorAll('.usage-view .filter-row .n-button')].some(b => b.textContent.includes('到日'))`));
  report('22:30 采集来源与模型渠道区分', await evaluate(`(() => {
    const rail = document.querySelector('.source-rail-title')?.textContent ?? '';
    const ph = [...document.querySelectorAll('.usage-view [class*=placeholder]')].map(e => e.textContent ?? '');
    return rail.includes('采集来源') && ph.some(x => x.includes('全部模型渠道'));
  })()`));
  await evaluate(`(() => { const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? '')); c?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); })()`);
  await sleep(600);
  const tipInfo = await evaluate(`(() => { const t = document.querySelector('.n-tooltip'); const g = t?.querySelector('.tip-grid'); return { show: Boolean(t), grid: g ? getComputedStyle(g).display : '', bg: t ? getComputedStyle(t).backgroundColor : '', text: t?.textContent ?? '' }; })()`);
  report('12-25 Tooltip 家族主题 + 多行网格', tipInfo.show && tipInfo.grid === 'grid' && /输入：/.test(tipInfo.text), JSON.stringify(tipInfo));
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

  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .head-actions .n-button')).find(b => b.textContent.includes('按月放大'))?.click()`);
  const zoomLayout = await evaluate(`(() => { const g = document.querySelector('.heatmap-view .zoom-grid'); const c = document.querySelector('.heatmap-view'); return g && c ? { gw: Math.round(g.getBoundingClientRect().width), cw: Math.round(c.getBoundingClientRect().width - 36) } : null; })()`);
  const hasMonthSelect = await evaluate(`Boolean(document.querySelector('.heatmap-view .zoom-head .n-select'))`);
  report('按月放大 7 列横向铺满 + 月份下拉', zoomLayout && zoomLayout.gw >= zoomLayout.cw - 10 && hasMonthSelect,
    JSON.stringify(zoomLayout));
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .head-actions .n-button')).find(b => b.textContent.includes('年总览'))?.click()`);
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
    report(`${label} 无页面级溢出`, layout.viewport[0] === width && layout.viewport[1] === height
      && layout.pageOverflow <= 0 && layout.bodyOverflow <= 0 && layout.viewRight <= layout.bodyRight + 1,
    `视口 ${layout.viewport.join('×')}，溢出 ${layout.pageOverflow}px`);
  }
  await verifyViewport(1160, 720, '用量 1160×720');
  await verifyViewport(900, 640, '用量 900×640');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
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

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('立即采集'))?.click()`);
  const note = await waitFor(`document.querySelector('.usage-view .notice-line')?.textContent ?? ''`, '采集完成提示', 20000);
  report('立即采集流程', /采集完成/.test(String(note)), String(note).trim().slice(0, 80));

  await evaluate(`document.querySelector('.heatmap-view .month-head .n-button')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('自然范围')`, '月份下钻生效');
  report('年度日历导航 + J 日期控件双向同步', await evaluate(`(() => { const inp = document.querySelector('.usage-view .n-date-picker input'); return Boolean(inp?.value); })()`));
  await evaluate(`document.querySelector('.heatmap-view .day-cell.has-data')?.click()`);
  await waitFor(`document.querySelector('.heatmap-view .range-summary')`, '日历当日汇总');
  report('21.10 日历单击当日汇总 + Shift 区间', await evaluate(`/应用到主筛选/.test(document.querySelector('.heatmap-view .range-summary')?.textContent ?? '')`));
  report('22:21 区间每日柱状图', await evaluate(`document.querySelectorAll('.heatmap-view .range-bar-item').length > 0`));
  const barWidth = await evaluate(`(() => { const b = document.querySelector('.range-bars'); const s = document.querySelector('.range-summary'); return b && s ? { bw: Math.round(b.getBoundingClientRect().width), sw: Math.round(s.getBoundingClientRect().width) } : null; })()`);
  report('12-25 短区间柱状图铺满宽度', barWidth && barWidth.sw - barWidth.bw <= 30, JSON.stringify(barWidth));
  await evaluate(`(() => {
    const cells = [...document.querySelectorAll('.heatmap-view .day-cell')];
    if (cells.length < 46) return;
    cells[5].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    cells[45].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  })()`);
  await waitFor(`Boolean(document.querySelector('.heatmap-view .range-line'))`, '长区间折线图');
  report('12-25 超过 16 天自动折线展示', await evaluate(`Boolean(document.querySelector('.heatmap-view .line-path')) && !document.querySelector('.heatmap-view .range-bars')`));
  await evaluate(`Array.from(document.querySelectorAll('.heatmap-view .range-summary .n-button')).find(b => b.textContent.includes('清除'))?.click()`);
  await evaluate(`Array.from(document.querySelectorAll('.usage-view .filter-row .n-button')).find(b => b.textContent.trim() === '近 7 天')?.click()`);
  await waitFor(`document.querySelector('.usage-view .win-label')?.textContent.includes('滚动窗口')`, '回到滚动窗口');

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
  report('C+D 一键生成自动开向导且含余额登记', true);
  await evaluate(`Array.from(document.querySelectorAll('.wizard-card .n-button')).find(b => b.textContent.includes('取消'))?.click()`);
  report('21.9 初始化向导独立 tab + 导出默认模板', await evaluate(`[...document.querySelectorAll('.settings-nav-item')].some(b => b.textContent.includes('初始化向导'))
    && /导出默认模板/.test(document.querySelector('.settings-content')?.textContent ?? '')`));
  await evaluate(`[...document.querySelectorAll('.settings-nav-item')].find(b => b.textContent.includes('来源与费率'))?.click()`);
  await waitFor(`document.querySelectorAll('.settings-extras tbody tr').length >= 3`, '预置 agent 清单加载');

  report('设置页内联两列分栏（非抽屉/弹窗）',
    await evaluate(`Boolean(document.querySelector('.settings-nav')) && !document.querySelector('.n-drawer') && document.querySelectorAll('.settings-nav-item').length === 4`));
  report('22:30 适配状态/采集状态双列与单采按钮', await evaluate(`(() => {
    const t = document.querySelector('.source-table');
    const head = t?.querySelector('thead')?.textContent ?? '';
    const txt = t?.textContent ?? '';
    return Boolean(t) && head.includes('适配状态') && head.includes('采集状态') && /单采/.test(txt)
      && !/已实现适配器 · 待数据/.test(txt) && !/已发现 · 待适配/.test(txt);
  })()`));
  const settingRows = Number(await evaluate(`document.querySelectorAll('.settings-extras tbody tr').length`) ?? 0);
  const settingsText = String(await evaluate(`document.querySelector('.settings-content')?.textContent ?? ''`) ?? '');
  report('预置 agent 清单 + 一键初始化 + 默认价目模式',
    settingRows >= 3 && /初始化向导/.test(settingsText) && /默认价目模式/.test(settingsText),
    `${settingRows} 行（隔离 HOME 仅内置来源，本机真实扫描另见设计文档 6.5 节）`);
  report('v1.2 偏好与模板导入导出',
    /自动采集周期/.test(settingsText) && /单价显示单位/.test(settingsText) && /显示延迟指标/.test(settingsText)
    && /导出用户费率/.test(settingsText) && /导出合并视图/.test(settingsText)
    && /导入本地模板/.test(settingsText) && /搜索模型 ID/.test(settingsText) && /全部口径/.test(settingsText)
    && /口径说明/.test(settingsText) && !/导出默认模板/.test(settingsText));
  report('22:30 费率序号非 NaN + 自定义来源可选适配器模板', await evaluate(`(() => {
    const idx = [...document.querySelectorAll('.settings-extras tbody .col-idx')].map(c => c.textContent.trim());
    const custom = document.querySelector('#sec-custom')?.textContent ?? '';
    return idx.length > 0 && !idx.some(v => /NaN/.test(v)) && /适配器模板|通用字段映射/.test(custom + document.querySelector('#sec-custom')?.parentElement?.textContent);
  })()`));
  await evaluate(`Array.from(document.querySelectorAll('.settings-extras .n-button')).find(b => b.textContent.includes('适配器探针'))?.click()`);
  await waitFor(`/只读适配器探针/.test(document.querySelector('.settings-extras')?.textContent ?? '')`, '适配器探针结果');
  report('P2 只读适配器探针', /Codex/.test(String(await evaluate(`document.querySelector('.settings-extras')?.textContent ?? ''`))));
  try {
    const srcShot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(path.join(os.tmpdir(), 'molens-v11-sources.png'), Buffer.from(srcShot.data, 'base64'));
  } catch { console.log('  [shot] 来源表截图跳过'); }
  report('13 款适配器状态展示', /13 款专用适配器已实现并注册/.test(String(await evaluate(`document.querySelector('.settings-extras')?.textContent ?? ''`))));
  report('20.1~20.5 序号/固定列/口径截断/查询/二级tab/适配器状态', await evaluate(`(() => {
    const t = document.querySelector('.source-table');
    const head = t?.querySelector('thead')?.textContent ?? '';
    const cell = t?.querySelector('tbody .col-note');
    return Boolean(t) && head.includes('#') && Boolean(cell) && cell.getAttribute('title')
      && Boolean(document.querySelector('.settings-extras .sub-tabs .sub-tab'))
      && /查询软件/.test(document.querySelector('.settings-extras')?.textContent ?? '')
      && /已实现适配器/.test(document.querySelector('.settings-extras')?.textContent ?? '');
  })()`));

  await evaluate(`Array.from(document.querySelectorAll('.settings-nav-item')).find(b => b.textContent.includes('清理策略'))?.click()`);
  await waitFor(`document.querySelector('.danger-zone') ? true : false`, '危险区');
  report('清理策略红色危险区 + 二次确认', await evaluate(`Boolean(document.querySelector('.danger-zone .danger-icon'))`));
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
  report('关于页（红线 / 数据根 / 声明）', /永不上云/.test(String(await evaluate(`document.querySelector('.settings-content')?.textContent ?? ''`))));

  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('跟随系统'))?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '深色')`, '主题菜单');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '深色')?.click()`);
  await waitFor(`document.documentElement.classList.contains('dark')`, '深色主题生效');
  report('三态主题（深色 + 本地持久化）', await evaluate(`localStorage.getItem('molens-theme')`) === 'dark');
  await evaluate(`Array.from(document.querySelectorAll('.app-header .n-button')).find(b => b.textContent.includes('设置'))?.click()`);
  await waitFor(`Boolean(document.querySelector('.usage-view .metric-card'))`, '深色返回用量页');
  await evaluate(`(() => { const c = [...document.querySelectorAll('.usage-view .metric-card')].find(x => /悬浮看精确总量/.test(x.textContent ?? '')); c?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })); })()`);
  await sleep(600);
  const darkTipBg = await evaluate(`(() => { const t = document.querySelector('.n-tooltip'); return t ? getComputedStyle(t).backgroundColor : ''; })()`);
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
  const minuteRes = await fetch(`${ledgerBase}/ledger/summary?from=${todayStr}T00:00&to=${todayStr}T23:59`, { headers: { Authorization: `Bearer ${token}` } });
  const minuteJson = await minuteRes.json();
  report('账本端点 /ledger/summary（到时分 ISO 范围）', minuteRes.status === 200 && minuteJson.payload?.calls === 3 && minuteJson.payload?.byDay?.length === 1);
  const creditsRes = await fetch(`${ledgerBase}/ledger/credits`, { headers: { Authorization: `Bearer ${token}` } });
  const creditsJson = await creditsRes.json();
  report('账本端点 /ledger/credits', creditsRes.status === 200 && Array.isArray(creditsJson.payload?.snapshots));
  const noAuthRes = await fetch(`${ledgerBase}/ledger/health`);
  report('端点鉴权（无令牌 401）', noAuthRes.status === 401);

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
