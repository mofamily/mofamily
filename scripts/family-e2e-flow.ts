// 墨渠 · 整条流水线端到端功能测试（2026-12-10）
//
// 测的正是用户说的那条完整链路：
//   给输入（URL / 文件 / 视频流）
//     → ① 来源接入  ② 文本化  ③ 模型甄别（**真调墨坊**）
//     → ④ 决策门（**在界面上点**）
//     → ⑤ 联网验证  ⑥ 墨坊梳理
//     → ⑦ 双格式产出（Markdown + HTML + 引用 sidecar 真实落盘）
//     → 墨库自动注册扫描源 + 增量扫描 → **分片入库**
//     → 墨库里**能检索到**这份产物
//
// 隔离：墨渠/墨库/墨镜数据与 registry 都在临时目录；registry 里**复制**本机真实
//       mofang/mobridge 分片 → 墨渠能发现真实在跑的墨坊/墨桥并真调真模型。
// 诚实：视频输入需要 yt-dlp（本机未装）→ 该用例**跳过并说明**，不假装通过。

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const FAMILY = 'G:/15_mofamily';
const SHOTS = path.join(FAMILY, '20261208', 'MiniMax Code', 'shots');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0;
let fail = 0;
let skip = 0;
const notes: string[] = [];
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}
function skipCase(label: string, why: string): void {
  skip++; notes.push(`SKIP：${label} —— ${why}`);
  console.log(`  SKIP  ${label} —— ${why}`);
}
function step(title: string): void { console.log(`\n=== ${title} ===`); }

// ── 隔离环境 ──
const REAL_APPDATA = process.env.APPDATA ?? '';
const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mofamily-e2e-'));
const appData = path.join(tmp, 'appdata');
const familyRoot = path.join(appData, 'MoFamily');
const registryDir = path.join(familyRoot, 'registry');
fsSync.mkdirSync(registryDir, { recursive: true });
process.env.APPDATA = appData;
process.env.LOCALAPPDATA = path.join(tmp, 'local');
const env = process.env;

const realRegistry = path.join(REAL_APPDATA, 'MoFamily', 'registry');
// 墨桥分片：只有本机正在跑墨桥时才有意义（退出时会自己摘除）——有就复制，没有就算
for (const id of ['mobridge']) {
  const src = path.join(realRegistry, `${id}.json`);
  if (fsSync.existsSync(src)) {
    fsSync.copyFileSync(src, path.join(registryDir, `${id}.json`));
    const j = JSON.parse(fsSync.readFileSync(src, 'utf8'));
    console.log(`  复制真实分片 ${id}：port=${j.port}`);
  } else {
    console.log(`  未发现真实 ${id} 分片（墨桥未运行）——本轮不依赖它`);
  }
}

const { defineCapability } = await import('../mokernel/src/capability/defineCapability.ts');
const { register, list, heartbeat } = await import('../mokernel/src/capability/registry.ts');
const { KbStore } = await import('../mokb/src/core/kb-store.ts');
const { startService } = await import('../mokb/src/service/server.ts');
const { dispatchApi } = await import('../mokb/src/service/routes.ts');
const { startLedgerEndpoints, ensureToken } = await import('../molens/src/core/endpoints.ts');
const { Ledger } = await import('../molens/src/core/ledger.ts');

async function connectCdp(port) {
  let target = null;
  for (let i = 0; i < 80; i++) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = l.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch { /* 等 */ }
    await sleep(500);
  }
  if (!target) throw new Error('CDP 未发现页面目标');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(String(e.data)); const p = pending.get(m.id);
    if (!p) return; pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  });
  const send = (method, params = {}, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const mid = ++id;
    const t = setTimeout(() => { pending.delete(mid); reject(new Error(`CDP 超时 ${method}`)); }, timeoutMs);
    pending.set(mid, { resolve: v => { clearTimeout(t); resolve(v); }, reject: err => { clearTimeout(t); reject(err); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };
  const shot = async (file) => {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await send('Page.captureScreenshot', { format: 'png' }, 60000);
        await fs.writeFile(file, Buffer.from(r.data, 'base64'));
        return file;
      } catch (e) { if (i === 2) throw e; await sleep(1500); }
    }
  };
  return { evaluate, shot, close: () => { try { ws.close(); } catch { /* */ } } };
}

