// 隔离数据验证会话分组、记忆/技能页面、弹窗和滚动，不执行真实派发。
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9337;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-ui-'));
const source = path.join(temp, 'source');
const appData = path.join(temp, 'appdata');
const userData = path.join(temp, 'electron');

await fs.mkdir(path.join(source, '.workbuddy', 'memory'), { recursive: true });
await fs.mkdir(path.join(source, '.qoder', 'projects', 'G-demo'), { recursive: true });
const SQL = await initSqlJs();
const db = new SQL.Database();
db.run(`CREATE TABLE sessions (id TEXT, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, last_activity_at INTEGER, model TEXT, deleted_at INTEGER, updated_at INTEGER, created_at INTEGER)`);
const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)');
for (let index = 0; index < 8; index++) insert.run([`wb-${index}`, 'G:\\demo', `原始标题 ${index}`, `演示会话 ${index}`, 'active', Date.now() - index * 60000, 'demo', Date.now(), Date.now()]);
insert.free();
await fs.writeFile(path.join(source, '.workbuddy', 'workbuddy.db'), Buffer.from(db.export()));
db.close();
// 单段超长正文（不换行）：WorkBuddy 适配器按行/段落拆条目，换行重复会被拆成 N 个短条目，
// 每条都不足以撑出 pre 内部滚动——夹具必须保证至少一个条目正文超过 220px。
await fs.writeFile(path.join(source, '.workbuddy', 'MEMORY.md'), `# 演示记忆\n\n${'这是一段用于验证长记忆正文内部滚动的内容，不能撑破页面。'.repeat(120)}\n`);
await fs.mkdir(path.join(source, '.workbuddy', 'skills', 'demo-skill'), { recursive: true });
await fs.writeFile(path.join(source, '.workbuddy', 'skills', 'demo-skill', 'SKILL.md'), '# demo-skill\n演示技能');
await fs.writeFile(path.join(source, '.qoder', 'projects', 'G-demo', '11111111-1111-4111-8111-111111111111.jsonl'), `${JSON.stringify({ type: 'custom-title', customTitle: 'Qoder 演示会话', timestamp: new Date().toISOString(), cwd: 'G:\\demo' })}\n`);

const proc = spawn(path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe'), [
  path.join(APP_DIR, 'out', 'main', 'index.js'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`,
], {
  cwd: APP_DIR,
  env: { ...process.env, APPDATA: appData, LOCALAPPDATA: path.join(temp, 'local'), MOHUB_SOURCE_ROOT: source, MOHUB_DATA_DIR: path.join(appData, 'MoFamily', 'mohub'), MOHUB_BRIDGE_ASSERT: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
proc.stdout.on('data', chunk => { logs += chunk; });
proc.stderr.on('data', chunk => { logs += chunk; });

let ws;
let messageId = 0;
const pending = new Map();
const rendererErrors = [];
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    // CDP 命令必须带超时：一次挂死的 evaluate 会让整个验证静默挂住（2026-12-07 实测卡点）
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP 命令超时（20s）：${method} ${JSON.stringify(params).slice(0, 120)}`));
    }, 20_000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
  return response.result?.value;
}
/** 截图只是留证不是断言：窗口合成器不产帧时（远程会话/锁屏）captureScreenshot 会挂——
 * 失败降级跳过，验证断言照跑，如实说明（2026-12-07 实测坑）。 */
