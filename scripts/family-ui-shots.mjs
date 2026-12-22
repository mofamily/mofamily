// 墨家族 · 真机 UI 截图（2026-12-10）
//
// 目的：功能测试不能只看断言——**把应用真的启动起来、把界面截下来**，作为"应用可用"的证据。
// 做法：逐产品启动真 Electron（--remote-debugging-port + 隔离数据目录）→ CDP 连渲染层 →
//       Page.captureScreenshot 存 PNG。交互断言仍由各产品自带的 verify-ui 负责。
//
// 隔离：每个产品一套临时 HOME/APPDATA/数据目录 —— 不碰生产数据、不写生产 registry。
// 产物：G:\15_mofamily\20261208\MiniMax Code\shots\<product>-<scene>.png
//
// 用法：node scripts/family-ui-shots.mjs [产品名...]   （不带参数 = 全跑）

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FAMILY = 'G:/15_mofamily';
const SHOTS = path.join(FAMILY, '20261208', 'MiniMax Code', 'shots');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 各产品的启动配方（照抄各自 verify-ui 的隔离参数）。 */
const PRODUCTS = {
  mokb: {
    port: 9401, main: 'out/main/index.js',
    env: (t) => ({
      HOME: t, USERPROFILE: t, APPDATA: t,
      MOKB_DATA_DIR: path.join(t, 'mokb'), MOKB_DOCS_ROOT: path.join(t, 'docs'),
    }),
  },
  momemo: {
    port: 9402, main: 'out/main/index.js',
    env: (t) => ({
      HOME: t, USERPROFILE: t, APPDATA: t,
      MOKB_DATA_DIR: path.join(t, 'mokb'), MOKB_DOCS_ROOT: path.join(t, 'docs'),
      MOMEMO_DATA_DIR: path.join(t, 'momemo'),
    }),
    // embedding 模型在生产 %APPDATA%\MoFamily\models\embed——隔离后必须把它复制过去，
    // 否则墨忆启动即报"embedding 冒烟失败"（语义检索不可用），界面进降级态。
    prepare: async (t) => {
      const src = path.join(process.env.APPDATA || '', 'MoFamily', 'models', 'embed');
      try {
        await fs.cp(src, path.join(t, 'MoFamily', 'models', 'embed'), { recursive: true });
      } catch { /* 模型不在本机 → 墨忆会如实降级，截图仍可拍 */ }
    },
  },
  molens: {
    port: 9403, main: 'out/main/index.js',
    env: (t) => ({
      MOLENS_DATA_DIR: path.join(t, 'molens'), MOLENS_BRIDGE_ASSERT: '1',
      MOFANG_DATA_DIR: path.join(t, 'no-mofang'), DSH_DATA_DIR: path.join(t, 'no-dsh'),
      APPDATA: path.join(t, 'appdata'), USERPROFILE: t, HOME: t,
    }),
  },
  mohub: {
    port: 9404, main: 'out/main/index.js',
    env: (t) => ({
      APPDATA: path.join(t, 'appdata'), LOCALAPPDATA: path.join(t, 'local'),
      MOHUB_SOURCE_ROOT: path.join(t, 'source'), MOHUB_DATA_DIR: path.join(t, 'appdata', 'MoFamily', 'mohub'),
      MOHUB_BRIDGE_ASSERT: '1',
    }),
    prepare: async (t) => {
      await fs.mkdir(path.join(t, 'source', '.workbuddy', 'memory'), { recursive: true });
      await fs.writeFile(path.join(t, 'source', '.workbuddy', 'MEMORY.md'), '# 演示记忆\n\n这是一段用于演示的记忆内容。\n');
    },
  },
  mochannel: {
    port: 9405, main: 'scripts/ui-harness/main.cjs',
    env: (t) => ({
      MOCHANNEL_VERIFY_USER_DATA: path.join(t, 'profile'),
      MOCHANNEL_VERIFY_RENDERER_DIR: path.join(FAMILY, 'mochannel', 'out', 'renderer'),
      MOCHANNEL_DATA_DIR: path.join(t, 'mochannel'),
    }),
  },
};

/** CDP 最小客户端：连上渲染层 → 执行表达式 → 截图。 */
async function withCdp(port, fn) {
  let target = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch { /* 还没起来 */ }
    await sleep(500);
  }
  if (!target) throw new Error('CDP 未发现页面目标（应用未启动或渲染层未加载）');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  });
  const send = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const mid = ++id;
    const timer = setTimeout(() => { pending.delete(mid); reject(new Error(`CDP 超时：${method}`)); }, timeoutMs);
    pending.set(mid, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result?.value;
  };
  const shot = async (file) => {
    // 截图可能因窗口尚未产帧而超时（家族 verify-ui 同一坑）：重试一次 + 加长超时。
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, 60000);
        await fs.writeFile(file, Buffer.from(res.data, 'base64'));
        return file;
      } catch (error) {
        lastError = error;
        await sleep(1500);
      }
    }
    throw lastError;
  };
  try {
    return await fn({ send, evaluate, shot });
  } finally {
    try { ws.close(); } catch { /* ignore */ }
  }
}

async function run(name) {
  const spec = PRODUCTS[name];
  const appDir = path.join(FAMILY, name);
  const mainPath = path.join(appDir, spec.main);
  try {
    await fs.access(mainPath);
  } catch {
    console.log(`  SKIP  ${name}：缺少 ${spec.main}（先 npm run build）`);
    return { name, ok: false, reason: '未构建' };
  }
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), `family-shot-${name}-`));
  if (spec.prepare) await spec.prepare(temp);
  const electron = path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe');
  const proc = spawn(electron, [
    spec.main, `--remote-debugging-port=${spec.port}`, `--user-data-dir=${path.join(temp, 'profile')}`,
  ], {
    cwd: appDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...spec.env(temp) },
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += String(d); });
  proc.stderr.on('data', d => { logs += String(d); });
  try {
    const result = await withCdp(spec.port, async ({ evaluate, shot }) => {
      await sleep(1200);
      const title = await evaluate('document.title');
      const bodyLen = await evaluate('document.body ? document.body.innerText.length : 0');
      const file = path.join(SHOTS, `${name}-main.png`);
      await shot(file);
      return { title, bodyLen, file };
    });
    console.log(`  PASS  ${name}：窗口标题「${result.title}」· 可见文本 ${result.bodyLen} 字 · 截图 ${path.basename(result.file)}`);
    return { name, ok: true, ...result };
  } catch (error) {
    console.log(`  FAIL  ${name}：${error.message}`);
    console.log('    ' + logs.split('\n').filter(l => l.trim() && !/GPU|cache|segment|Autofill|DevTools/i.test(l)).slice(0, 4).join('\n    '));
    return { name, ok: false, reason: error.message };
  } finally {
    try { proc.kill(); } catch { /* ignore */ }
    await sleep(300);
  }
}

await fs.mkdir(SHOTS, { recursive: true });
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(PRODUCTS);
console.log(`[family-shots] 截图输出目录：${SHOTS}`);
const results = [];
for (const name of names) {
  if (!PRODUCTS[name]) { console.log(`  未知产品 ${name}`); continue; }
  results.push(await run(name));
}
const okCount = results.filter(r => r.ok).length;
console.log(`\n[family-shots] 结果：${okCount}/${results.length} 个产品启动并截图成功`);
if (okCount < results.length) process.exitCode = 1;