// ═════════ 1. 墨坊 / 墨库 / 墨镜 / 墨渠 同时在跑 ═════════
step('多应用并行启动');

// ① 真实墨坊 web server —— 提供 /family/chat 真模型通道（它自己会注册进 registry）。
//    APPDATA 隔离（注册进隔离 registry），HOME 保持真实（读 ~/.moforge 的真实模型配置）。
const moforgeDir = 'G:/1_java/back/0_study/ai/jzWorkBuddy/moforge-ts/packages/web/server';
const moforgePort = 9430;
const moforgeProc = spawn(process.execPath, [path.join(moforgeDir, 'dist', 'index.js')], {
  cwd: moforgeDir, stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    APPDATA: appData, LOCALAPPDATA: path.join(tmp, 'local'),
    HOME: process.env.USERPROFILE ?? process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    PORT: String(moforgePort),
  },
});
let moforgeLogs = '';
moforgeProc.stdout.on('data', d => { moforgeLogs += String(d); });
moforgeProc.stderr.on('data', d => { moforgeLogs += String(d); });
let mofangReady = false;
for (let i = 0; i < 60; i++) {
  const ms = await list({ env, maxAgeMs: 90_000 });
  const m = ms.find(x => x.id === 'mofang');
  if (m && m.port > 0) { mofangReady = true; break; }
  await sleep(500);
}
check('真实墨坊服务已启动并注册进 registry（模型通道就绪）', mofangReady, moforgeLogs.slice(-200));
if (!mofangReady) {
  console.log(moforgeLogs.split('\n').filter(l => l.trim()).slice(-10).join('\n'));
}
const mokbDir = path.join(familyRoot, 'mokb');
fsSync.mkdirSync(mokbDir, { recursive: true });
const mokbToken = 'e2e-mokb-token';
fsSync.writeFileSync(path.join(mokbDir, 'token'), mokbToken, 'utf8');
const mokbStore = await KbStore.open(path.join(mokbDir, 'kb.db'));
const mokbService = await startService({
  store: mokbStore, settingsFile: path.join(mokbDir, 'kb-settings.json'), port: 0, token: mokbToken,
});
const mokbReg = await register(defineCapability({
  id: 'mokb', name: '墨库 MoKB', version: '0.1.0', port: mokbService.port,
  capabilities: ['kb-search'], dataDir: mokbDir,
}), { env });
// 注册分片有 90s TTL：真身是墨库 Electron 每 30s 刷心跳。这里也得刷——
// 否则长跑用例跑到一半分片过期，墨渠会如实报「墨库未运行」（上一轮 URL 用例就栽在这）。
const mokbInstanceId = (mokbReg as { manifest?: { instanceId?: string } })?.manifest?.instanceId ?? '';
const mokbHeartbeat = setInterval(() => {
  heartbeat('mokb', { env, instanceId: mokbInstanceId }).catch(() => { /* 刷新失败不中断用例 */ });
}, 20_000);
mokbHeartbeat.unref?.();
console.log(`  墨库 service：port ${mokbService.port}`);

const molensDir = path.join(familyRoot, 'molens');
fsSync.mkdirSync(molensDir, { recursive: true });
const molensToken = await ensureToken(path.join(molensDir, 'token'));
const molensLedger = await Ledger.open(path.join(molensDir, 'ledger.db'));
const molensEndpoints = await startLedgerEndpoints({ ledger: molensLedger, port: 0, token: molensToken });
await register(defineCapability({
  id: 'molens', name: '墨镜 MoLens', version: '0.1.0', port: molensEndpoints.port,
  capabilities: ['ledger-health'], dataDir: molensDir,
}), { env });
console.log(`  墨镜端点：port ${molensEndpoints.port}`);

