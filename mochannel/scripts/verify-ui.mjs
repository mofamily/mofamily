// 墨渠 UI 布局自检（CDP 驱动真实 Electron 渲染层 + 夹具数据）。
// 守的是家族布局铁律 + 2026-12-12 用户定案的版式：两列工作台（左：接入侧；右：一张主卡）；
// 主卡用页签切换「当前任务」（步骤条 + 任务 + 决策门 + 执行日志）/「任务轨迹」（时间线）；
// 执行日志默认收起；决策门有「重新甄别」、可手动补知识点；设置是弹窗 + 左侧分类。
// 页面不滚动、栏不滚动、滚动条只出现在卡片内容区；决策按钮始终可见。
//
// 用法：npm run build 之后执行 node scripts/verify-ui.mjs
//   MOCHANNEL_VERIFY_RENDERER_DIR   指定渲染层产物目录（默认 out/renderer）
//   MOCHANNEL_VERIFY_SHOTS_DIR      截图输出目录（默认 .tmp-verify/ui-shots）
// 不连真实 channel.db、注册表与兄弟产品；临时用户目录用完即删。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9236;
const SHOTS_DIR = process.env.MOCHANNEL_VERIFY_SHOTS_DIR || path.join(APP_DIR, '.tmp-verify/ui-shots');
const RENDERER_DIR = path.resolve(process.env.MOCHANNEL_VERIFY_RENDERER_DIR || path.join(APP_DIR, 'out/renderer'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

await fs.access(path.join(RENDERER_DIR, 'index.html')).catch(() => {
  console.error(`找不到渲染层产物：${RENDERER_DIR}\n先执行 npm run build，或用 MOCHANNEL_VERIFY_RENDERER_DIR 指定目录。`);
  process.exit(2);
});
await fs.mkdir(SHOTS_DIR, { recursive: true });
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-ui-verify-'));
if (!tempDir.startsWith(os.tmpdir())) throw new Error(`临时目录不在系统临时目录内：${tempDir}`);

// 子进程必须是完整的 Electron（不能继承外部可能设置的 ELECTRON_RUN_AS_NODE，否则只会当普通 Node 跑、不开窗口）
const { ELECTRON_RUN_AS_NODE: _dropped, ...childEnv } = process.env;
const proc = spawn(
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  [path.join(APP_DIR, 'scripts', 'ui-harness', 'main.cjs'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(tempDir, 'profile')}`],
  {
    cwd: APP_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...childEnv, MOCHANNEL_VERIFY_USER_DATA: path.join(tempDir, 'profile'), MOCHANNEL_VERIFY_RENDERER_DIR: RENDERER_DIR },
  },
);
proc.stderr.on('data', data => {
  const text = String(data).trim();
  if (text && !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools|dxdiag|d3d|fontconfig/i.test(text)) console.log(`  [electron-stderr] ${text}`);
});
proc.stdout.on('data', data => {
  const text = String(data).trim();
  if (text) console.log(`  [electron] ${text}`);
});

const consoleErrors = [];
let ws = null;
let msgId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP 调用超时：${method}`)); }, 20_000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(fn, ...args) {
  const res = await send('Runtime.evaluate', { expression: `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(',')})`, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(`页面内执行出错：${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
  return res.result?.value;
}

async function waitFor(fn, label, timeoutMs = 15000, ...args) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await evaluate(fn, ...args); } catch { last = null; }
    if (last) return last;
    await sleep(300);
  }
  throw new Error(`等待超时：${label}（最后值 ${JSON.stringify(last)?.slice(0, 160)}）`);
}

async function waitCdp() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(target => target.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* electron 还没起来 */ }
    await sleep(500);
  }
  throw new Error('CDP 端口未就绪');
}

// ── 页面内探测：布局度量（在渲染进程里执行）──
function probe() {
  // 布局一律按「无悬停的静止状态」量：家族主题的 .fx-card:hover 会让工作台卡片上移 1px，
  // 自检窗口弹出来时鼠标若正好停在卡片上，就会量成「卡片顶边超出所在栏 1px」——这是鼠标位置造成的，不是排版问题。
  if (!document.getElementById('verify-rest-state')) {
    const style = document.createElement('style');
    style.id = 'verify-rest-state';
    style.textContent = '.workbench .fx-card:hover{transform:none!important;transition:none!important}';
    document.head.appendChild(style);
  }
  const rect = el => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height }; };
  const round = r => Object.fromEntries(Object.entries(r).map(([key, value]) => [key, Math.round(value * 10) / 10]));
  const isScrolling = el => {
    const style = getComputedStyle(el);
    return /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1;
  };
  const page = document.scrollingElement;
  const workbench = document.querySelector('.workbench');
  const main = document.querySelector('.main-pane');
  const bodies = pane => [...pane.querySelectorAll(':scope > .pane-body')].map(body => ({
    rect: round(rect(body)), overflow: body.scrollHeight - body.clientHeight, overflowX: body.scrollWidth - body.clientWidth, scrollTop: body.scrollTop,
  }));
  const text = selector => document.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim() ?? '';
  return {
    viewport: [innerWidth, innerHeight],
    page: [page.scrollHeight - page.clientHeight, page.scrollWidth - page.clientWidth],
    workbench: { rect: round(rect(workbench)), overflow: workbench.scrollHeight - workbench.clientHeight, children: [...workbench.children].map(child => child.className), resizers: workbench.querySelectorAll(':scope > .col-resizer').length },
    // 整个页面上「自己能滚动」的元素——应当只有各卡片的内容区
    scrollers: [...document.querySelectorAll('*')].filter(isScrolling).map(el => ({ tag: el.tagName, cls: typeof el.className === 'string' ? el.className : '', px: el.scrollHeight - el.clientHeight })),
    cols: [...workbench.children].filter(el => !el.classList.contains('col-resizer')).map(col => ({
      cls: col.className,
      rect: round(rect(col)),
      overflow: col.scrollHeight - col.clientHeight,
      scrollTop: col.scrollTop,
      panes: [...col.children].map(pane => {
        // 左栏卡片的标题是直接 .pane-title；主卡的标题行是 .main-head（页签 + 状态）
        const title = pane.querySelector(':scope > .pane-title') ?? pane.querySelector(':scope > .main-head');
        return { cls: pane.className, rect: round(rect(pane)), title: title ? round(rect(title)) : null, scrollTop: pane.scrollTop, bodies: bodies(pane) };
      }),
    })),
    main: main ? {
      rect: round(rect(main)),
      head: main.querySelector('.main-head') ? round(rect(main.querySelector('.main-head'))) : null,
      tab: text('.main-tabs .n-tabs-tab--active'),
      body: bodies(main)[0] ?? null,
      acts: main.querySelector('.gate-acts') ? round(rect(main.querySelector('.gate-acts'))) : null,
      buttons: [...main.querySelectorAll('.gate-acts-row .n-button')].map(button => ({ text: button.textContent.trim(), disabled: button.disabled })),
      log: main.querySelector('.log-pane') ? {
        collapsed: main.querySelector('.log-pane').classList.contains('collapsed'),
        hasBody: Boolean(main.querySelector('.log-body')),
        rect: round(rect(main.querySelector('.log-pane'))),
      } : null,
      logHead: text('.log-head'),
      gateError: text('.gate-error'),
      taskError: text('.task-end .error'),
      empty: text('.main-pane .n-empty'),
    } : null,
    counts: {
      calls: document.querySelectorAll('.main-pane .n-collapse-item').length,
      ops: document.querySelectorAll('.main-pane .op-row').length,
      traceGroups: document.querySelectorAll('.main-pane .trace-group').length,
      traceFirstIsCurrent: (document.querySelector('.main-pane .trace-group')?.textContent ?? '').includes('当前'),
      traceHint: text('.trace-body > .hint'),
      points: document.querySelectorAll('.point-row').length,
      // 接入方清单已并入来源卡（2026-12-06）：3 个基础适配器 + 视频/音频 + 图片文字 + 视频号 = 6 个 chip
      adapters: document.querySelectorAll('.adapter-chips .n-tag').length,
      familyChip: Boolean(document.querySelector('.family-chip')),
      deliverables: document.querySelectorAll('.delivery-result .out-row').length,
      references: document.querySelectorAll('.reference-row').length,
      reanalyze: [...document.querySelectorAll('.main-pane .n-button')].filter(button => button.textContent.trim() === '重新甄别').length,
      gateTip: text('.gate-tip'),
    },
  };
}

const within = (inner, outer, slack = 0.6) => inner.top >= outer.top - slack && inner.bottom <= outer.bottom + slack;

/** 布局铁律断言：对任意场景、任意窗口尺寸都成立。返回 [名称, 是否通过, 说明] 列表。 */
function layoutChecks(m) {
  const out = [];
  const [left, mainCol] = m.cols;
  out.push(['页面不滚动', m.page[0] <= 0 && m.page[1] <= 0, `纵向溢出 ${m.page[0]}px，横向溢出 ${m.page[1]}px`]);
  const colNames = m.workbench.children.filter(name => !name.includes('col-resizer'));
  out.push(['工作台网格下只有两栏：左（接入侧）、右（主卡）', colNames.length === 2 && /^col col-left$/.test(colNames[0]) && /^col col-main$/.test(colNames[1]) && m.workbench.overflow <= 1,
    `直接子元素：${m.workbench.children.join(' | ')}`]);
  out.push(['列宽拖拽把手就位（左栏一个）', m.workbench.resizers === 1, `${m.workbench.resizers} 个把手（应为左栏一个）`]);
  out.push(['两栏并排、上下对齐', left.rect.right <= mainCol.rect.left && Math.abs(left.rect.top - mainCol.rect.top) <= 1 && Math.abs(left.rect.bottom - mainCol.rect.bottom) <= 1,
    `左 ${Math.round(left.rect.left)}–${Math.round(left.rect.right)}｜右 ${Math.round(mainCol.rect.left)}–${Math.round(mainCol.rect.right)}｜高 ${Math.round(left.rect.height)}`]);
  out.push(['栏自身不滚动', m.cols.every(col => col.overflow <= 1), m.cols.map(col => `${col.cls.split(' ')[1]} ${Math.max(0, col.overflow)}px`).join('，')]);

  const paneIssues = [];
  const titleIssues = [];
  for (const col of m.cols) {
    col.panes.forEach((pane, index) => {
      if (!within(pane.rect, col.rect)) {
        // 带上像素差：小于 1px 的越界肉眼看不见，没有数字就没法判断是排版问题还是亚像素误差
        paneIssues.push(`${pane.cls.replace('pane ', '')} 超出 ${col.cls.split(' ')[1]}（卡片 ${pane.rect.top.toFixed(1)}–${pane.rect.bottom.toFixed(1)}，栏 ${col.rect.top.toFixed(1)}–${col.rect.bottom.toFixed(1)}）`);
      }
      const next = col.panes[index + 1];
      if (next && pane.rect.bottom > next.rect.top + 0.6) paneIssues.push(`${pane.cls.replace('pane ', '')} 与下一张重叠`);
      if (pane.title && !within(pane.title, pane.rect)) titleIssues.push(pane.cls.replace('pane ', ''));
    });
  }
  out.push(['每张卡片都在自己的栏内、互不重叠', paneIssues.length === 0, paneIssues.join('；') || `共 ${m.cols.reduce((sum, col) => sum + col.panes.length, 0)} 张卡片`]);
  out.push(['卡片标题始终可见', titleIssues.length === 0, titleIssues.join('；') || '标题都在卡片可见范围内']);

  // 主卡里的执行日志展开后自带滚动（它是卡片内的内容区）；设置弹窗打开时，弹窗里的导航与内容区各自滚动。
  // （n-scrollbar-container 是 naive 弹窗自带的外层滚动容器，弹窗内容不超窗口时不会滚动，这里不把它算作「多出来的」）
  const stray = m.scrollers.filter(item => !/\bpane-body\b|\blog-body\b|settings-nav/.test(item.cls) && item.tag !== 'TEXTAREA' && !/n-scrollbar-container/.test(item.cls));
  const bodies = m.scrollers.filter(item => /\bpane-body\b/.test(item.cls));
  out.push(['滚动条只出现在卡片内容区', stray.length === 0, stray.length ? `多出的滚动容器：${stray.map(item => `${item.tag}.${item.cls.slice(0, 60)}`).join('，')}` : `${bodies.length} 个内容区在滚动`]);

  // 长链接、长路径只允许在卡片内换行，不能把内容区撑出横向滚动条
  const sideways = m.cols.flatMap(col => col.panes.filter(pane => pane.bodies.some(body => body.overflowX > 1)).map(pane => pane.cls.replace('pane ', '')));
  out.push(['卡片内容区没有横向滚动条', sideways.length === 0, sideways.length ? `出现横向溢出：${sideways.join('，')}` : '']);

  out.push(['两栏都有卡片占位（不留空栏）', m.cols.every(col => col.panes.length >= 1), m.cols.map(col => `${col.panes.length} 张`).join(' / ')]);
  // 右栏（主卡）铺满整栏、上下不留空白；左栏两张卡按内容定高、顶部对齐（2026-12-06 定案，列尾留白是诚实布局）
  const mainPane = mainCol.panes[mainCol.panes.length - 1];
  const first = mainCol.panes[0];
  const gaps = [
    ...(first && first.rect.top - mainCol.rect.top > 12 ? ['主卡顶部留空'] : []),
    ...(mainPane && mainCol.rect.bottom - mainPane.rect.bottom > 12 ? ['主卡底部留空'] : []),
    ...(left.panes[0] && left.panes[0].rect.top - left.rect.top > 12 ? ['左栏顶部留空'] : []),
  ];
  out.push(['主卡铺满整栏、栏底不留空白；左栏卡片顶部对齐', gaps.length === 0, gaps.join('，') || '主卡上下都顶到边']);

  if (m.main) {
    out.push(['主卡页签行（当前任务 / 任务轨迹）始终可见', Boolean(m.main.head) && within(m.main.head, m.main.rect), m.main.tab ? `当前页签「${m.main.tab}」` : '没有页签行']);
    // 页签行下面才是内容区，内容区不能压到页签行上
    out.push(['内容区在页签行下方、不压住它', !m.main.body || m.main.body.rect.top >= m.main.head.bottom - 1, m.main.body ? `内容区顶边 ${Math.round(m.main.body.rect.top)}，页签行底边 ${Math.round(m.main.head.bottom)}` : '没有内容区']);
    if (m.main.acts) {
      out.push(['决策按钮完整可见、贴在卡片底部（不用滚动去找）', within(m.main.acts, m.main.rect) && Math.abs(m.main.acts.bottom - m.main.rect.bottom) < 2,
        `按钮区 ${Math.round(m.main.acts.top)}–${Math.round(m.main.acts.bottom)}，卡片底边 ${Math.round(m.main.rect.bottom)}`]);
    }
  }
  return out;
}

let passed = 0;
let failed = 0;
function report(name, ok, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}

async function setViewport(width, height) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
}

async function shot(name) {
  // 截图前先让页面重绘一帧，并允许重试一次：窗口刚显示或刚改过尺寸时，系统可能还没来得及出新画面。
  const capture = async () => {
    await evaluate(() => { document.documentElement.style.setProperty('--verify-frame', String(Math.random())); });
    return send('Page.captureScreenshot', { format: 'png' });
  };
  let result;
  try {
    result = await capture();
  } catch {
    await sleep(600);
    result = await capture();
  }
  const file = path.join(SHOTS_DIR, `${name}.png`);
  await fs.writeFile(file, Buffer.from(result.data, 'base64'));
  console.log(`  截图：${file}`);
}

async function useScenario(name) {
  await evaluate(script => { window.__mochannelHarness.useScenario(script); }, name);
  await sleep(500);
}

/** 切主卡页签：「当前任务」/「任务轨迹」。 */
async function selectTab(label) {
  // 点一下就等固定 400ms 的做法在机器忙时（多个 agent 同时在跑）会误判成「切不过去」：
  // 改为等到页签真的切过去为止（最多 5 秒，中途补点一次）；到点仍没切过去才算失败。
  const current = () => evaluate(() => document.querySelector('.main-tabs .n-tabs-tab--active')?.textContent.trim() ?? null);
  await evaluate(text => { [...document.querySelectorAll('.main-tabs .n-tabs-tab')].find(el => el.textContent.trim() === text)?.click(); }, label);
  let now = await current();
  for (let i = 0; i < 10 && now !== label; i++) {
    await sleep(500);
    if (i === 2) await evaluate(text => { [...document.querySelectorAll('.main-tabs .n-tabs-tab')].find(el => el.textContent.trim() === text)?.click(); }, label);
    now = await current();
  }
  if (now !== label) throw new Error(`页签没切到「${label}」，当前是「${now}」`);
}

const currentTab = () => document.querySelector('.main-tabs .n-tabs-tab--active')?.textContent.trim() ?? null;
const ready = () => Boolean(document.querySelector('.main-pane .main-tabs .n-tabs-tab')) && document.querySelectorAll('.point-row').length > 0;

try {
  const url = await waitCdp();
  ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg.result ?? msg);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(`exception: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(`console.error: ${msg.params.args?.map(arg => arg.value ?? arg.description ?? '').join(' ').slice(0, 300)}`);
    }
  };
  await send('Runtime.enable');
  await send('Page.enable');

  console.log('=== 墨渠 UI 布局自检（真实 Electron 渲染层 + 夹具数据） ===');
  await waitFor(() => Boolean(document.querySelector('.workbench')), '工作台出现');
  await sleep(600);
  report('preload 桥（window.mochannel）', await evaluate(() => Boolean(window.mochannel)) === true);
  report('preload 动作集含「重新甄别」与设置弹窗要用的动作', await evaluate(() => ['reanalyze', 'taskDetail', 'appSettingsGet', 'appSettingsSet', 'mofangTest', 'mofangBindings', 'mofangUnbind', 'mofangSessions', 'mofangRebind', 'workspaceStats', 'skillPrompts', 'pickDir'].every(key => typeof window.mochannel[key] === 'function')));

  // 0. 步骤条（2026-12-12）：完成 = 七步全勾；失败 / 被停止 = 标在停下的那一步；不知道停在哪的旧任务只显示序号
  const readStageStrip = () => evaluate(() => [...document.querySelectorAll('.stage-strip .stage')].map(el => ({ state: ['done', 'active', 'pending', 'halt'].find(cls => el.classList.contains(cls)) ?? '', num: el.querySelector('.stage-num')?.textContent.trim() ?? '' })));
  const stageStripText = stages => stages.map(s => `${s.num}:${s.state}`).join(' ');
  await setViewport(1280, 860);
  await useScenario('done');
  await selectTab('当前任务');
  let stripStages = await readStageStrip();
  report('步骤条：任务完成后七步全部打勾', stripStages.length === 7 && stripStages.every(s => s.state === 'done' && s.num === '✓'), stageStripText(stripStages));
  await useScenario('running');
  await selectTab('当前任务');
  stripStages = await readStageStrip();
  report('步骤条：运行中高亮当前步骤，之前的步骤打勾', stripStages.length === 7 && stripStages.slice(0, 2).every(s => s.state === 'done') && stripStages[2]?.state === 'active' && stripStages.slice(3).every(s => s.state === 'pending'), stageStripText(stripStages));
  await evaluate(() => { window.__mochannelHarness.pushPartial('failedafterrun'); });
  await waitFor(() => [...document.querySelectorAll('.stage-strip .stage')].some(el => el.classList.contains('halt')), '失败后步骤条标出停下的那一步');
  stripStages = await readStageStrip();
  report('步骤条：运行中失败，标在停下的那一步（✗），之后的步骤不打勾', stripStages.slice(0, 2).every(s => s.state === 'done') && stripStages[2]?.state === 'halt' && stripStages[2]?.num === '✗' && stripStages.slice(3).every(s => s.state === 'pending'), stageStripText(stripStages));
  await useScenario('running');
  await selectTab('当前任务');
  await evaluate(() => { window.__mochannelHarness.pushPartial('stoppedafterrun'); });
  await waitFor(() => [...document.querySelectorAll('.stage-strip .stage')].some(el => el.classList.contains('halt')), '停止后步骤条标出停下的那一步');
  stripStages = await readStageStrip();
  report('步骤条：运行中被停止，标在停下的那一步（⏸）', stripStages.slice(0, 2).every(s => s.state === 'done') && stripStages[2]?.state === 'halt' && stripStages[2]?.num === '⏸' && stripStages.slice(3).every(s => s.state === 'pending'), stageStripText(stripStages));
  await useScenario('failed');
  await selectTab('当前任务');
  stripStages = await readStageStrip();
  report('步骤条：不知道停在哪的旧任务只显示序号，不假装停在第一步', stripStages.length === 7 && stripStages.every((s, i) => s.state === 'pending' && s.num === String(i + 1)), stageStripText(stripStages));
  // 1. 各场景 × 各窗口尺寸：布局铁律全部成立（两个页签各查一遍）
  const TRACE_EXPECT = {
    gating: m => m.counts.calls >= 5 && m.counts.ops >= 12 && m.counts.traceGroups >= 1 && m.counts.traceFirstIsCurrent,
    zeropoints: m => m.counts.traceGroups === 1 && m.counts.traceFirstIsCurrent,
    failed: m => m.counts.calls === 1 && m.counts.traceGroups === 1 && m.counts.traceFirstIsCurrent,
    busy: m => m.counts.traceGroups >= 5 && m.counts.traceFirstIsCurrent,
    manycalls: m => m.counts.calls === 14 && m.counts.traceFirstIsCurrent,
    done: m => m.counts.calls === 5,
    running: m => m.counts.calls === 1,
  };
  for (const [scenario, sizes] of [
    ['gating', [[1280, 860], [1080, 680], [1600, 1000]]],
    ['empty', [[1280, 860], [1080, 680]]],
    ['running', [[1280, 860], [1080, 680]]],
    ['failed', [[1280, 860]]],
    ['agentfailed', [[1280, 860]]],
    ['done', [[1280, 860], [1080, 680]]],
    ['manycalls', [[1280, 860]]],
    ['busy', [[1280, 860], [1080, 680]]],
  ]) {
    await useScenario(scenario);
    for (const [width, height] of sizes) {
      await setViewport(width, height);
      await selectTab('当前任务');
      let m = await evaluate(probe);
      console.log(`\n[${scenario} @ ${width}×${height}]`);
      if (m.viewport[0] !== width || m.viewport[1] !== height) report('视口尺寸生效', false, `实际 ${m.viewport.join('×')}`);
      for (const [name, ok, detail] of layoutChecks(m)) report(name, ok, detail);
      if (m.main) report('执行日志默认收起（只占一行，不抢正文的高度）', m.main.log?.collapsed === true && m.main.log.hasBody === false, m.main.log ? (m.main.log.collapsed ? '收起' : '展开') : '没有日志条');
      if (scenario === 'gating') {
        report('知识点渲染在当前任务页签内，带「补一条知识点」入口', m.counts.points === 8 && await evaluate(() => Boolean(document.querySelector('.point-add'))), `${m.counts.points} 条知识点`);
        report('决策门四个操作：采纳 / 改判 / 重新甄别 / 拒绝，都可点', m.main.buttons.length === 4 && m.main.buttons.every(button => !button.disabled), m.main.buttons.map(button => `${button.text}${button.disabled ? '（禁用）' : ''}`).join('｜'));
        report('接入方清单并入来源卡；家族在线胶囊在顶栏', m.counts.adapters === 6 && m.counts.familyChip === true, `适配器 ${m.counts.adapters} 项${m.counts.familyChip ? '，顶栏家族胶囊在' : '，缺顶栏家族胶囊'}`);
        if (height <= 700) report('窗口最小时知识点在卡片内滚动，而不是撑破布局', Boolean(m.main.body && m.main.body.overflow > 0), m.main.body ? `内容超出 ${Math.max(0, m.main.body.overflow)}px` : '');
        if (height >= 800) {
          // 默认窗口（1280×860）下，左栏接入侧两张卡片（来源接入[含接入方清单] / 产物出口）应完整可见。
          const leftScroll = m.cols[0].panes.filter(pane => pane.bodies.some(body => body.overflow > 1)).map(pane => pane.cls.replace('pane ', ''));
          report('默认窗口下左栏两张卡片完整显示（不用滚动）', leftScroll.length === 0, leftScroll.length ? `仍需滚动：${leftScroll.join('，')}` : '来源接入 / 产物出口');
        }
      }
      if (scenario === 'empty') report('无任务时主卡给出空态与上手提示', /还没有任务/.test(m.main.empty) && /贴入左侧来源开始/.test(m.main.empty), m.main.empty.slice(0, 40));
      if (scenario === 'done') report('完成态展示产物与引用边', m.counts.deliverables === 3 && m.counts.references === 4, `产物 ${m.counts.deliverables}，引用 ${m.counts.references}`);
      if (scenario === 'failed') {
        report('甄别失败：如实写出墨坊未运行，不再提墨桥', /墨坊未运行/.test(await evaluate(() => document.querySelector('.main-pane .task-end')?.textContent ?? '')) && !/墨桥/.test(await evaluate(() => document.querySelector('.main-pane .task-end')?.textContent ?? '')), '');
      }
      if (scenario === 'agentfailed') {
        const failedStrip = await readStageStrip();
        report('外部 agent 没回应导致失败：步骤条按任务上记下的失败步骤，标在「甄别」那一步（重启后也标得出来）', failedStrip.slice(0, 2).every(s => s.state === 'done') && failedStrip[2]?.state === 'halt', stageStripText(failedStrip));
        report('外部 agent 没回应导致失败：失败卡如实写出是哪个 agent、哪一步，不出现墨桥兜底的说法', /Qoder 命令行/.test(await evaluate(() => document.querySelector('.main-pane .task-end')?.textContent ?? '')) && !/墨桥/.test(await evaluate(() => document.querySelector('.main-pane .task-end')?.textContent ?? '')), '');
      }
      await shot(`${scenario}-${width}x${height}`);
      await selectTab('任务轨迹');
      m = await evaluate(probe);
      for (const [name, ok, detail] of layoutChecks(m)) report(`任务轨迹页签下：${name}`, ok, detail);
      const expect = TRACE_EXPECT[scenario];
      if (expect) {
        const ok = expect(m);
        report('任务轨迹：当前任务的轨迹排在最前（标「当前」），其余跟在后面', ok, `调用 ${m.counts.calls} 条、操作 ${m.counts.ops} 条，轨迹 ${m.counts.traceGroups} 条${m.counts.traceFirstIsCurrent ? '，首条标「当前」' : ''}`);
      }
      if (scenario === 'empty') report('无任务时轨迹页签给出空态提示', m.counts.calls === 0 && m.counts.ops === 0 && m.counts.traceGroups === 0 && /还没有轨迹/.test(m.counts.traceHint ?? ''), `提示「${m.counts.traceHint}」`);
      if (scenario === 'busy') report('历史很多时只在卡片内容区滚动，不把卡片撑出栏', m.page[0] <= 0 && m.cols[1].overflow <= 0 && Boolean(m.main.body && m.main.body.overflow > 0), `主卡内容超出 ${Math.max(0, m.main.body?.overflow ?? 0)}px`);
      if (scenario === 'manycalls' || scenario === 'gating') await shot(`${scenario}-trace-${width}x${height}`);
    }
  }

  // 1a. 决策门没有知识点（消遣、一条都没提取到）：留档和重新甄别能点；进墨库要先补一条知识点
  await useScenario('zeropoints');
  await setViewport(1280, 860);
  await selectTab('当前任务');
  const zero = await evaluate(probe);
  const label = text => zero.main.buttons.find(button => button.text === text);
  report('没有知识点时：「确认 → 留档」「重新甄别」「拒绝」都能点', Boolean(label('确认 → 留档到 archive') && !label('确认 → 留档到 archive').disabled) && zero.counts.reanalyze === 1 && Boolean(label('拒绝，不产出') && !label('拒绝，不产出').disabled), zero.main.buttons.map(button => `${button.text}${button.disabled ? '（禁用）' : ''}`).join('｜'));
  report('「改判为有用 → 进墨库」先禁用，并在按钮下方写明原因', Boolean(label('改判为有用 → 进墨库')?.disabled) && /至少一条知识点/.test(zero.counts.gateTip), zero.counts.gateTip);
  report('没有知识点时给出三条出路（重新甄别 / 补一条 / 直接留档）', /重新甄别/.test(await evaluate(() => document.querySelector('.gate-points > .hint.dim')?.textContent ?? '')) && await evaluate(() => Boolean(document.querySelector('.point-add'))), '');
  // 补一条知识点（往输入框里真实打字），按钮随之亮起
  await evaluate(() => {
    const input = document.querySelector('.point-add .point-input input, .point-add .point-input textarea');
    input.focus();
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, '手动补充的知识点');
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '手' }));
    return true;
  });
  await sleep(300);
  const addDisabled = await evaluate(() => document.querySelector('.point-add .n-button')?.disabled);
  report('输入知识点后「添加」可点', addDisabled === false, `添加按钮${addDisabled ? '仍禁用' : '已亮起'}`);
  await evaluate(() => { document.querySelector('.point-add .n-button')?.click(); });
  await sleep(350);
  const added = await evaluate(probe);
  const after = added.main.buttons.find(button => button.text === '改判为有用 → 进墨库');
  report('补上一条后知识点列表多一条，「改判为有用 → 进墨库」亮起', added.counts.points === 1 && Boolean(after && !after.disabled) && !/至少一条知识点/.test(added.counts.gateTip), `${added.counts.points} 条知识点`);
  for (const [name, ok, detail] of layoutChecks(added)) report(`补知识点后：${name}`, ok, detail);
  await shot('zeropoints-added-1280x860');
  await evaluate(() => { [...document.querySelectorAll('.gate-acts-row .n-button')].find(button => button.textContent.trim() === '改判为有用 → 进墨库')?.click(); });
  await sleep(400);
  const payloads = await evaluate(() => window.__mochannelHarness.decidePayloads());
  report('改判进墨库：把手动补的那条知识点一起交给主进程', payloads.length === 1 && payloads[0].decision === 'modified' && payloads[0].target === 'mokb' && payloads[0].points?.length === 1 && payloads[0].points[0].content === '手动补充的知识点', JSON.stringify(payloads[0]));

  // 1b. 重新甄别：甄别失败的任务卡上直接给出入口，点了就把任务号交给主进程
  await useScenario('failed');
  await selectTab('当前任务');
  const failedView = await evaluate(() => ({
    endText: document.querySelector('.task-end')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
    buttons: [...document.querySelectorAll('.task-end .n-button')].map(button => button.textContent.trim()),
  }));
  report('失败的任务卡上有「重新甄别」按钮和一句说明', failedView.buttons.includes('重新甄别') && /不用重新接入来源/.test(failedView.endText), failedView.endText.slice(-60));
  await evaluate(() => { [...document.querySelectorAll('.task-end .n-button')].find(button => button.textContent.trim() === '重新甄别')?.click(); });
  await sleep(500);
  const reanalyzed = await evaluate(() => window.__mochannelHarness.reanalyzeIds());
  report('点「重新甄别」把任务号交给主进程', reanalyzed.length === 1 && reanalyzed[0] === 't-21', JSON.stringify(reanalyzed));
  await evaluate(() => { window.__mochannelHarness.setReanalyzeMode('fail'); });
  await sleep(900);
  await evaluate(() => { [...document.querySelectorAll('.task-end .n-button')].find(button => button.textContent.trim() === '重新甄别')?.click(); });
  await waitFor(() => document.querySelector('.task-end .error')?.textContent ?? '', '重新甄别被拒绝的原因出现', 5000);
  const reanalyzeError = await evaluate(() => document.querySelector('.task-end .error')?.textContent.trim() ?? '');
  report('重新甄别被拒绝时显示原因', /不能重新甄别/.test(reanalyzeError), reanalyzeError);
  // 已决策的任务不给出「重新甄别」（决策过的不能回头）
  await useScenario('done');
  await selectTab('当前任务');
  const doneProbe = await evaluate(probe);
  report('已决策完成的任务不再提供「重新甄别」', doneProbe.counts.reanalyze === 0);
  report('换任务后，上一个任务的报错不串过来', !doneProbe.main.taskError && !doneProbe.main.gateError, `任务卡报错「${doneProbe.main.taskError}」，决策门报错「${doneProbe.main.gateError}」`);

  // 1b2. 外部 agent（《外部Agent接入方案》一期）：出错由用户决定——失败卡上「重新调用它 / 换一个 agent 重试」；决策门上可点名重判；墨渠不自动重试、不自动换人
  const callsBase = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls())).length;
  await useScenario('agentfailed');
  await selectTab('当前任务');
  await sleep(1000);
  const agentFail = await evaluate(() => ({
    endText: document.querySelector('.task-end')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
    buttons: [...document.querySelectorAll('.task-end .n-button')].map(button => button.textContent.trim()),
  }));
  report('外部 agent 没回应：失败卡写出是哪个 agent，并给出「重新调用「Qoder 命令行」」和「换一个 agent 重试」', agentFail.buttons.includes('重新调用「Qoder 命令行」') && agentFail.buttons.includes('换一个 agent 重试') && /Qoder 命令行在限定时间内没有回应/.test(agentFail.endText), agentFail.buttons.join('｜'));
  report('失败卡写明「换谁由你选、墨渠不会自动重试」，没有自动重试的痕迹', /换谁由你选/.test(agentFail.endText) && /不会自动重试/.test(agentFail.endText) && !/正在重试|自动重试中/.test(agentFail.endText), '');
  report('重新甄别按钮在这时不再出现（改由上面两个入口代替）', !agentFail.buttons.includes('重新甄别'), '');
  const callsAfterShow = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls())).length;
  report('到达失败卡时墨渠没有自己发起过重新调用', callsAfterShow === callsBase, `这一段新发出 ${callsAfterShow - callsBase} 次`);
  await shot('agentfailed-1280x860');
  await evaluate(() => { [...document.querySelectorAll('.task-end .n-button')].find(button => button.textContent.trim() === '重新调用「Qoder 命令行」')?.click(); });
  await waitFor(n => window.__mochannelHarness.reanalyzeCalls().length === n, '重新调用它：把任务号和这个 agent 交给主进程', 5000, callsBase + 1);
  const rerunSame = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls()))[callsBase];
  report('点「重新调用「Qoder 命令行」」：任务号和这个 agent 一起交给主进程', rerunSame?.taskId === 't-31' && rerunSame?.agentId === 'agent-qoder', JSON.stringify(rerunSame));
  await sleep(1000);
  await evaluate(() => { [...document.querySelectorAll('.task-end .n-button')].find(button => button.textContent.trim() === '换一个 agent 重试')?.click(); });
  await waitFor(() => document.querySelectorAll('.n-popselect-menu .n-base-select-option').length >= 1, '「换一个 agent 重试」的候选展开', 5000);
  const retryChoices = await evaluate(() => [...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].map(el => el.textContent.trim()));
  report('候选里有墨坊和其他能做甄别的 agent，出错的那个不在候选里（它有自己的按钮）', retryChoices.includes('墨坊（内置默认）') && retryChoices.includes('DSH') && !retryChoices.includes('Qoder 命令行'), retryChoices.join('｜'));
  await evaluate(() => { [...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(el => el.textContent.trim() === 'DSH')?.click(); });
  await waitFor(n => window.__mochannelHarness.reanalyzeCalls().length === n, '换人重试：把任务号和选中的 agent 交给主进程', 5000, callsBase + 2);
  const rerunOther = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls()))[callsBase + 1];
  report('选 DSH：只对这一次点名，任务号和 DSH 一起交给主进程', rerunOther?.taskId === 't-31' && rerunOther?.agentId === 'agent-dsh', JSON.stringify(rerunOther));
  await sleep(1000);
  await evaluate(() => { [...document.querySelectorAll('.task-end .n-button')].find(button => button.textContent.trim() === '换一个 agent 重试')?.click(); });
  await waitFor(() => document.querySelectorAll('.n-popselect-menu .n-base-select-option').length >= 1, '候选再次展开', 5000);
  await evaluate(() => { [...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(el => el.textContent.trim() === '墨坊（内置默认）')?.click(); });
  await waitFor(n => window.__mochannelHarness.reanalyzeCalls().length === n, '换回墨坊重试', 5000, callsBase + 3);
  const rerunMofang = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls()))[callsBase + 2];
  report('选墨坊：交给主进程时点名的就是墨坊', rerunMofang?.taskId === 't-31' && rerunMofang?.agentId === 'mofang', JSON.stringify(rerunMofang));
  // 决策门上：有能做甄别的外部 agent 时，多一个「指定 agent 重判」；没有外部 agent 时仍是四个操作（上面 gating 场景已查）
  await useScenario('agentgating');
  await selectTab('当前任务');
  await sleep(1000);
  const gateButtons = await evaluate(() => [...document.querySelectorAll('.gate-acts-row .n-button')].map(button => ({ text: button.textContent.trim(), disabled: button.disabled })));
  report('决策门上有外部 agent 时多一个「指定 agent 重判」，原来的四个操作都在', gateButtons.length === 5 && gateButtons.some(b => b.text === '指定 agent 重判') && ['采纳 → 写入墨库扫描源', '改判为消遣 → 只留档', '重新甄别', '拒绝，不产出'].every(text => gateButtons.some(b => b.text === text)), gateButtons.map(b => b.text).join('｜'));
  await evaluate(() => { [...document.querySelectorAll('.gate-acts-row .n-button')].find(button => button.textContent.trim() === '指定 agent 重判')?.click(); });
  await waitFor(() => document.querySelectorAll('.n-popselect-menu .n-base-select-option').length >= 1, '决策门上的候选展开', 5000);
  await evaluate(() => { [...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(el => el.textContent.trim() === 'DSH')?.click(); });
  await waitFor(n => window.__mochannelHarness.reanalyzeCalls().length === n, '决策门上点名重判', 5000, callsBase + 4);
  const gatePick = (await evaluate(() => window.__mochannelHarness.reanalyzeCalls()))[callsBase + 3];
  report('决策门上点名 DSH 重判：任务号和 DSH 交给主进程', gatePick?.taskId === 't-1' && gatePick?.agentId === 'agent-dsh', JSON.stringify(gatePick));
  // 调用记录：外部 agent 的那一条写 agent 的名字，不显示内部标识
  await selectTab('任务轨迹');
  const agentCallSubs = await evaluate(() => [...document.querySelectorAll('.main-pane .call-sub')].map(el => el.textContent.trim()));
  report('调用记录里外部 agent 的那一条显示它的名字，不露出内部标识', agentCallSubs.some(text => /^Qoder 命令行/.test(text)) && agentCallSubs.every(text => !/agent-qoder/.test(text)), agentCallSubs[0] ?? '');

  // 1c. 执行日志：默认收起时只占一行并显示最近一步；点开后五种步骤状态各自如实显示；时间按本地时间显示
  await useScenario('gating');
  await setViewport(1280, 860);
  await selectTab('当前任务');
  const logStamp = new Date(Date.now() - 5000).toISOString();
  const logEntries = [
    { stage: 'extract', stageLabel: '① 采集/归一', pathMark: '[内置]', status: 'done', detail: '取到 12 段文字', elapsedMs: 800 },
    { stage: 'analyze', stageLabel: '② 甄别', pathMark: '[agent]', status: 'done', detail: '有用 · 3 个知识点', elapsedMs: 9000 },
    { stage: 'verify', stageLabel: '④ 联网验证', pathMark: '[内置]', status: 'skipped', detail: '墨坊未运行，知识点保持未验证' },
    { stage: 'refine', stageLabel: '⑤ 墨坊梳理', pathMark: '[agent]', status: 'failed', detail: '这一步失败：墨坊无响应' },
    { stage: 'deliver', stageLabel: '⑥ 产物生成', pathMark: '[内置]', status: 'stopped', detail: '产出被停止，这一步没有做完' },
  ];
  await evaluate(script => {
    for (const entry of script.entries) window.__mochannelHarness.pushLog('t-1', { ...entry, time: script.stamp });
    return true;
  }, { entries: logEntries, stamp: logStamp });
  await sleep(400);
  const logCollapsed = await evaluate(probe);
  report('日志来了也不自动展开：仍只占一行', logCollapsed.main.log.collapsed === true && logCollapsed.main.log.hasBody === false && logCollapsed.main.log.rect.height < 40, `日志条高度 ${Math.round(logCollapsed.main.log.rect.height)}px`);
  report('收起的那一行显示条数和最近一步的摘要', /5 条/.test(logCollapsed.main.logHead) && /⏸/.test(logCollapsed.main.logHead) && /产出被停止/.test(logCollapsed.main.logHead), logCollapsed.main.logHead);
  await shot('log-collapsed-1280x860');
  await evaluate(() => { document.querySelector('.log-head')?.click(); });
  await sleep(450);
  const logRows = await evaluate(() => [...document.querySelectorAll('.log-pane .log-row')].map(row => ({
    label: row.querySelector('.log-status')?.textContent.trim() ?? '',
    cls: row.querySelector('.log-status')?.className ?? '',
    time: row.querySelector('.log-time')?.textContent.trim() ?? '',
    elapsed: row.querySelector('.log-elapsed')?.textContent.trim() ?? '',
  })));
  report('点开后逐条显示：五种步骤状态各自如实显示（没做的一步标「跳过」）', logRows.length === 5 && logRows.map(row => row.label).join('|') === '✓|✓|跳过|✗|⏸' && /st-skipped/.test(logRows[2].cls), logRows.map(row => row.label).join(' | '));
  // 跳过 / 被停止的步骤没有耗时可用：显示「—」，不能算出「NaN 分 NaN 秒」
  report('没有耗时的日志行显示「—」（不是 NaN）', logRows.map(row => row.elapsed).join('|') === '800 ms|9.0 秒|—|—|—', logRows.map(row => row.elapsed).join(' | '));
  const localClock = date => [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
  const expectedClock = localClock(new Date(logStamp));
  report('执行日志的时间按本地时间显示（不是 UTC）', logRows.length === 5 && logRows.every(row => row.time === expectedClock), `显示 ${logRows[0]?.time}，应为 ${expectedClock}（主进程给的是 ${logStamp}）`);
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`日志展开时：${name}`, ok, detail);
  await shot('log-open-1280x860');
  await evaluate(() => { document.querySelector('.log-head')?.click(); });
  await sleep(300);
  report('再点一下日志条收起', (await evaluate(probe)).main.log.collapsed === true);

  // 1d. 边界场景
  // 工具（视频下载与转写、图片文字识别）随安装包一起提供：就绪、没带上两种状态在来源卡的接入方清单里如实显示；
  // 墨渠不再联网安装工具，所以界面上没有进度、下载或安装的按钮。
  const readTools = () => {
    const chips = [...document.querySelectorAll('.adapter-chips .n-tag')].map(el => `${el.getAttribute('title') ?? ''}|${el.textContent.trim()}`);
    const note = document.querySelector('.adapter-note');
    return {
      video: chips.find(text => text.split('|')[0].includes('视频/音频')) ?? null,
      image: chips.find(text => text.split('|')[0].includes('图片文字')) ?? null,
      note: note?.textContent.replace(/\s+/g, ' ').trim() ?? null,
      noteButtons: note ? [...note.querySelectorAll('button')].map(button => button.textContent.trim()) : [],
    };
  };
  await useScenario('toolmissing');
  await setViewport(1280, 860);
  await selectTab('当前任务');
  const toolMissing = await evaluate(readTools);
  report('工具没有随程序带上：视频和图片文字显示「未就绪」，并说明需要重新安装', toolMissing.video?.includes('未就绪') && toolMissing.image?.includes('未就绪') && /重新安装墨渠/.test(toolMissing.note ?? ''), JSON.stringify(toolMissing));
  report('没有下载、安装或重新准备工具的按钮', toolMissing.noteButtons.length === 0, JSON.stringify(toolMissing.noteButtons));
  await shot('tools-missing');
  await useScenario('gating');
  const toolsReady = await evaluate(readTools);
  report('工具就绪：视频和图片文字显示「可用」，不显示任何说明', toolsReady.video?.includes('可用') && toolsReady.image?.includes('可用') && toolsReady.note === null, JSON.stringify(toolsReady));

  // 状态推送（只带任务数据）不应冲掉出口路径、墨库接入状态、家族在线状态
  await setViewport(1280, 860);
  await selectTab('当前任务');
  const readSlow = () => {
    const text = selector => document.querySelector(selector)?.textContent.replace(/\s+/g, ' ').trim() ?? null;
    return {
      out: [...document.querySelectorAll('.pane-outlet .out-path')].map(el => el.textContent.trim()),
      outletRows: [...document.querySelectorAll('.pane-outlet .out-row')].map(el => el.textContent.replace(/\s+/g, ' ').trim()),
      header: text('.status-cluster .cluster-item'),
      familyChip: text('.status-cluster .family-chip'),
    };
  };
  const slowBefore = await evaluate(readSlow);
  await evaluate(() => { window.__mochannelHarness.pushPartial('gating'); });
  await sleep(500);
  const slowAfter = await evaluate(readSlow);
  const slowSame = JSON.stringify(slowBefore) === JSON.stringify(slowAfter);
  report('状态推送不会冲掉出口路径、墨库接入状态、家族在线胶囊', slowSame, slowSame ? `出口、顶栏「${slowAfter.header}」「${slowAfter.familyChip}」均保持` : `推送前 ${JSON.stringify(slowBefore)} → 推送后 ${JSON.stringify(slowAfter)}`);

  // 滚轮只滚动鼠标所在的卡片内容区，页面和其他卡片不动（窗口压矮一些，让当前任务的内容区确实需要滚动）
  await setViewport(1280, 720);
  await sleep(300);
  const wheelTarget = await evaluate(() => {
    const r = document.querySelector('.main-pane .task-body').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  const scrollBefore = await evaluate(probe);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: wheelTarget.x, y: wheelTarget.y, deltaX: 0, deltaY: 240 });
  await sleep(400);
  const scrollAfter = await evaluate(probe);
  const taskBody = m => m.main.body;
  const othersCarried = scrollAfter.cols[0].panes.filter((pane, index) => pane.bodies.some((body, i) => body.scrollTop !== (scrollBefore.cols[0].panes[index]?.bodies[i]?.scrollTop ?? 0))).map(pane => pane.cls.replace('pane ', ''));
  report('滚轮在当前任务卡片上只滚动这张卡片', taskBody(scrollBefore).overflow > 0 && taskBody(scrollAfter).scrollTop > taskBody(scrollBefore).scrollTop && othersCarried.length === 0 && scrollAfter.page[0] <= 0,
    `内容区需要滚动 ${taskBody(scrollBefore).overflow > 0 ? '是' : '否'}；滚动 ${Math.round(taskBody(scrollBefore).scrollTop)} → ${Math.round(taskBody(scrollAfter).scrollTop)}px${othersCarried.length ? `；被带着滚动：${othersCarried.join('，')}` : ''}`);
  await evaluate(() => { document.querySelector('.main-pane .task-body').scrollTop = 0; });
  await setViewport(1280, 860);

  // 点开靠后的调用记录：自动滚到可见范围，且只滚动卡片内容区
  await useScenario('manycalls');
  await selectTab('任务轨迹');
  await evaluate(() => { const heads = document.querySelectorAll('.main-pane .n-collapse-item__header-main'); heads[heads.length - 1]?.click(); });
  await sleep(800);
  const lastOpened = await evaluate(() => {
    const bodyRect = document.querySelector('.main-pane .trace-body').getBoundingClientRect();
    const item = document.querySelector('.main-pane .n-collapse-item--active').getBoundingClientRect();
    return {
      itemTop: item.top, bodyTop: bodyRect.top, bodyBottom: bodyRect.bottom,
      carried: [document.scrollingElement, document.querySelector('.workbench'), document.querySelector('.col-main'), document.querySelector('.main-pane')].map(el => el.scrollTop),
    };
  });
  report('点开靠后的调用记录会自动滚到可见范围', lastOpened.itemTop >= lastOpened.bodyTop - 2 && lastOpened.itemTop < lastOpened.bodyBottom, `记录顶边 ${Math.round(lastOpened.itemTop)}，内容区 ${Math.round(lastOpened.bodyTop)}–${Math.round(lastOpened.bodyBottom)}`);
  report('这次滚动没有带着页面、栏或卡片本身滚动', lastOpened.carried.every(value => value === 0), `scrollTop：${lastOpened.carried.join(' / ')}`);
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`点开靠后记录后：${name}`, ok, detail);
  await shot('manycalls-last-opened-1280x860');

  // 刚启动、完整快照还没回来：只有状态推送到达。此时不应冒充「墨库离线」，出口路径显示「—」。
  // 地址带查询参数才会真正重新加载页面（只改 # 锚点是同文档跳转，不会重载）。
  const plainUrl = pathToFileURL(path.join(RENDERER_DIR, 'index.html')).href;
  await send('Page.navigate', { url: `${plainUrl}?mode=bare#bare` });
  await waitFor(() => location.hash === '#bare' && document.readyState === 'complete' && document.querySelectorAll('.point-row').length > 0, 'bare 模式下工作台出现');
  await sleep(700);
  const bareState = await evaluate(readSlow);
  report('启动初期（完整状态未到）显示「检测中…」而不是「离线」', /检测中/.test(bareState.header ?? ''), `顶栏「${bareState.header}」`);
  report('启动初期出口路径显示「—」，不显示空白或报错', bareState.out.length === 2 && bareState.out.every(text => text === '—'), bareState.out.join(' / '));
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`启动初期：${name}`, ok, detail);
  await shot('bare-1280x860');
  await send('Page.navigate', { url: plainUrl });
  await waitFor(() => location.hash === '' && document.readyState === 'complete' && document.querySelectorAll('.point-row').length > 0, '回到正常模式');
  await sleep(500);

  // 决策按钮：连点只发出一次决策；决策失败时给出原因并恢复可点
  await setViewport(1280, 860);
  await selectTab('当前任务');
  await evaluate(() => { window.__mochannelHarness.setDecideMode('slow'); });
  await evaluate(() => { const buttons = document.querySelectorAll('.gate-acts-row .n-button'); buttons[0]?.click(); buttons[0]?.click(); buttons[3]?.click(); });
  await sleep(700);
  const decideCalls = await evaluate(() => window.__mochannelHarness.decideCalls());
  report('决策按钮连点只发出一次决策', decideCalls === 1, `连点 3 次共发出 ${decideCalls} 次`);
  await evaluate(() => { window.__mochannelHarness.setDecideMode('fail'); });
  await evaluate(() => { document.querySelectorAll('.gate-acts-row .n-button')[0]?.click(); });
  await waitFor(() => document.querySelector('.gate-error')?.textContent ?? '', '决策失败提示出现', 5000);
  const decideError = await evaluate(() => ({
    text: document.querySelector('.gate-error')?.textContent.trim() ?? '',
    disabled: [...document.querySelectorAll('.gate-acts-row .n-button')].map(button => button.disabled),
  }));
  report('决策失败的原因显示在按钮上方（不用去左边找）', /墨库/.test(decideError.text), decideError.text);
  report('决策失败后四个按钮恢复可点', decideError.disabled.length === 4 && decideError.disabled.every(disabled => !disabled), `禁用状态：${decideError.disabled.join(' / ')}`);
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`决策失败提示下：${name}`, ok, detail);
  await evaluate(() => { window.__mochannelHarness.setDecideMode('normal'); });
  await useScenario('gating');
  await selectTab('当前任务');

  // 2. 调用记录展开：内容跟随卡片滚动，不套内层滚动条；长内容默认折叠；卡片高度固定
  await selectTab('任务轨迹');
  const paneHeightBefore = await evaluate(() => document.querySelector('.main-pane').getBoundingClientRect().height);
  await evaluate(() => { document.querySelectorAll('.main-pane .n-collapse-item__header-main')[2]?.click(); });
  await sleep(600);
  await waitFor(() => document.querySelectorAll('.main-pane .call-pre').length, '调用记录展开', 5000);
  const expanded = await evaluate(() => {
    const pres = [...document.querySelectorAll('.main-pane .call-pre')];
    const body = document.querySelector('.main-pane .trace-body').getBoundingClientRect();
    const item = document.querySelector('.main-pane .n-collapse-item--active').getBoundingClientRect();
    return {
      inner: pres.map(pre => pre.scrollHeight - pre.clientHeight),
      more: document.querySelectorAll('.main-pane .call-more').length,
      height: pres.map(pre => pre.getBoundingClientRect().height),
      paneHeight: document.querySelector('.main-pane').getBoundingClientRect().height,
      itemTop: item.top, bodyTop: body.top,
    };
  });
  report('展开的收发内容没有内层滚动条', expanded.inner.every(px => px <= 1), expanded.inner.map(px => `${px}px`).join('，'));
  report('长内容默认只显示前一部分，并提供「显示全部」', expanded.more >= 1, `${expanded.more} 个「显示全部」`);
  report('点开调用记录后卡片高度不变（内容走滚动）', Math.abs(expanded.paneHeight - paneHeightBefore) <= 2, `${Math.round(paneHeightBefore)}px → ${Math.round(expanded.paneHeight)}px`);
  report('展开的记录已滚到可见范围', expanded.itemTop >= expanded.bodyTop - 2, `记录顶边 ${Math.round(expanded.itemTop)}，内容区顶边 ${Math.round(expanded.bodyTop)}`);
  // 「显示全部」点的是第一个内容块（墨渠发出的内容）：比较它自己展开前后的高度
  await evaluate(() => { document.querySelector('.main-pane .call-more')?.click(); });
  await sleep(300);
  const grown = await evaluate(() => document.querySelector('.main-pane .call-pre').getBoundingClientRect().height);
  const heightAfterGrow = await evaluate(() => document.querySelector('.main-pane').getBoundingClientRect().height);
  report('点「显示全部」后内容完整展开且卡片仍不变高', grown > expanded.height[0] && Math.abs(heightAfterGrow - paneHeightBefore) <= 2, `${Math.round(expanded.height[0])}px → ${Math.round(grown)}px`);
  // 调用记录展开、内容变长之后，布局铁律仍要成立
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`调用记录展开状态下：${name}`, ok, detail);
  await shot('gating-call-expanded-1280x860');
  // 调用记录的标题行写明对象是墨坊、不再出现墨桥
  const callSubs = await evaluate(() => [...document.querySelectorAll('.main-pane .call-sub')].map(el => el.textContent.trim()));
  report('调用记录写明对象（墨坊 / 墨库），不出现墨桥', callSubs.length >= 5 && callSubs.some(text => /^墨坊/.test(text)) && callSubs.every(text => !/墨桥/.test(text)), callSubs.slice(0, 2).join('｜'));

  // 2a. 页签来回切换：各看各的内容，互不串
  await selectTab('当前任务');
  const backCurrent = await evaluate(probe);
  report('切回「当前任务」：知识点和决策按钮都在', backCurrent.main.tab === '当前任务' && backCurrent.counts.points === 8 && backCurrent.main.buttons.length === 4, `页签「${backCurrent.main.tab}」，${backCurrent.counts.points} 条知识点`);

  // 2b. 家族在线 popover（顶栏胶囊）
  await evaluate(() => { document.querySelector('.family-chip')?.click(); });
  await sleep(300);
  const familyPop = await evaluate(() => ({
    rows: [...document.querySelectorAll('.family-pop-row')].map(row => row.textContent.replace(/\s+/g, ' ').trim()),
    standaloneMokb: /墨库：/.test(document.querySelector('.status-cluster')?.textContent ?? ''),
  }));
  report('家族在线 popover 展开各成员（墨坊 / 墨库 / 墨镜，不含墨桥）', familyPop.rows.length === 3 && familyPop.rows.every(row => !/墨桥/.test(row)), familyPop.rows.join('｜'));
  const mokbRow = familyPop.rows.find(row => row.includes('墨库')) ?? '';
  report('墨库状态并入家族胶囊（顶栏无独立墨库项，弹出层墨库行带状态）', !familyPop.standaloneMokb && /未运行|未接入|已接入|检测中/.test(mokbRow), `顶栏独立墨库项：${familyPop.standaloneMokb ? '仍在（应删）' : '已并入'}，墨库行「${mokbRow}」`);
  // 合成的 body.click() 不带按下 / 抬起，关不掉点击触发的弹出层；真实用户是再点一次胶囊收起，这里照同样的方式关。
  // 自检窗口弹在桌面时，真实鼠标点一下胶囊会把开关状态反掉（开→关），这里再点就成了「又打开」：收不起时补点一次再等。
  await evaluate(() => { document.querySelector('.family-chip')?.click(); });
  // 收起要等离场动画走完，弹出层才从页面里移除：等到它消失为止（上限 4s）
  let familyPopGone = await waitFor(() => !document.querySelector('.family-pop-row'), '家族 popover 收起', 4000).then(() => true).catch(() => false);
  let popDetail = familyPopGone ? '已收起' : '仍展开';
  if (!familyPopGone) {
    await evaluate(() => { document.querySelector('.family-chip')?.click(); });
    familyPopGone = await waitFor(() => !document.querySelector('.family-pop-row'), '家族 popover 收起（重试）', 4000).then(() => true).catch(() => false);
    popDetail = familyPopGone ? '补点一次后收起' : '仍展开';
  }
  report('家族 popover 再点一次胶囊可收起', familyPopGone, popDetail);

  // 2c. 设置弹窗：左侧分类 + 右侧内容 + 底栏保存；按 12-08 设计稿 §6 的墨坊对接各项
  await evaluate(() => { [...document.querySelectorAll('.app-tabs .n-button')].find(b => b.textContent.includes('设置'))?.click(); });
  await waitFor(() => Boolean(document.querySelector('.settings-modal .settings-nav-item')), '设置弹窗打开');
  await sleep(500);
  const readSettings = () => ({
    nav: [...document.querySelectorAll('.settings-modal .settings-nav-item')].map(el => el.textContent.trim()),
    headings: [...document.querySelectorAll('.settings-modal .settings-nav-heading')].map(el => el.textContent.trim()),
    content: document.querySelector('.settings-modal .settings-content')?.textContent.replace(/\s+/g, ' ').trim() ?? '',
    note: document.querySelector('.settings-modal .settings-footer-note')?.textContent.trim() ?? '',
    footer: [...document.querySelectorAll('.settings-modal .settings-footer .n-button')].map(b => ({ text: b.textContent.trim(), disabled: b.disabled })),
    card: (() => { const r = (document.querySelector('.settings-modal.n-card') ?? document.querySelector('.n-modal-body-wrapper .n-card')).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; })(),
    viewport: [innerWidth, innerHeight],
  });
  const clickNav = async label => {
    await evaluate(text => { [...document.querySelectorAll('.settings-modal .settings-nav-item')].find(el => el.textContent.trim() === text)?.click(); }, label);
    await sleep(300);
  };
  const settingsHome = await evaluate(readSettings);
  report('设置是弹窗 + 左侧分类（通用 / 产物 / AGENT / 系统）', settingsHome.headings.join('/') === '通用/产物/AGENT/系统' && settingsHome.nav.join('/') === '关闭行为/外观/产物出口/墨坊对接/外部 Agent/技能与提示词/家族状态' && /关闭行为/.test(settingsHome.content), settingsHome.nav.join('、'));
  report('没有改动时「保存设置」不可点、关闭按钮就是「关闭」', settingsHome.footer.find(b => b.text === '保存设置')?.disabled === true && settingsHome.footer.some(b => b.text === '关闭'), settingsHome.footer.map(b => b.text).join('｜'));
  report('设置弹窗完整落在窗口内', settingsHome.card.top >= 0 && settingsHome.card.bottom <= settingsHome.viewport[1] && settingsHome.card.left >= 0 && settingsHome.card.right <= settingsHome.viewport[0], `上下 ${Math.round(settingsHome.card.top)}–${Math.round(settingsHome.card.bottom)}（窗口高 ${settingsHome.viewport[1]}）`);
  for (const [name, ok, detail] of layoutChecks(await evaluate(probe))) report(`设置弹窗打开时：${name}`, ok, detail);
  await shot('settings-close');
  await clickNav('产物出口');
  const outboxView = await evaluate(readSettings);
  report('产物出口：目录、墨库接入状态都在', /出口目录/.test(outboxView.content) && /墨库接入/.test(outboxView.content) && /扫描源未注册/.test(outboxView.content), outboxView.content.slice(0, 60));
  await clickNav('墨坊对接');
  const dock = await evaluate(readSettings);
  const dockNeeds = [/连接状态/, /已连接/, /测试连接/, /工作目录/, /已归档 3 个数据源 · 7 个文件/, /由墨坊当前启用的模型决定/, /上次任务用的是 glm-4.6/, /会话绑定/, /换绑/, /新建会话/, /解除/, /最近任务/, /配置变更记录（2 条）/];
  report('墨坊对接：连接状态 / 测试连接 / 工作目录与占用 / 模型信息 / 会话绑定 / 最近任务 / 变更记录齐全', dockNeeds.every(re => re.test(dock.content)), dockNeeds.filter(re => !re.test(dock.content)).map(String).join('，') || '各项都在');
  report('设置里如实写明：墨渠对接 agent（墨坊），不直接对接墨桥', /墨渠只对接 agent/.test(dock.content) || /由墨坊决定/.test(dock.content), '');
  await shot('settings-mofang');
  // 换绑：从该数据源目录下已有的会话里选一个
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .set-binding-acts .n-button')].find(b => b.textContent.trim() === '换绑')?.click(); });
  await waitFor(() => Boolean(document.querySelector('.settings-modal .set-rebind-select')), '换绑面板出现');
  await sleep(300);
  await evaluate(() => { document.querySelector('.settings-modal .set-rebind-select .n-base-selection')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await waitFor(() => document.querySelectorAll('.n-base-select-option').length >= 2, '会话下拉展开');
  await evaluate(() => { [...document.querySelectorAll('.n-base-select-option')].find(el => el.textContent.includes('另开的一个会话'))?.click(); });
  await sleep(300);
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .set-rebind .n-button')].find(b => b.textContent.trim() === '确定')?.click(); });
  await sleep(500);
  const rebind = await evaluate(() => ({ sent: window.__mochannelHarness.rebinds(), bindings: window.__mochannelHarness.bindings() }));
  report('换绑：选定已有会话后绑定换过去，清单跟着刷新', rebind.sent.length === 1 && rebind.sent[0].sessionId === 's-2' && rebind.bindings[0]?.sessionId === 's-2', JSON.stringify(rebind.sent[0]));
  // 外部 Agent（《外部Agent接入方案》一期）：墨坊是内置默认；外部 agent 可选，可安排给三步中的任意几步；出错由用户决定
  const typeInto = (selector, value) => evaluate(([sel, text]) => {
    const input = document.querySelector(sel);
    if (!input) return false;
    input.focus();
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'x' }));
    return true;
  }, [selector, value]);
  /** 按左边一栏的文字找到右边一栏里的输入框并填入（设置里外部 agent 的编辑表单是「标签 | 控件」两列）。 */
  const typeLabel = (label, value) => evaluate(([lbl, text]) => {
    const input = [...document.querySelectorAll('.agent-edit .form-label')].find(el => el.textContent.trim() === lbl)?.nextElementSibling?.querySelector('input, textarea');
    if (!input) return false;
    input.focus();
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, text);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'x' }));
    return true;
  }, [label, value]);
  const labelPlaceholder = label => evaluate(lbl => [...document.querySelectorAll('.agent-edit .form-label')].find(el => el.textContent.trim() === lbl)?.nextElementSibling?.querySelector('input, textarea')?.placeholder ?? '', label);
  const clickButton = (scope, text) => evaluate(([sel, label]) => { [...document.querySelectorAll(sel)].find(b => b.textContent.trim() === label)?.click(); }, [scope, text]);
  const settingsNote = () => evaluate(() => document.querySelector('.settings-modal .settings-footer-note')?.textContent.trim() ?? '');
  await clickNav('外部 Agent');
  const agentsView = await evaluate(readSettings);
  report('外部 Agent：写明墨坊是内置默认、外部 agent 可选，出错由用户决定（不自动重试、不自动换人）', /墨坊是内置默认/.test(agentsView.content) && /可选/.test(agentsView.content) && /不会自动重试/.test(agentsView.content) && /不会自动换人|自动换人/.test(agentsView.content) && !/还没接通|现在不会用上/.test(agentsView.content), agentsView.content.slice(0, 80));
  report('「谁来做什么」：甄别 / 联网验证 / 取正文三步各有一个选择，默认都是墨坊', (await evaluate(() => document.querySelectorAll('.route-row').length)) === 3 && (await evaluate(() => [...document.querySelectorAll('.route-row .n-base-selection-label')].map(el => el.textContent.trim()))).every(text => /墨坊/.test(text)), '');
  report('没有配置时给出空态提示，并说明不添加也能用', /还没有添加过外部 agent/.test(agentsView.content) && /不添加也能正常使用/.test(agentsView.content), '');
  report('给出两个预设：Qoder 命令行可用、DSH 因本机没装而不可点', (await evaluate(() => [...document.querySelectorAll('.agent-new .n-button')].map(b => ({ text: b.textContent.trim(), disabled: b.disabled })))).some(b => b.text === 'Qoder 命令行' && !b.disabled) && (await evaluate(() => [...document.querySelectorAll('.agent-new .n-button')].find(b => b.textContent.trim() === 'DSH')?.disabled)) === true, '');
  await shot('settings-agents');
  // 手动添加一个方式②的命令行 agent：名称 / 方式 / 命令 / 参数（每行一个）→ 保存
  await clickButton('.agent-new .n-button', '手动填写');
  await waitFor(() => Boolean(document.querySelector('.agent-edit')), '添加表单出现');
  await typeLabel('名称', 'DSH');
  await evaluate(() => { [...document.querySelectorAll('.agent-edit .n-radio-button')].find(b => b.textContent.includes('一次性问答命令行'))?.click(); });
  await sleep(200);
  await typeLabel('启动命令', 'node');
  await typeLabel('参数', 'dsh\\lib\\bin.js\nheadless\n-');
  await sleep(200);
  report('方式② 才有「问题怎么送进去 / 答案怎么读」两项；参数框说明里提到 {prompt}', (await evaluate(() => [...document.querySelectorAll('.agent-edit .form-label')].map(el => el.textContent.trim()))).includes('答案怎么读') && /\{prompt\}/.test(await labelPlaceholder('参数')), '');
  await clickButton('.agent-edit .n-button', '保存');
  await waitFor(() => document.querySelectorAll('.agent-row').length === 1, '保存后清单里出现这一条');
  const savedAgent = (await evaluate(() => window.mochannel.agentList())).agents[0];
  report('保存：方式、命令、参数（按行拆成数组）、能做的步骤都按填写的内容存下来', savedAgent?.method === 'command' && savedAgent?.name === 'DSH' && savedAgent?.config?.command === 'node' && JSON.stringify(savedAgent?.config?.args) === JSON.stringify(['dsh\\lib\\bin.js', 'headless', '-']) && JSON.stringify(savedAgent?.steps) === JSON.stringify(['analyze']) && savedAgent?.enabled === true, JSON.stringify(savedAgent));
  const agentRowView = await evaluate(() => {
    const row = document.querySelector('.agent-row');
    return { checkbox: Boolean(row?.querySelector('.n-checkbox')), text: row?.textContent.replace(/\s+/g, ' ').trim() ?? '' };
  });
  report('清单这一行有「启用」勾选框、名称、接入方式、能做的步骤和「还没测试」', agentRowView.checkbox && /DSH/.test(agentRowView.text) && /一次性问答命令行/.test(agentRowView.text) && /能做：甄别/.test(agentRowView.text) && /还没测试/.test(agentRowView.text), agentRowView.text);
  // 测试：真的调用一次，结果如实写在底栏并记在这一行上
  await evaluate(() => { window.__mochannelHarness.setAgentTestResult({ at: new Date().toISOString(), ok: false, message: '启动失败：spawn node ENOENT', elapsedMs: 12 }); });
  await evaluate(() => { [...document.querySelectorAll('.agent-row .n-button')].find(b => b.textContent.trim() === '测试')?.click(); });
  await waitFor(() => /测试没通过/.test(document.querySelector('.settings-modal .settings-footer-note')?.textContent ?? ''), '测试结果写到底栏', 5000);
  const testedRow = await evaluate(() => document.querySelector('.agent-row')?.textContent.replace(/\s+/g, ' ').trim() ?? '');
  report('测试没通过时如实写出原因，这一行标「测试没通过」', /spawn node ENOENT/.test(await settingsNote()) && /测试没通过/.test(testedRow), await settingsNote());
  // 「谁来做什么」：把甄别安排给刚添加的 DSH（即时生效，不经过「保存设置」）
  await evaluate(() => { document.querySelectorAll('.route-row')[0].querySelector('.n-base-selection')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await waitFor(() => document.querySelectorAll('.n-base-select-option').length >= 2, '甄别那一步的下拉展开');
  await evaluate(() => { [...document.querySelectorAll('.n-base-select-option')].find(el => el.textContent.trim() === 'DSH')?.click(); });
  await sleep(400);
  const routePatch = await evaluate(() => window.__mochannelHarness.agentPatches());
  report('把甄别安排给刚添加的 agent：立即生效并交给主进程（只改这一步）', routePatch.length === 1 && routePatch[0].analyze === savedAgent.id && Object.keys(routePatch[0]).length === 1, JSON.stringify(routePatch));
  report('安排后选择框显示 DSH，另两步仍是墨坊', (await evaluate(() => document.querySelectorAll('.route-row')[0].querySelector('.n-base-selection-label')?.textContent.trim())) === 'DSH' && (await evaluate(() => [...document.querySelectorAll('.route-row')].slice(1).map(row => row.querySelector('.n-base-selection-label')?.textContent.trim()))).every(text => /墨坊/.test(text)), '');
  await shot('settings-agents-row');
  // 删除要点两次；删掉后它承担的步骤退回墨坊
  await evaluate(() => { [...document.querySelectorAll('.agent-row .n-button')].find(b => b.textContent.trim() === '删除')?.click(); });
  await sleep(200);
  const stillThere = await evaluate(() => document.querySelectorAll('.agent-row').length);
  report('删除要点两次：第一次只是变成「再点一次确认删除」', stillThere === 1 && /再点一次确认删除/.test(await evaluate(() => document.querySelector('.agent-row')?.textContent ?? '')), '');
  await evaluate(() => { [...document.querySelectorAll('.agent-row .n-button')].find(b => b.textContent.trim() === '再点一次确认删除')?.click(); });
  await waitFor(() => document.querySelectorAll('.agent-row').length === 0, '确认后清单为空');
  const afterDelete = await evaluate(() => window.mochannel.agentList());
  report('确认删除：清单里去掉这一条，它承担的甄别退回墨坊', afterDelete.agents.length === 0 && afterDelete.routes.analyze === 'mofang', JSON.stringify(afterDelete.routes));
  // 预设：点「Qoder 命令行」直接带出一份填好的表单和接入前要知道的事
  await clickButton('.agent-new .n-button', 'Qoder 命令行');
  await waitFor(() => Boolean(document.querySelector('.agent-edit')), '预设表单出现');
  const presetForm = await evaluate(() => ({ name: document.querySelector('.agent-edit .form-grid input')?.value ?? '', text: document.querySelector('.agent-edit')?.textContent.replace(/\s+/g, ' ') ?? '' }));
  report('用预设添加：名称和命令已带出，并写明接入前要知道的事', presetForm.name === 'Qoder 命令行' && /qodercli/.test(presetForm.text) && /qodercli login/.test(presetForm.text), presetForm.name);
  await clickButton('.agent-edit .n-button', '取消');
  await waitFor(() => !document.querySelector('.agent-edit'), '取消后回到清单');
  // 重启后库里已有配置：打开设置时要读出来，启用状态和测试结果照实显示
  await evaluate(() => { window.__mochannelHarness.setAgents([
    { id: 'agent-qoder', name: 'Qoder 命令行', method: 'command', enabled: true, steps: ['analyze'], config: { command: 'qodercli.exe', args: ['-p'], promptVia: 'stdin', output: 'text' }, lastTest: { at: new Date().toISOString(), ok: true, message: '回答：你好', elapsedMs: 1830 } },
    { id: 'agent-dsh', name: 'DSH', method: 'command', enabled: false, steps: ['verify'], config: { command: 'node', args: ['headless', '-'], promptVia: 'stdin', output: 'text' }, lastTest: null },
  ], { analyze: 'agent-qoder', verify: 'mofang', source: 'mofang' }); });
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .settings-footer .n-button')].find(b => b.textContent.trim() === '关闭')?.click(); });
  await waitFor(() => !document.querySelector('.settings-modal'), '设置弹窗收起');
  await evaluate(() => { [...document.querySelectorAll('.app-tabs .n-button')].find(b => b.textContent.includes('设置'))?.click(); });
  await waitFor(() => Boolean(document.querySelector('.settings-modal .settings-nav-item')), '设置弹窗重新打开');
  await clickNav('外部 Agent');
  await waitFor(() => document.querySelectorAll('.agent-row').length === 2, '库里已有的两条读出来');
  const reopened = await evaluate(() => ({
    rows: [...document.querySelectorAll('.agent-row')].map(row => ({ text: row.textContent.replace(/\s+/g, ' ').trim(), checked: Boolean(row.querySelector('.n-checkbox.n-checkbox--checked')) })),
    analyze: document.querySelectorAll('.route-row')[0].querySelector('.n-base-selection-label')?.textContent.trim() ?? '',
  }));
  const dshRow = reopened.rows.find(row => /DSH/.test(row.text)) ?? { text: '', checked: null };
  const qoderRow = reopened.rows.find(row => /Qoder/.test(row.text)) ?? { text: '', checked: null };
  report('重新打开设置：库里已有的两条读得出来，启用状态照实显示（DSH 未启用）', reopened.rows.length === 2 && /DSH/.test(dshRow.text) && dshRow.checked === false && qoderRow.checked === true && /测试通过/.test(qoderRow.text) && /还没测试/.test(dshRow.text), reopened.rows.map(row => row.text).join('｜'));
  report('默认安排读得出来：甄别 → Qoder 命令行', reopened.analyze === 'Qoder 命令行', reopened.analyze);
  await shot('settings-agents-reopened');
  // 清掉夹具里的清单，后面的小节不依赖它
  await evaluate(() => { window.__mochannelHarness.setAgents([], { analyze: 'mofang', verify: 'mofang', source: 'mofang' }); });
  await clickNav('技能与提示词');
  const skillsView = await evaluate(readSettings);
  report('技能与提示词：三份技能、工具只有 agent 通道', /mochannel\.screen/.test(skillsView.content) && /mofang\.chat/.test(skillsView.content) && /mochannel\.source-agent/.test(skillsView.content) && !/mobridge/.test(skillsView.content), '');
  await clickNav('家族状态');
  const familyView = await evaluate(readSettings);
  const peerNames = await evaluate(() => [...document.querySelectorAll('.settings-modal .set-peer-name')].map(el => el.textContent.trim()));
  report('家族状态：墨坊 / 墨库 / 墨镜，不含墨桥', ['墨坊', '墨库', '墨镜'].every(name => peerNames.includes(name)) && !peerNames.includes('墨桥') && /墨渠不直接对接墨桥/.test(familyView.content), peerNames.join('、'));
  // 关闭行为 + 产物出口：先进草稿，点「保存设置」才落盘，且只带改动的字段
  await clickNav('关闭行为');
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .settings-content .n-radio-button')].find(el => el.textContent.trim() === '最小化到托盘')?.click(); });
  await sleep(300);
  const dirtyView = await evaluate(readSettings);
  report('改了设置先进草稿：提示「未保存」、保存按钮亮起、关闭变成「放弃改动」', /未保存/.test(dirtyView.note) && dirtyView.footer.find(b => b.text === '保存设置')?.disabled === false && dirtyView.footer.some(b => b.text === '放弃改动'), dirtyView.note);
  await clickNav('产物出口');
  await evaluate(() => { window.__mochannelHarness.setPickDir('D:\\墨渠产物2'); document.querySelector('.settings-modal .settings-content .set-acts .n-button')?.click(); });
  await waitFor(() => /墨渠产物2/.test(document.querySelector('.settings-modal .set-path')?.textContent ?? ''), '草稿里显示新目录');
  await shot('settings-outbox-draft');
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .settings-footer .n-button')].find(b => b.textContent.includes('保存设置'))?.click(); });
  await waitFor(() => /已保存/.test(document.querySelector('.settings-modal .settings-footer-note')?.textContent ?? ''), '保存完成');
  const savedPatches = await evaluate(() => window.__mochannelHarness.settingPatches());
  report('点「保存设置」才落盘：一次提交、只带改动的字段', savedPatches.length === 1 && savedPatches[0].closeAction === 'tray' && savedPatches[0].outboxDir === 'D:\\墨渠产物2' && !('mofangWorkdir' in savedPatches[0]), JSON.stringify(savedPatches[0]));
  const savedView = await evaluate(readSettings);
  report('保存后：提示已保存、保存按钮再次禁用', /已保存/.test(savedView.note) && savedView.footer.find(b => b.text === '保存设置')?.disabled === true, savedView.note);
  await evaluate(() => { [...document.querySelectorAll('.settings-modal .settings-footer .n-button')].find(b => b.textContent.trim() === '关闭')?.click(); });
  // 收起走离场动画，机器忙时固定 400ms 会不够（动画没走完、弹窗还在页面里）：等它真正消失（上限 4s）
  const settingsClosed = await waitFor(() => !document.querySelector('.settings-modal'), '设置弹窗收起', 4000).then(() => true).catch(() => false);
  report('点「关闭」收起设置弹窗', settingsClosed);

  // 2d. 列宽拖拽（2026-12-06 家族拉齐）：把手拖拽 → 左栏列宽即时变化 + localStorage 记忆 + 重载保持
  // 注意 evaluate 是 fn.toString() 序列化——页面内用到的逻辑必须整体内联，不能引用 Node 侧变量。
  const colWidth = () => parseFloat(getComputedStyle(document.querySelector('.workbench')).gridTemplateColumns);
  const dragLeftHandle = async dx => {
    await evaluate(dx => {
      const handle = document.querySelector('.col-resizer.resizer-left');
      const x = handle.getBoundingClientRect().left + 4;
      handle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x }));
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: x + dx }));
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: x + dx }));
    }, dx);
  };
  // 列宽变化要走过一段 CSS 过渡：不睡固定时长，而是等到计算宽度到达目标值——机器忙时固定 sleep 会在动画半路量到旧值
  const waitColWidth = target => waitFor(
    target => Math.abs(parseFloat(getComputedStyle(document.querySelector('.workbench')).gridTemplateColumns) - target) <= 3,
    `列宽过渡到 ${Math.round(target)}px`, 4000, target,
  ).then(() => true).catch(() => false);
  const widthBeforeDrag = await evaluate(colWidth);
  await dragLeftHandle(60);
  await waitColWidth(widthBeforeDrag + 60);
  const widthAfterDrag = await evaluate(colWidth);
  const savedLeft = await evaluate(() => JSON.parse(localStorage.getItem('mochannel-layout') ?? 'null')?.left ?? null);
  report('拖左栏把手列宽即时变化并记忆（家族统一）', Math.abs(widthAfterDrag - (widthBeforeDrag + 60)) <= 3 && savedLeft === Math.round(widthAfterDrag), `${Math.round(widthBeforeDrag)}px → ${Math.round(widthAfterDrag)}px，localStorage.left = ${savedLeft}`);
  await send('Page.reload');
  await waitFor(ready, '拖拽宽度重载后工作台出现');
  await sleep(700);
  const widthReloaded = await evaluate(colWidth);
  report('拖拽后的列宽重载后保持', Math.abs(widthReloaded - widthAfterDrag) <= 1, `重载后 ${Math.round(widthReloaded)}px（应为 ${Math.round(widthAfterDrag)}px）`);
  await dragLeftHandle(-60);
  await evaluate(() => { localStorage.removeItem('mochannel-layout'); });

  // 3. 深色主题（走正式的主题入口：localStorage + 重载）：当前任务、任务轨迹、设置弹窗各看一张
  await evaluate(() => { localStorage.setItem('mochannel-theme', 'dark'); });
  await send('Page.reload');
  await waitFor(ready, '重载后工作台出现');
  await sleep(700);
  report('深色主题生效', await evaluate(() => document.documentElement.classList.contains('dark')) === true);
  await shot('gating-dark-1280x860');
  await selectTab('任务轨迹');
  await evaluate(() => { document.querySelectorAll('.main-pane .n-collapse-item__header-main')[1]?.click(); });
  await sleep(800);
  await shot('gating-dark-trace-1280x860');
  await evaluate(() => { [...document.querySelectorAll('.app-tabs .n-button')].find(b => b.textContent.includes('设置'))?.click(); });
  await waitFor(() => Boolean(document.querySelector('.settings-modal .settings-nav-item')), '深色下设置弹窗打开');
  await sleep(400);
  await clickNav('墨坊对接');
  await shot('settings-dark-mofang');
  await evaluate(() => { localStorage.setItem('mochannel-theme', 'system'); });

  report('渲染层无运行时报错', consoleErrors.length === 0, consoleErrors.join('；').slice(0, 400));
} catch (error) {
  failed++;
  console.error(`\n自检中断：${error?.stack ?? error}`);
} finally {
  try { ws?.close(); } catch { /* 已关闭 */ }
  proc.kill();
  await sleep(800);
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n结果：${passed} 项通过，${failed} 项失败`);
process.exit(failed ? 1 : 0);