async function screenshotTo(file) {
  try {
    await send('Page.bringToFront').catch(() => {});
    await sleep(200);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(file, Buffer.from(shot.data, 'base64'));
    console.log(`截图：${file}`);
  } catch (error) {
    console.log(`截图跳过（${error.message}）`);
  }
}
async function waitFor(expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await sleep(250);
  }
  throw new Error(`等待超时：${expression.slice(0, 100)}`);
}
async function clickText(selector, text) {
  return evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.textContent.trim().includes(${JSON.stringify(text)})); if (!el) return false; el.click(); return true; })()`);
}
let passed = 0;
let failed = 0;
function report(name, ok, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}
async function layoutState() {
  return evaluate(`(() => {
    const pane = document.querySelector('.center-column .pane:not([style*="display: none"])');
    const scroll = pane?.querySelector('.pane-scroll, .list-scroll');
    const workbench = document.querySelector('.workbench');
    return {
      bodyOverflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      bodyOverflowY: document.documentElement.scrollHeight > document.documentElement.clientHeight,
      workbenchOverflow: workbench ? getComputedStyle(workbench).overflow : '',
      paneBottom: pane?.getBoundingClientRect().bottom,
      scrollBottom: scroll?.getBoundingClientRect().bottom,
      scrollHeight: scroll?.scrollHeight,
      scrollClientHeight: scroll?.clientHeight,
      scrollOverflowY: scroll ? getComputedStyle(scroll).overflowY : '',
    };
  })()`);
}

try {
  let page;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      page = targets.find(target => target.type === 'page');
      if (page?.webSocketDebuggerUrl) break;
    } catch { /* 等待 Electron 启动 */ }
    await sleep(500);
  }
  if (!page?.webSocketDebuggerUrl) throw new Error('CDP 未就绪');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => {
    const message = JSON.parse(String(event.data));
    if (message.id && pending.has(message.id)) {
      const task = pending.get(message.id);
      pending.delete(message.id);
      task.resolve(message.result ?? message);
    } else if (message.method === 'Runtime.exceptionThrown') {
      rendererErrors.push(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text);
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      rendererErrors.push(message.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
    }
  };
  await send('Runtime.enable');
  console.log('=== 墨枢隔离 UI 验证 ===');
  await waitFor('Boolean(window.mohub)');
  report('preload 桥', true);
  await waitFor(`document.querySelectorAll('.source-group').length === 3 && !document.querySelector('.source-group .session-row')`);
  report('默认仅展示三个来源分组', await evaluate(`[...document.querySelectorAll('.group-head')].every(node => node.getAttribute('aria-expanded') === 'false')`));
  await evaluate(`document.querySelector('[data-source="workbuddy"]')?.click()`).catch(() => {});
  await evaluate(`document.querySelectorAll('.group-head')[0].click()`);
  await waitFor(`document.querySelectorAll('.source-group')[0].querySelectorAll('.session-row').length === 5`);
  report('来源展开后先展示五条', await evaluate(`document.querySelectorAll('.source-group')[0].querySelectorAll('.session-row').length === 5`));
  await clickText('.more-button', '展开其余');
  report('其余会话可展开', await evaluate(`document.querySelectorAll('.source-group')[0].querySelectorAll('.session-row').length === 8`));
  await evaluate(`document.querySelectorAll('.source-group')[0].querySelectorAll('.session-row')[0].click()`);
  report('会话详情可展开', await evaluate(`document.querySelectorAll('.source-group')[0].querySelectorAll('.row-detail').length === 1`));
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await screenshotTo(path.join(temp, 'mohub-sessions.png'));

  // 左栏导航（V9 重构后类名是 rail-nav；旧 .page-tabs 选择器会让导航静默失败、
  // 后续断言全部在 display:none 的隐藏面板上"假通过"——只有布局测量会露馅）
  if (!await clickText('.rail-nav button', '记忆与技能')) throw new Error('左栏导航失败：找不到「记忆与技能」按钮');
  await waitFor(`document.querySelector('.memory-panel')?.getBoundingClientRect().height > 0`);
  await waitFor(`document.querySelector('.memory-panel .item-card') && !document.querySelector('.memory-panel .n-spin-container')`);
  report('记忆技能为中栏页面且无弹窗', await evaluate(`document.querySelector('.memory-panel') && !document.querySelector('.n-modal-container')`));
  const preOpen = await evaluate(`document.querySelector('.memory-panel .detail pre') !== null`);
  report('长记忆默认仅展示摘要', !preOpen);
  // 逐条展开直到找到正文超高的条目（fixture 可能拆出多条，首条不一定是长正文）
  const itemCount = await evaluate(`document.querySelectorAll('.memory-panel .item-head').length`);
  let memoryScroll = false;
  for (let index = 0; index < itemCount && !memoryScroll; index++) {
    await evaluate(`document.querySelectorAll('.memory-panel .item-head')[${index}]?.click()`);
    // 展开后等布局稳定再测（实测 150ms 时 pre 可能还是 0×0，400ms 后才有真实尺寸）
    for (let wait = 0; wait < 4 && !memoryScroll; wait++) {
      await sleep(150);
      memoryScroll = await evaluate(`(() => { const pre = document.querySelector('.memory-panel .detail pre'); return Boolean(pre && pre.scrollHeight > pre.clientHeight && getComputedStyle(pre).overflowY === 'auto'); })()`);
    }
    if (!memoryScroll) await evaluate(`document.querySelectorAll('.memory-panel .item-head')[${index}]?.click()`);
    await sleep(120);
  }
  report('展开后的长记忆独立滚动', memoryScroll);
  await clickText('.memory-panel .tabs button', '技能');
  await waitFor(`document.querySelectorAll('.memory-panel .skill-head').length > 0`);
  await clickText('.memory-panel .panel-toolbar button', '安装技能');
  await waitFor(`document.querySelector('.n-modal-container')`);
  report('仅安装操作打开弹窗', await evaluate(`document.querySelector('.n-modal-container')?.innerText.includes('安装技能')`));
  await clickText('.n-modal-container button', '取消');
  await waitFor(`(() => { const modal = document.querySelector('.n-modal-container'); return !modal || getComputedStyle(modal).display === 'none' || modal.getBoundingClientRect().width === 0; })()`);

  for (const [width, height] of [[1440, 900], [1160, 720], [900, 640]]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await waitFor(`window.innerWidth === ${width} && window.innerHeight === ${height}`);
    await sleep(150);
    const state = await layoutState();
    report(`${width}x${height} 页面无整体溢出`, !state.bodyOverflowX && !state.bodyOverflowY, JSON.stringify(state));
    report(`${width}x${height} 列表限在面板内`, state.scrollBottom <= state.paneBottom + 1 && state.scrollOverflowY === 'auto');
  }
  await screenshotTo(path.join(temp, 'mohub-ui.png'));
  report('全程无 renderer 错误', rendererErrors.length === 0, rendererErrors.slice(0, 3).join(' | '));
} catch (error) {
  report('验证中断', false, error.message);
  failed++;
} finally {
  if (ws) ws.close();
  proc.kill();
  await sleep(500);
  console.log(`临时数据：${temp}`);
  if (failed) console.log(logs.slice(-4000));
}

console.log(`\n=== 结果：${passed} PASS / ${failed} FAIL ===`);
process.exit(failed ? 1 : 0);