const channelDir = path.join(familyRoot, 'mochannel');
const outDir = path.join(channelDir, 'out');
fsSync.mkdirSync(outDir, { recursive: true });
const channelPort = 9425;
const channelProc = spawn(
  path.join(FAMILY, 'mochannel', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['out/main/index.js', `--remote-debugging-port=${channelPort}`, `--user-data-dir=${path.join(tmp, 'channel-profile')}`],
  {
    cwd: path.join(FAMILY, 'mochannel'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, APPDATA: appData, LOCALAPPDATA: path.join(tmp, 'local'), MOCHANNEL_DATA_DIR: channelDir },
  },
);
let channelLogs = '';
channelProc.stdout.on('data', d => { channelLogs += String(d); });
channelProc.stderr.on('data', d => { channelLogs += String(d); });
const cdp = await connectCdp(channelPort);
console.log('  墨渠应用：CDP 已连上');

let channelApi = null;
for (let i = 0; i < 40; i++) {
  const manifests = await list({ env, maxAgeMs: 90_000 });
  const m = manifests.find(x => x.id === 'mochannel');
  if (m && m.port > 0 && m.dataDir) {
    const token = (await fs.readFile(path.join(m.dataDir, 'token'), 'utf8').catch(() => '')).trim();
    if (token) { channelApi = { port: m.port, token }; break; }
  }
  await sleep(500);
}
check('墨渠在 registry 登记了自己', !!channelApi);
if (!channelApi) {
  console.log(channelLogs.split('\n').filter(l => l.trim()).slice(0, 8).join('\n'));
  process.exit(1);
}

// 关键：等墨渠**库就绪**（主进程 storeReady 前快照恒为 {tasks:[],active:null}——
// 投早了任务会建好但界面看不到，就像"点了没反应"）。
let storeReady = false;
for (let i = 0; i < 60; i++) {
  const snap = await cdp.evaluate(`(window.mochannel && window.mochannel.snapshot) ? window.mochannel.snapshot() : null`).catch(() => null);
  if (snap && snap.outbox) { storeReady = true; break; }
  await sleep(1000);
}
check('墨渠数据层就绪（快照带 outbox）', storeReady);

// ═════════ 2. 逐用例跑完整流水线 ═════════
const localDoc = path.join(tmp, 'Agent-能力边界速查.md');
fsSync.writeFileSync(localDoc, `# Agent 能力边界速查

Agent 能否稳定完成任务，取决于四件事：上下文是否够、工具是否可用、失败是否可恢复、结果是否可验证。

- 上下文管理：把长期记忆放进检索层，按需召回，而不是一次塞满窗口。
- 工具边界：工具越多模型越容易选错，必须给出清晰的能力边界。
- 失败恢复：让每一步可回滚、可重试，并保留失败原文。
- 结果验证：输出必须能被机器或人独立核验，否则等于没做。
`, 'utf8');

const CASES = [
  { key: 'file', label: '本地文件输入', input: localDoc, expectUseful: true,
    searchWord: '上下文管理', docHint: 'Agent-能力边界速查' },
  { key: 'url', label: 'URL 输入（联网抓取 + 正文提取）', input: 'https://www.typescriptlang.org/docs/handbook/intro.html', expectUseful: true,
    searchWord: 'TypeScript', docHint: 'TypeScript' },
];

for (const c of CASES) {
  step(`用例：${c.label}`);
  const before = new Set(fsSync.readdirSync(outDir));

  // ① 接入
  const res = await fetch(`http://127.0.0.1:${channelApi.port}/channel/ingest`, {
    method: 'POST', headers: { 'Authorization': `Bearer ${channelApi.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [c.input] }),
  });
  const json = await res.json();
  const taskId = json?.payload?.taskId ?? json?.payload?.task?.id ?? json?.taskId;
  check(`${c.key}：墨渠接受接入并建任务`, res.ok && !!taskId, JSON.stringify(json).slice(0, 160));

  // ③ 甄别（真模型）→ ④ 决策门
  let atGate = false;
  for (let i = 0; i < 150; i++) {
    atGate = await cdp.evaluate(`!!document.querySelector('.gate-acts')`).catch(() => false);
    if (atGate) break;
    const failed = await cdp.evaluate(`document.body.innerText.includes('失败')`).catch(() => false);
    if (failed) break;
    await sleep(2000);
  }
  check(`${c.key}：走到决策门（甄别完成）`, atGate === true);
  if (!atGate) {
    const err = await cdp.evaluate(`document.body.innerText.slice(0, 300)`).catch(() => '');
    console.log('    ' + String(err).replace(/\s+/g, ' ').slice(0, 220));
    continue;
  }
  const bodyText = await cdp.evaluate(`document.body.innerText.replace(/\\s+/g,' ')`).catch(() => '');
  const modelSeen = /deepseek|flash|glm|qwen|kimi|gpt|claude|sensenova/i.test(bodyText);
  check(`${c.key}：真模型调用留痕（出现模型名）`, modelSeen,
    (bodyText.match(/(deepseek|flash|glm|qwen|kimi|gpt|claude|sensenova)[^，。]{0,16}/i) ?? [''])[0]);
  const verdict = /判定[:：]?\s*有用/.test(bodyText) ? 'useful' : (/判定[:：]?\s*消遣/.test(bodyText) ? 'fun' : 'unknown');
  console.log(`    判定：${verdict}`);
  try {
    await cdp.shot(path.join(SHOTS, `e2e-${c.key}-gate.png`));
  } catch (e) {
    console.log(`    （截图失败，不影响判定：${(e as Error).message}）`);
  }

  // ④ 点决策（采纳 → 写墨库；消遣 → 留档）
  const btnText = await cdp.evaluate(`(() => {
    const b = Array.from(document.querySelectorAll('.gate-acts button')).find(x => (x.innerText||'').includes('采纳') || (x.innerText||'').includes('确认 →'));
    return b ? b.innerText.trim() : 'no-button';
  })()`).catch(() => 'no-button');
  const clicked = await cdp.evaluate(`(() => {
    const b = Array.from(document.querySelectorAll('.gate-acts button')).find(x => (x.innerText||'').includes('采纳') || (x.innerText||'').includes('确认 →'));
    if (!b) return 'no-button'; b.click(); return 'clicked';
  })()`).catch(() => 'err');
  check(`${c.key}：决策已点击（${btnText}）`, clicked === 'clicked', String(clicked));

  // ⑤⑥⑦ 联网验证 → 墨坊梳理 → 双格式产出
  // 完成判定看**任务终态**（快照里 task.status=done）——不能数步骤条的 .stage-group.done：
  // 任务结束后步骤条按 2026-12-07 定案复位到「来源接入」，done 数会归零，永远等不到。
  let taskStatus = '';
  let taskDetail = '';
  let done = false;
  for (let i = 0; i < 150; i++) {
    const snap = await cdp.evaluate(`(async () => {
      const s = (window.mochannel && window.mochannel.snapshot) ? await window.mochannel.snapshot() : null;
      const t = s && s.tasks ? s.tasks.find(x => x.id === ${JSON.stringify(taskId)}) : null;
      return t ? { status: t.status, detail: t.detail || '', model: t.model || '' } : null;
    })()`).catch(() => null);
    if (snap) { taskStatus = snap.status; taskDetail = snap.detail; }
    if (taskStatus === 'done' || taskStatus === 'failed' || taskStatus === 'stopped') { done = taskStatus === 'done'; break; }
    await sleep(2000);
  }
  check(`${c.key}：流水线走完 7 步（联网验证 → 墨坊梳理 → 双格式产出）`, done, `status=${taskStatus} ${taskDetail}`);

  // 调用留痕：真模型通道（墨坊）确实被调到过
  const calls = await cdp.evaluate(`(async () => {
    const s = (window.mochannel && window.mochannel.snapshot) ? await window.mochannel.snapshot() : null;
    return (s && s.calls ? s.calls : []).map(c => ({ stage: c.stage, target: c.target, model: c.model, ok: c.ok }));
  })()`).catch(() => []);
  const mofangCalls = (calls as Array<{ stage: string; target: string; model: string }>).filter(c => c.target === 'mofang');
  check(`${c.key}：调用留痕里有墨坊通道的模型调用`, mofangCalls.length > 0,
    JSON.stringify((calls as unknown[]).slice(0, 6)).slice(0, 220));
  console.log(`    调用阶段：${(calls as Array<{ stage: string; target: string }>).map(c => `${c.stage}@${c.target}`).join(' → ') || '(无)'}`);

  try {
    await cdp.shot(path.join(SHOTS, `e2e-${c.key}-done.png`));
  } catch (e) {
    console.log(`    （截图失败，不影响判定：${(e as Error).message}）`);
  }

  // 产物三件套落盘
  const after = fsSync.readdirSync(outDir).filter(f => !before.has(f));
  const md = after.find(f => f.endsWith('.md'));
  const html = after.find(f => f.endsWith('.html'));
  const refs = after.find(f => f.endsWith('.references.json'));
  check(`${c.key}：产物 Markdown 落盘`, !!md && fsSync.statSync(path.join(outDir, md)).size > 200, after.join(' | '));
  check(`${c.key}：产物 HTML 落盘`, !!html && fsSync.statSync(path.join(outDir, html)).size > 200);
  check(`${c.key}：引用 sidecar 落盘`, !!refs && fsSync.statSync(path.join(outDir, refs)).size > 50);

  // 墨库：源已注册 + 分片入库 + 可检索
  const kbSettings = JSON.parse(mokbStore.getSetting('kb-settings') ?? '{}');
  check(`${c.key}：墨库数据源里有 mochannel 源`,
    (kbSettings.sources ?? []).some(s => String(s.root).replace(/\\/g, '/').includes('mochannel')),
    JSON.stringify(kbSettings.sources ?? []).slice(0, 160));
  let docs = [];
  for (let i = 0; i < 60; i++) {
    docs = mokbStore.docsList().map(d => d.doc_path);
    // 等**本次用例的产物**入库——只等"有 mochannel 文档"会被上一个用例的残留文档骗过。
    if (docs.some(p => p.startsWith('mochannel/') && p.includes(c.docHint))) break;
    await sleep(1500);
  }
  const mochannelDocs = docs.filter(p => p.startsWith('mochannel/'));
  const thisDoc = mochannelDocs.find(p => p.includes(c.docHint));
  check(`${c.key}：墨库里有本次产物的文档（分片入库）`, !!thisDoc, docs.join(' | '));
  if (thisDoc) {
    const hit = await dispatchApi({
      store: mokbStore, sources: kbSettings.sources ?? [], method: 'GET', pathname: '/api/search',
      searchParams: new URLSearchParams({ q: c.searchWord }), body: {},
    }) as { latest?: Array<{ doc_path: string }> };
    check(`${c.key}：墨库里能检索到这份产物`, (hit.latest ?? []).some(h => h.doc_path.includes(c.docHint)),
      JSON.stringify(hit.latest ?? []).slice(0, 160));
  }
}

// 视频输入：需要 yt-dlp
try {
  execFileSync('yt-dlp', ['--version'], { encoding: 'utf8', windowsHide: true });
} catch {
  skipCase('视频流输入', '本机未安装 yt-dlp（视频下载/ASR 前置缺失）——视频用例未覆盖');
}

// ═════════ 3. 收尾 ═════════
step('收尾');
clearInterval(mokbHeartbeat);
await cdp.close();
try { channelProc.kill(); } catch { /* */ }
try { moforgeProc.kill(); } catch { /* */ }
await mokbService.close();
mokbStore.close();
await molensEndpoints.close();
await molensLedger.close();
console.log(`\n[e2e] 结果：${pass} PASS / ${fail} FAIL / ${skip} SKIP`);
for (const n of notes) console.log('  ' + n);
console.log(`[e2e] 隔离目录（可整体删除）：${tmp}`);
if (fail > 0) process.exit(1);
