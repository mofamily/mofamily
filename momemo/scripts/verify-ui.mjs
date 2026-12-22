// 墨忆 UI 级验证（CDP 驱动真实 Electron 渲染层）：单页工作台全流程点检 + 布局铁律断言 + console 错误收集。
// 用法：node scripts/verify-ui.mjs（自动启动 electron --remote-debugging-port=9221，结束自动关闭）
// 通过标准：每个断言 PASS 且全程无 renderer console error / 未捕获异常。
// 布局铁律（2026-12-04 定案）：页面不滚动、栏不滚动、滚动条只属于卡片内容区（.pane-body 及其内部）。
// 纯 JS（.mjs 不走 strip-types）。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9221;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 隔离环境：墨库子进程的数据/文档根与家族数据根都指到临时目录，不碰真实账本
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-verify-'));
const kbDataDir = path.join(sandbox, 'kb');
const kbDocsRoot = path.join(kbDataDir, 'docs');
const home = path.join(sandbox, 'home');
const appData = path.join(sandbox, 'appdata');
await Promise.all([kbDocsRoot, path.join(home, '.workbuddy'), appData].map(dir => fs.mkdir(dir, { recursive: true })));
await fs.writeFile(path.join(home, '.workbuddy', 'MEMORY.md'), '# 授权模式\n\n授权模式使用 Bearer 令牌，配置方法详见项目文档。\n');
await fs.writeFile(path.join(kbDocsRoot, '验证.md'), '# 墨库认证验证\n\n嵌入页面已通过同源消息认证。\n');
await fs.writeFile(path.join(kbDataDir, 'kb-settings.json'), JSON.stringify({ sources: [{ name: '验证', root: kbDocsRoot, type: 'dir', ignores: [], enabled: true, prefix: '' }] }));
const modelSource = process.env.APPDATA ? path.join(process.env.APPDATA, 'MoFamily', 'models', 'embed') : '';
if (modelSource) await fs.cp(modelSource, path.join(appData, 'MoFamily', 'models', 'embed'), { recursive: true }).catch(() => {});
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
let childSessionId = '';
let childContextId = null;
let ws = null;
let msgId = 0;
const pending = new Map();

function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

async function evaluate(expression, sessionId, contextId) {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...(contextId ? { contextId } : {}) }, sessionId);
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(`页面异常: ${d.exception?.description ?? d.text ?? JSON.stringify(d).slice(0, 200)}`);
  }
  return res.result?.value;
}

async function waitFor(expression, label, timeoutMs = 15000, sessionId, contextId) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await evaluate(expression, sessionId, contextId);
    if (last) return last;
    await sleep(400);
  }
  throw new Error(`等待超时: ${label}（最后值 ${JSON.stringify(last)?.slice(0, 120)}）`);
}

