// 墨库 UI 级验证（CDP 驱动真实 Electron 渲染层，V19+ 单页工作台版）：
// 桥 / 三栏骨架 / 布局铁律 / 数据源面板 / 检索流程 / 图谱切换 / 通知中心 / 全局设置抽屉 / 三态主题 / console 零错误。
// 用法：node scripts/verify:ui（npm run verify:ui）；自动启动 electron（隔离 user-data-dir，结束优雅关闭）。
// 服务端级扫描/入库端到端另跑 scripts/v19-smoke.ts（本脚本不依赖 zg 是否就绪）。
// 纯 JS（.mjs 不走 strip-types）。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9223;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 隔离环境：kb 数据/文档根与家族数据根都指到临时目录，不碰真实账本（同 momemo verify 模式）
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'mokb-verify-'));
const kbDataDir = path.join(sandbox, 'kb');
const kbDocsRoot = path.join(kbDataDir, 'docs');
const home = path.join(sandbox, 'home');
const appData = path.join(sandbox, 'appdata');
await Promise.all([kbDocsRoot, home, appData].map(dir => fs.mkdir(dir, { recursive: true })));
await fs.writeFile(path.join(kbDocsRoot, '验证.md'), '# 墨库验证\n\n这是隔离验证用的文档正文，用于产生至少一个可扫描的数据源。\n');
await fs.writeFile(path.join(kbDataDir, 'kb-settings.json'), JSON.stringify({ sources: [{ name: '验证', root: kbDocsRoot, type: 'dir', ignores: [], enabled: true, prefix: '' }] }));
const electronEnv = {
  ...process.env, HOME: home, USERPROFILE: home, APPDATA: appData,
  MOKB_DATA_DIR: kbDataDir, MOKB_DOCS_ROOT: kbDocsRoot,
};

