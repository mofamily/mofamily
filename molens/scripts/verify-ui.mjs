// 墨镜 UI 级验证（CDP 驱动真实 Electron 渲染层）：桥 / 采集 / 四页签渲染。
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

// ── fixture：inbound/bridge/<今日>.jsonl（完整行×3 + 重复行 + 坏行 + 半行）──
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
    + eventLine(events[0], '\n') // 重放：幂等键拦截
    + 'not-json\n'                 // 坏行：跳过并推进
    + '{"software":"workbuddy","model":"half', // 半行：本轮不消费
);

const proc = spawn(
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['out/main/index.js', `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`],
  {
    cwd: APP_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MOLENS_DATA_DIR: dataDir, MOLENS_BRIDGE_ASSERT: '1', MOFANG_DATA_DIR: path.join(dataDir, 'no-mofang'),
      APPDATA: path.join(dataDir, 'appdata'), USERPROFILE: dataDir, HOME: dataDir,
      // T4.4 漏设 DSH 隔离——缺了它 verify-ui 会读真实 ~/.dsh 历史，数据一旦进断言窗口必红（2026-11-28 审查实锤）
      DSH_DATA_DIR: path.join(dataDir, 'no-dsh') },
  },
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
    pending.set(id, { resolve, reject });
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

  console.log('=== 墨镜 UI 验证（CDP 真实渲染层） ===');

  // 1. preload 桥
  const bridgeOk = await waitFor('Boolean(window.molens)', 'preload 桥', 15000);
  report('preload 桥（window.molens）', bridgeOk === true);

  // 2. 总账页渲染 + 账本统计行（启动即自动采集 → 应有 3 条事件）
  await waitFor(`document.querySelector('.overview-view') ? true : false`, '总账页出现');
  const statsLine = await waitFor(`document.querySelector('.overview-view .stats-line')?.textContent ?? ''`, 'ledger.db 统计行', 20000);
  report('ledger.db 统计渲染', /ledger\.db/.test(String(statsLine)), String(statsLine).trim().slice(0, 80));
  const total = Number(await evaluate(`document.querySelectorAll('.overview-view .metric-card')[0]?.querySelector('.metric-value')?.textContent ?? '0'`) ?? 0);
  report('自动采集入账（启动即追平）', total === 3, `调用量 ${total}（fixture 3 条唯一事件）`);
  report('品牌图标与中英文上下排版', await evaluate(`getComputedStyle(document.querySelector('.brand-copy')).flexDirection === 'column' && document.querySelector('.brand-mark')?.getAttribute('viewBox') === '0 0 32 32'`));
  await waitFor(`document.querySelectorAll('.overview-view .section-card').length === 3`);
  report('三个统计表格均已卡片化', true);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  const wheelBefore = await evaluate(`(() => { const el = document.querySelector('.pane-scroll'); return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight }; })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 300, deltaX: 0, deltaY: 800 });
  await sleep(250);
  const wheelAfter = await evaluate(`document.querySelector('.pane-scroll').scrollTop`);
  report('大滚轮增量不会一步到底', wheelBefore.max > 100 && wheelAfter > 0 && wheelAfter < wheelBefore.max && wheelAfter <= 100,
    `最大滚动 ${Math.round(wheelBefore.max)}px，单次滚动 ${Math.round(wheelAfter)}px`);
  await evaluate(`document.querySelector('.pane-scroll').scrollTop = 0`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  const overviewShot = await send('Page.captureScreenshot', { format: 'png' });
  const overviewShotPath = path.join(os.tmpdir(), 'molens-overview-verified.png');
  await fs.writeFile(overviewShotPath, Buffer.from(overviewShot.data, 'base64'));
  console.log(`总账截图：${overviewShotPath}`);

  async function verifyViewport(width, height, label, allowHorizontal = 0) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(200);
    const layout = await evaluate(`(() => {
      const body = document.querySelector('.pane-scroll');
      const view = body?.firstElementChild;
      return {
        viewport: [innerWidth, innerHeight],
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth,
        viewRight: view?.getBoundingClientRect().right ?? 0,
        bodyRight: body?.getBoundingClientRect().right ?? 0,
      };
    })()`);
    report(`${label} 无页面级溢出`, layout.viewport[0] === width && layout.viewport[1] === height
      && layout.pageOverflow <= 0 && layout.bodyOverflow <= allowHorizontal && layout.viewRight <= layout.bodyRight + 1,
    `视口 ${layout.viewport.join('×')}，页面横向溢出 ${layout.pageOverflow}px，内容区 ${layout.bodyOverflow}px${allowHorizontal ? `（表格页允许 ≤${allowHorizontal}px 横向滚）` : ''}`);
  }

  await verifyViewport(1160, 720, '总账 1160×720');
  await verifyViewport(900, 640, '总账 900×640');
  await evaluate(`document.querySelector('.pane-scroll').scrollTop = 0`);
  await sleep(200);
  const compactShot = await send('Page.captureScreenshot', { format: 'png' });
  const compactShotPath = path.join(os.tmpdir(), 'molens-overview-compact.png');
  await fs.writeFile(compactShotPath, Buffer.from(compactShot.data, 'base64'));
  console.log(`小窗口总账截图：${compactShotPath}`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);

  // 3. 立即采集按钮 → 完成提示（幂等重放应为 0 新增）
  await evaluate(`document.querySelector('.overview-view .ingest-btn')?.click()`);
  const note = await waitFor(`document.querySelector('.overview-view .overview-note')?.textContent ?? ''`, '采集完成提示', 20000);
  report('立即采集流程', /采集完成/.test(String(note)), String(note).trim().slice(0, 80));

  // 4. 渠道表 / 接出方表
  const upstreamRows = Number(await evaluate(`document.querySelectorAll('.overview-view .upstream-row').length`) ?? 0);
  const softwareRows = Number(await evaluate(`document.querySelectorAll('.overview-view .software-row').length`) ?? 0);
  report('总账渠道/接出方表', upstreamRows >= 2 && softwareRows >= 2, `${upstreamRows} 渠道 / ${softwareRows} 接出方`);

  // 5. 渠道页
  await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[1]?.click()`);
  await waitFor(`document.querySelector('.channels-view') ? true : false`, '渠道页出现');
  const channelRows = await waitFor(`document.querySelectorAll('.channels-view .channel-row').length`, '渠道表行', 15000);
  report('渠道页（四维切片）', channelRows >= 2, `${channelRows} 个渠道`);

  // 6. 明细页
  await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[2]?.click()`);
  await waitFor(`document.querySelector('.events-view') ? true : false`, '明细页出现');
  const eventRows = await waitFor(`document.querySelectorAll('.events-view .event-row').length`, '明细行', 15000);
  report('明细页（原始账本行）', eventRows >= 3, `${eventRows} 条明细`);

  // 7. 失败页
  await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[3]?.click()`);
  await waitFor(`document.querySelector('.failures-view') ? true : false`, '失败页出现');
  const failureRows = await waitFor(`document.querySelectorAll('.failures-view .failure-row').length`, '失败行', 15000);
  const categoryTag = String(await evaluate(`document.querySelector('.failures-view .failure-row .n-tag')?.textContent ?? ''`) ?? '').trim();
  report('失败页（分类明细）', failureRows >= 1 && /超时/.test(categoryTag), `${failureRows} 条失败，首个分类「${categoryTag}」`);

  // 8. 设置页（T2.4）：保留天数输入 + 墨桥开关回显
  await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[4]?.click()`);
  await waitFor(`document.querySelector('.settings-view') ? true : false`, '设置页出现');
  const bridgeTag = await waitFor(`document.querySelector('.settings-view .bridge-tag')?.textContent ?? ''`, '墨桥开关回显', 15000);
  report('设置页（保留天数 + 开关回显）', /墨桥/.test(String(bridgeTag)), `回显：「${String(bridgeTag).trim()}」（fixture 无墨桥安装 → 未检测到属正常）`);

  const viewSelectors = ['overview', 'channels', 'events', 'failures', 'settings'];
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 640, deviceScaleFactor: 1, mobile: false });
  for (let index = 0; index < viewSelectors.length; index++) {
    await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[${index}]?.click()`);
    await waitFor(`document.querySelector('.${viewSelectors[index]}-view') ? true : false`, `${viewSelectors[index]} 小窗口页出现`);
    await sleep(300);
    // 明细页是宽表格：900px 窄窗下表格在卡片内容区横向滚动属合法交互（铁律允许内容区滚动），放宽 40px
    await verifyViewport(900, 640, `${viewSelectors[index]} 页 900×640`, index === 2 ? 40 : 0);
  }
  await evaluate(`document.querySelectorAll('.app-tabs .app-tab')[4]?.click()`);
  await waitFor(`document.querySelector('.settings-view') ? true : false`, '返回设置页');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);

  // 主题切换是 NPopselect：先点开菜单再按文案选「深色」（naive-ui 选项 DOM 挂 .n-popselect-menu 下）
  await evaluate(`document.querySelector('.theme-switch .n-button')?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '深色') ? true : false`, '主题菜单打开');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '深色')?.click()`);
  await waitFor(`document.documentElement.classList.contains('dark')`, '深色主题生效');
  report('三态主题（深色 + 本地持久化）', await evaluate(`localStorage.getItem('molens-theme')`) === 'dark');
  await evaluate(`Array.from(document.querySelectorAll('.settings-view .n-button')).find(b => b.textContent.includes('保存并清理'))?.click()`);
  await waitFor(`document.querySelector('.n-modal') ? true : false`, '清理确认弹窗');
  const cleanupText = String(await evaluate(`document.querySelector('.n-modal')?.textContent ?? ''`) ?? '');
  report('清理前预览与二次确认', /确认清理数据/.test(cleanupText) && /不可撤销/.test(cleanupText));
  await evaluate(`Array.from(document.querySelectorAll('.n-modal .n-button')).find(b => b.textContent.includes('取消'))?.click()`);
  await waitFor(`!document.querySelector('.n-modal') || getComputedStyle(document.querySelector('.n-modal')).display === 'none'`, '清理弹窗关闭');
  const darkShot = await send('Page.captureScreenshot', { format: 'png' });
  const darkShotPath = path.join(os.tmpdir(), 'molens-dark-verified.png');
  await fs.writeFile(darkShotPath, Buffer.from(darkShot.data, 'base64'));
  console.log(`深色主题截图：${darkShotPath}`);

  // 9. 账本端点（T3.2）：真实 HTTP + Bearer（token 在 dataDir\token）
  const token = (await fs.readFile(path.join(dataDir, 'token'), 'utf8')).trim();
  const healthRes = await fetch(`${ledgerBase}/ledger/health?windowHours=24`, { headers: { Authorization: `Bearer ${token}` } });
  const healthJson = await healthRes.json();
  report('账本端点 /ledger/health（Bearer+信封）', healthRes.status === 200 && healthJson.v === 1 && ['healthy', 'degraded', 'no_data'].includes(healthJson.payload?.status) && healthJson.payload?.calls === 3,
    `status=${healthRes.status} payload.status=${healthJson.payload?.status} calls=${healthJson.payload?.calls}`);
  const summaryRes = await fetch(`${ledgerBase}/ledger/summary?days=7`, { headers: { Authorization: `Bearer ${token}` } });
  const summaryJson = await summaryRes.json();
  report('账本端点 /ledger/summary', summaryRes.status === 200 && summaryJson.payload?.calls === 3 && Array.isArray(summaryJson.payload?.byUpstream),
    `calls=${summaryJson.payload?.calls}`);
  const noAuthRes = await fetch(`${ledgerBase}/ledger/health`);
  report('端点鉴权（无令牌 401）', noAuthRes.status === 401, `status=${noAuthRes.status}`);

  // 10. console 错误总检
  const realErrors = consoleErrors.filter(e => !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(e));
  report('全程无 renderer 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
} catch (e) {
  report('验证流程中断', false, e.message);
} finally {
  // 优雅关闭（家族教训：强杀留锁残留）
  try { send('Browser.close').catch(() => {}); } catch { /* 已退出 */ }
  await sleep(1200);
  try { proc.kill(); } catch { /* 已退出 */ }
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 结果：${passed} PASS / ${failed} FAIL ===`);
process.exit(failed > 0 ? 1 : 0);