/** 轮询直到文案匹配正则（note 区域会被多步骤复用，非空即返回会读到旧提示）。 */
async function waitForMatch(expression, re, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = String(await evaluate(expression) ?? '');
    if (re.test(last)) return last;
    await sleep(400);
  }
  throw new Error(`等待超时: ${label}（最后文案「${last.slice(0, 80)}」）`);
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
    } else if (msg.method === 'Runtime.executionContextCreated' && msg.sessionId === childSessionId && msg.params.context?.auxData?.isDefault) {
      childContextId = msg.params.context.id;
    } else if (msg.sessionId === childSessionId && msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(`iframe exception: ${msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text}`);
    } else if (msg.sessionId === childSessionId && msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(`iframe console.error: ${msg.params.args?.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300)}`);
    }
  };
  await send('Runtime.enable');

  console.log('=== 墨忆 UI 验证（CDP 真实渲染层 · 单页工作台） ===');

  // 1. 桥 + 单页骨架（等 Vue 挂载完成——桥就位时 DOM 可能还在渲染；
  //    waitFor 探针必须返回可判真的完成条件，不能返回恒真值对象，否则首轮采样即返回）
  report('preload 桥（window.momemo）', (await waitFor('Boolean(window.momemo)', 'preload 桥')) === true);
  const skeleton = await waitFor(`(() => {
    const cols = document.querySelectorAll('.workbench > .col').length;
    const panes = [...document.querySelectorAll('.workbench .pane')].map(p => p.dataset.pane).join(',');
    return cols === 3 && String(panes).split(',').length === 5 ? { cols, panes } : null;
  })()`, '三列工作台骨架挂载');
  report('三列工作台骨架（五张卡）', skeleton.cols === 3 && String(skeleton.panes).split(',').length === 5,
    `栏 ${skeleton.cols} · 卡片 ${skeleton.panes}`);

  // 2. 布局铁律：页面/栏不滚动，滚动条只在卡片内容区
  const layout = await evaluate(`(() => {
    const body = document.querySelector('.app-body');
    const cols = [...document.querySelectorAll('.workbench > .col')];
    const scrollables = [...document.querySelectorAll('*')].filter(el => {
      const s = getComputedStyle(el);
      return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1;
    });
    const allInCards = scrollables.every(el => el.classList.contains('pane-body') || Boolean(el.closest('.pane-body')));
    const rects = cols.map(c => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), w: Math.round(r.width) }; });
    const aligned = rects.length === 3 && rects.every((r, i) => i === 0 || rects[i - 1].x + rects[i - 1].w <= r.x);
    return {
      pageOverflow: body.scrollHeight - body.clientHeight,
      colOverflows: cols.map(c => c.scrollHeight - c.clientHeight),
      scrollableCount: scrollables.length,
      allInCards,
      aligned,
    };
  })()`);
  report('布局铁律：页面不滚动', layout.pageOverflow <= 1, `纵向溢出 ${layout.pageOverflow}px`);
  report('布局铁律：栏不滚动', layout.colOverflows.every(v => v <= 1), `各栏溢出 ${layout.colOverflows.join('/')}px`);
  report('布局铁律：滚动条只在卡片内容区', layout.allInCards,
    layout.scrollableCount > 0 ? `滚动元素 ${layout.scrollableCount} 个，全部在卡片内容区` : '当前数据集无内容溢出（合法）');
  report('布局铁律：三栏并排不重叠', layout.aligned);

  // 3. 采集：源行渲染 → 点击采集 → 结果提示
  const srcRows = await waitFor(`document.querySelectorAll('.collect-pane .src-row').length`, '采集源行渲染');
  report('数据源行渲染', srcRows >= 4, `${srcRows} 个源`);
  await evaluate(`document.querySelector('.collect-pane .pane-head .n-button--primary-type')?.click()`);
  const collectNote = await waitFor(
    `document.querySelector('.collect-pane .ok')?.textContent ?? document.querySelector('.collect-pane .error')?.textContent ?? ''`,
    '采集结果提示');
  report('采集按钮流程', /采集 \d+ 条/.test(String(collectNote)), String(collectNote).slice(0, 60));

  // 4. 源开关（切源落盘，切回恢复）+ 自动采集设置（切换落盘，切回恢复）
  const swBefore = await evaluate(`document.querySelector('.collect-pane .src-row .n-switch')?.classList.contains('n-switch--active') ?? null`);
  await evaluate(`document.querySelector('.collect-pane .src-row .n-switch')?.click()`);
  const srcNote = await waitForMatch(`document.querySelector('.collect-pane .ok')?.textContent ?? ''`, /源开关已保存/, '源开关保存提示');
  report('源开关（切源落盘，下轮生效）', /源开关已保存/.test(String(srcNote)) && swBefore !== null, String(srcNote).slice(0, 40));
  await evaluate(`document.querySelector('.collect-pane .src-row .n-switch')?.click()`); // 恢复原值
  await sleep(600);
  const before = await evaluate(`document.querySelector('.collect-pane input[data-setting="auto"]')?.checked ?? null`);
  await evaluate(`document.querySelector('.collect-pane input[data-setting="auto"]')?.click()`);
  const setNote = await waitForMatch(`document.querySelector('.collect-pane .ok')?.textContent ?? ''`, /设置已保存/, '设置保存提示');
  report('采集设置（自动采集切换+落盘）', /设置已保存/.test(String(setNote)) && before !== null, String(setNote).slice(0, 44));
  await evaluate(`document.querySelector('.collect-pane input[data-setting="auto"]')?.click()`); // 恢复原值
  await sleep(600);

  // 5. 库况卡指标渲染
  const metricText = await waitFor(`document.querySelector('.metrics-pane .metric-grid')?.innerText ?? ''`, '库况指标渲染');
  report('库况卡指标（总数/待索引/待仲裁/归档）', /记忆总数/.test(String(metricText)) && /归档/.test(String(metricText)));

  // 6. 记忆条目：勾选导出 → 记忆包视图
  await evaluate(`(() => { const cb = document.querySelector('.browser-pane .entry-grid .n-checkbox'); cb?.click(); return Boolean(cb); })()`);
  await waitFor(`document.querySelector('.browser-pane [data-action="export"]')?.disabled === false ? true : false`, '导出按钮激活');
  await evaluate(`document.querySelector('.browser-pane [data-action="export"]')?.click()`);
  const exportNote = await waitForMatch(
    `(document.querySelector('.browser-pane .ok')?.textContent ?? '') + ' || ' + (document.querySelector('.browser-pane .error')?.textContent ?? '')`,
    /已导出 \d+ 条/, '导出结果', 20000);
  await sleep(600);
  await evaluate(`[...document.querySelectorAll('.browser-pane .n-tabs-tab')].find(b => b.textContent.includes('记忆包'))?.click()`);
  await sleep(300);
  const exportCount = await evaluate(`document.querySelectorAll('.browser-pane .pack-grid .item-card').length`);
  report('勾选导出记忆包', /已导出 \d+ 条/.test(String(exportNote)), `导出列表 ${exportCount} 个包`);

  // 7. 记忆层级子视图：节点渲染 + 条目详情
  await evaluate(`[...document.querySelectorAll('.browser-pane .n-tabs-tab')].find(b => b.textContent.includes('记忆层级'))?.click()`);
  await waitFor(`document.querySelector('.browser-pane .tree-page') ? true : false`, '层级视图出现');
  const nodeCount = await evaluate(`document.querySelectorAll('.browser-pane .tree-page .node.sw').length`);
  const detailReady = await evaluate(`(() => { const li = document.querySelector('.browser-pane .tree-page .node.pj ul li.entry'); li?.click(); return Boolean(li); })()`);
  await waitFor(`document.querySelector('.browser-pane .tree-page .detail') ? true : false`, '记忆详情面板');
  report('记忆层级：软件分组 + 条目详情', nodeCount > 0 && detailReady, `软件分组 ${nodeCount} 个`);

  // 8. 检索：标量模式
  await evaluate(`document.querySelector('.search-pane [data-action="search"]')?.click()`);
  const scalarRows = await waitFor(`document.querySelectorAll('.search-pane .results .entry').length`, '标量检索结果');
  report('检索卡标量模式', scalarRows > 0, `命中 ${scalarRows} 行`);

  // 9. 检索：语义模式（输入查询 → 点语义检索 → 相关度标签）
  await evaluate(`document.querySelector('.search-pane [data-mode="semantic"]')?.click()`);
  await evaluate(`(() => { const el = document.querySelector('.search-pane .n-input__input-el'); el.value = '授权模式怎么配置'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await evaluate(`document.querySelector('.search-pane [data-action="search"]')?.click()`);
  const semanticRows = await waitFor(`document.querySelectorAll('.search-pane .results .entry').length`, '语义检索结果', 30000);
  const hasScore = await evaluate(`document.querySelector('.search-pane .score-tag')?.textContent ?? ''`);
  report('检索卡语义模式（相关度展示）', semanticRows > 0 && /%/.test(String(hasScore)), `${semanticRows} 行，相关度「${String(hasScore).trim()}」`);

  // 10. 三态主题：DOM 与主进程 nativeTheme 同步（主题切换是 NPopselect——先点开菜单再选选项；
  //     naive-ui 选项 DOM 是 .n-base-select-option，挂在 .n-popselect-menu 下）
  await evaluate(`document.querySelector('.theme-switch .n-button')?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '深色') ? true : false`, '主题菜单打开');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '深色')?.click()`);
  await waitFor(`document.querySelector('.app-shell')?.classList.contains('dark')`, '深色主题');
  const nativeDark = await evaluate('window.momemo.themeGet()');
  report('三态主题（渲染层 + nativeTheme）', nativeDark === 'dark');
  await evaluate(`document.querySelector('.theme-switch .n-button')?.click()`);
  await waitFor(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].some(o => o.textContent.trim() === '浅色') ? true : false`, '主题菜单再次打开');
  await evaluate(`[...document.querySelectorAll('.n-popselect-menu .n-base-select-option')].find(o => o.textContent.trim() === '浅色')?.click()`);
  await sleep(400);

  // 11. MCP 诊断弹窗（只读扫描）
  await evaluate(`document.querySelector('.integrate-pane [data-int="mcp"]')?.click()`);
  await waitFor(`document.querySelector('.mcp-modal .mcp-view') ? true : false`, 'MCP 弹窗出现');
  report('MCP 接入诊断弹窗', await evaluate(`Boolean(document.querySelector('.mcp-modal .mcp-view'))`));
  await evaluate(`document.querySelector('.mcp-modal .n-base-close')?.click()`);
  await waitFor(`!document.querySelector('.mcp-modal') ? true : false`, 'MCP 弹窗关闭');
  await sleep(400);

  // 12. 知识库弹窗：干净 iframe URL + postMessage 鉴权 + 子页面真实 API
  await evaluate(`document.querySelector('.integrate-pane [data-int="kb"]')?.click()`);
  await waitFor(`document.querySelector('.kb-modal .kb-view') ? true : false`, '墨库弹窗出现');
  const kbSrc = await waitFor(
    `document.querySelector('.kb-modal iframe.kb-frame')?.getAttribute('src') ?? ''`,
    '墨库 iframe（service 就绪后注入）', 40000);
  report('知识库 URL 不含令牌', /^http:\/\/127\.0\.0\.1:\d+\/$/.test(String(kbSrc)) && !String(kbSrc).includes('token='), String(kbSrc));
  await send('Target.setDiscoverTargets', { discover: true });
  let frameTarget;
  for (let i = 0; i < 60; i++) {
    const { targetInfos } = await send('Target.getTargets');
    frameTarget = targetInfos.find(t => t.type === 'iframe' && String(t.url).startsWith(String(kbSrc)));
    if (frameTarget) break;
    await sleep(400);
  }
  if (!frameTarget) throw new Error('墨库 iframe target 未出现');
  const { sessionId } = await send('Target.attachToTarget', { targetId: frameTarget.targetId, flatten: true });
  childSessionId = sessionId;
  await send('Runtime.enable', {}, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  const kbToken = (await fs.readFile(path.join(kbDataDir, 'token'), 'utf8')).trim();
  const kbSettingsResponse = await fetch(new URL('/api/settings-get', frameTarget.url), { headers: { Authorization: `Bearer ${kbToken}` } });
  const kbSettingsBody = await kbSettingsResponse.json();
  console.log(`  [verify] 墨库设置接口 HTTP ${kbSettingsResponse.status}，数据源 ${kbSettingsBody?.payload?.sources?.length ?? '未知'}`);
  for (let i = 0; i < 30 && !childContextId; i++) await sleep(100);
  if (!childContextId) throw new Error(`墨库子页面执行上下文未创建：${frameTarget.url}`);
  await waitFor(`document.readyState === 'complete'`, '墨库子页面加载', 20000, sessionId, childContextId);
  const kbSourceCards = await waitFor(`document.querySelectorAll('.src-card').length`, '墨库数据源卡片加载', 10000, sessionId, childContextId);
  const kbText = await evaluate('document.body.innerText', sessionId, childContextId);
  report('墨库 iframe postMessage 鉴权', kbSourceCards > 0, `${kbSourceCards} 张数据源卡：${String(kbText).slice(0, 100)}`);
  await send('Target.detachFromTarget', { sessionId });

  // console 错误总检
  const realErrors = consoleErrors.filter(e => !/GPU|cache|disk_cache|gpu_disk_cache|segment\.cc|Autofill|DevTools/i.test(e));
  report('全程无 renderer 错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
} catch (e) {
  report('验证流程中断', false, e.message);
  failed++;
} finally {
  // 优雅关闭（CDP Browser.close → app 正常退出 → zvec 正常释放锁）；
  // 直接 proc.kill 强杀会留下 zvec 锁残留，导致下一次启动打开集合失败（本轮实测踩坑）。
  // 注意 send 不能 await 挂起——Browser.close 后连接即断，response 永不返回。
  try { send('Browser.close').catch(() => {}); } catch { /* 已退出 */ }
  await sleep(1200);
  try { proc.kill(); } catch { /* 已退出 */ }
  await fs.rm(sandbox, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 结果：${passed} PASS / ${failed} FAIL ===`);
process.exit(failed > 0 ? 1 : 0);