const proc = spawn(
  path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['out/main/index.js', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(sandbox, 'electron')}`],
  { cwd: APP_DIR, stdio: ['ignore', 'pipe', 'pipe'], env: electronEnv },
);
proc.stderr.on('data', d => {
  const text = String(d).trim();
  if (text && !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(text)) console.log(`  [electron-stderr] ${text}`);
});
proc.stdout.on('data', d => {
  const text = String(d).trim();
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
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(`页面异常: ${d.exception?.description ?? d.text ?? JSON.stringify(d).slice(0, 200)}`);
  }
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

  console.log('=== 墨库 UI 验证（CDP 真实渲染层 · V19 单页工作台） ===');

  // 1. 桥 + 三栏骨架（waitFor 探针必须返回完成条件——恒真值对象会在 Vue 挂载/设置加载前采样）
  report('preload 桥（window.mokb）', (await waitFor('Boolean(window.mokb)', 'preload 桥')) === true);
  const skeleton = await waitFor(`(() => {
    const cols = ['.col-left', '.col-center', '.col-right'].every(sel => Boolean(document.querySelector(sel)));
    const sources = document.querySelectorAll('.sources-panel .src-card').length;
    return cols && sources >= 1 ? { cols, sources } : null;
  })()`, '三栏骨架与数据源面板');
  report('三栏工作台骨架', skeleton.cols === true, `数据源卡 ${skeleton.sources} 张`);

  // 2. 布局铁律：页面/栏不滚动（滚动条只允许出现在各栏的内容滚动区内）
  const layout = await evaluate(`(() => {
    const page = document.documentElement;
    const areas = ['.layout', '.col-left', '.col-center', '.col-right'];
    const overflows = areas.map(sel => {
      const el = document.querySelector(sel);
      return el ? el.scrollHeight - el.clientHeight : -1;
    });
    const scrollables = [...document.querySelectorAll('*')].filter(el => {
      const s = getComputedStyle(el);
      return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
    });
    return { pageOverflow: page.scrollHeight - page.clientHeight, overflows, scrollableCount: scrollables.length };
  })()`);
  report('布局铁律：页面与三栏不滚动', layout.pageOverflow <= 1 && layout.overflows.every(v => v <= 1),
    `页面溢出 ${layout.pageOverflow}px，三栏 ${layout.overflows.join('/')}px`);

  // 3. 检索流程：输入 → Enter → 结果区渲染（命中行或诚实空态都算流程通）
  const typed = await evaluate(`(() => {
    const el = document.querySelector('.explore-top .n-input__input-el');
    if (!el) return false;
    el.value = '墨库验证';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  await waitFor(`Boolean(document.querySelector('.explore-body')) && (
    document.querySelectorAll('.explore-body .hit-row').length > 0
    || Boolean(document.querySelector('.explore-body .empty-note'))
  )`, '检索结果区渲染', 20000);
  const hitCount = await evaluate(`document.querySelectorAll('.explore-body .hit-row').length`);
  report('检索流程（输入 → 回车 → 结果区）', typed === true, hitCount > 0 ? `命中 ${hitCount} 行` : '诚实空态（隔离库无索引，流程通）');
  await evaluate(`(() => { const el = document.querySelector('.explore-top .n-input__input-el'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  // 3.5 预扫一次（2026-12-07 分片轨迹断言需要真实流水）：zg 不就绪时索引失败只留痕不阻塞扫描
  await evaluate(`window.mokb.scan(undefined, 'full')`);
  await evaluate(`window.dispatchEvent(new CustomEvent('mokb:data-changed'))`);

  // 4. 图谱视图切换（2026-12-07 tab 化：列表/图谱/时间线 NTabs）
  await evaluate(`[...document.querySelectorAll('.explore-top .n-tabs .n-tabs-tab')].find(t => t.textContent.trim() === '图谱')?.click()`);
  await waitFor(`document.querySelector('.explore-body .graph-wrap')?.getBoundingClientRect().height > 0`, '图谱视图出现');
  report('图谱视图切换', await evaluate(`Boolean(document.querySelector('.graph-canvas'))`));
  // 时间线 tab（2026-12-07 分片轨迹重做）：按扫描批次分组（组头=流水+规则）+ 类型筛选 + 展开/收起
  await evaluate(`[...document.querySelectorAll('.explore-top .n-tabs .n-tabs-tab')].find(t => t.textContent.trim() === '时间线')?.click()`);
  await waitFor(`document.querySelector('.explore-body .timeline-wrap')?.getBoundingClientRect().height > 0`, '时间线视图出现');
  report('时间线视图（扫描批次分组+分片规则随流水）', await evaluate(`document.querySelectorAll('.explore-body .scan-group').length > 0 && /分片规则/.test(document.querySelector('.explore-body .timeline-wrap')?.textContent ?? '')`));
  report('时间线类型筛选齐全（多开+收起全部交互）', await evaluate(`/移除/.test(document.querySelector('.explore-body .tl-toolbar')?.textContent ?? '') && /收起全部/.test(document.querySelector('.explore-body .tl-toolbar')?.textContent ?? '') && !/展开全部/.test(document.querySelector('.explore-body .tl-toolbar')?.textContent ?? '')`));
  await evaluate(`[...document.querySelectorAll('.explore-top .n-tabs .n-tabs-tab')].find(t => t.textContent.trim() === '列表')?.click()`);
  await sleep(300);

  // 5. 通知中心 popover
  await evaluate(`document.querySelector('.app-tabs [title="通知中心"]')?.click()`);
  await waitFor(`document.querySelector('.notice-panel') ? true : false`, '通知中心打开');
  report('通知中心渲染', true);
  await evaluate(`document.body.click()`);
  await sleep(400);

  // 6. 全局设置抽屉
  await evaluate(`[...document.querySelectorAll('.app-tabs .n-button')].find(b => b.textContent.includes('全局设置'))?.click()`);
  await waitFor(`document.querySelector('.n-drawer') ? true : false`, '全局设置抽屉打开');
  report('全局设置抽屉打开', true);
  await evaluate(`document.querySelector('.n-drawer .n-base-close')?.click()`);
  await waitFor(`!document.querySelector('.n-drawer') ? true : false`, '全局设置抽屉关闭');
  await sleep(400);

  // 7. 三态主题（NPopselect → 深色 → 持久化 → 回浅色）
  await evaluate(`document.querySelector('.app-tabs .theme-btn')?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '深色') ? true : false`, '主题菜单打开');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '深色')?.click()`);
  await waitFor(`document.documentElement.classList.contains('dark')`, '深色主题');
  report('三态主题（深色 + 持久化）', await evaluate(`localStorage.getItem('mokb-theme')`) === 'dark');
  await evaluate(`document.querySelector('.app-tabs .theme-btn')?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '浅色') ? true : false`, '主题菜单再次打开');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '浅色')?.click()`);
  await sleep(400);

  // 8. 布局铁律复核（抽屉/弹层都关干净后）
  const layoutAfter = await evaluate(`(() => {
    const areas = ['.layout', '.col-left', '.col-center', '.col-right'];
    return areas.map(sel => { const el = document.querySelector(sel); return el ? el.scrollHeight - el.clientHeight : -1; });
  })()`);
  report('布局铁律复核（弹层关闭后）', layoutAfter.every(v => v <= 1), `三栏 ${layoutAfter.join('/')}px`);

  // console 错误总检
  const realErrors = consoleErrors.filter(e => !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(e));
  report('全程无 renderer 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
} catch (e) {
  report('验证流程中断', false, e.message);
  failed++;
} finally {
  // 优雅关闭（Browser.close → app 正常退出 → zvec/sqlite 锁正常释放；强杀会留锁残留，momemo verify 实测踩坑）
  try { send('Browser.close').catch(() => {}); } catch { /* 已退出 */ }
  await sleep(1200);
  try { proc.kill(); } catch { /* 已退出 */ }
  await fs.rm(sandbox, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 结果：${passed} PASS / ${failed} FAIL ===`);
process.exit(failed > 0 ? 1 : 0);
