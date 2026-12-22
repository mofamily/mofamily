// 墨家族 · 多应用联调（2026-12-10）——**多个应用同时运行**的真实关联测试。
//
// 与 family-integration.ts 的区别：那个是"服务层两两调用"（进程内起服务）；
//  这个是**真应用并行**：墨渠（真 Electron 应用）+ 墨库（真 service）+ 墨镜（真 service）
//  同时跑在一台机器上，彼此通过 registry + 令牌 + HTTP 关联；墨坊/墨桥用**本机真实在跑的实例**。
//
// 链路：本地文档 → 墨渠（甄别：真模型走墨坊/墨桥）→ 决策门（**在界面上点「采纳」**）
//       → 墨库自动注册扫描源 + 增量扫描 → 产物入库 → 墨镜账本（墨桥/墨坊的调用事件）
//
// 隔离：APPDATA 指向临时目录 → 墨渠/墨库/墨镜的数据与 registry 都独立；
//       但 registry 里**复制**本机真实 mofang/mobridge 两个分片（指向真实运行实例），
//       这样墨渠能发现真实的墨坊/墨桥并真的调真模型。

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const FAMILY = 'G:/15_mofamily';
const SHOTS = path.join(FAMILY, '20261208', 'MiniMax Code', 'shots');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? ` —— ${detail}` : ''}`); }
}
function step(title: string): void { console.log(`\n=== ${title} ===`); }

// ── 隔离环境（真实 APPDATA 必须先捕获——下面就要覆盖它）──
const REAL_APPDATA = process.env.APPDATA ?? '';
const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), 'mofamily-multi-'));
const appData = path.join(tmp, 'appdata');
const familyRoot = path.join(appData, 'MoFamily');
const registryDir = path.join(familyRoot, 'registry');
fsSync.mkdirSync(registryDir, { recursive: true });
process.env.APPDATA = appData;
process.env.LOCALAPPDATA = path.join(tmp, 'local');
const env = process.env;

// 复制本机真实 mofang / mobridge 分片 → 墨渠能发现真实在跑的墨坊与墨桥
const realRegistry = path.join(REAL_APPDATA, 'MoFamily', 'registry');
for (const id of ['mofang', 'mobridge']) {
  const src = path.join(realRegistry, `${id}.json`);
  if (fsSync.existsSync(src)) {
    fsSync.copyFileSync(src, path.join(registryDir, `${id}.json`));
    const j = JSON.parse(fsSync.readFileSync(src, 'utf8'));
    console.log(`  复制真实分片 ${id}：port=${j.port} dataDir=${j.dataDir}`);
  } else {
    console.log(`  ⚠ 未找到真实分片 ${id}（${src}）——墨渠将无法发现真实墨坊/墨桥`);
  }
}

const requireMomemo = createRequire(path.join('G:/15_mofamily/momemo/package.json'));
const { defineCapability } = await import('../mokernel/src/capability/defineCapability.ts');
const { register } = await import('../mokernel/src/capability/registry.ts');
const { list } = await import('../mokernel/src/capability/registry.ts');
const { KbStore } = await import('../mokb/src/core/kb-store.ts');
const { startService } = await import('../mokb/src/service/server.ts');
const { startLedgerEndpoints, ensureToken } = await import('../molens/src/core/endpoints.ts');
const { Ledger } = await import('../molens/src/core/ledger.ts');

/** CDP 最小客户端（截图 + 点击 + 求值）。 */
async function connectCdp(port) {
  let target = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list_ = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list_.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) break;
    } catch { /* 等 */ }
    await sleep(500);
  }
  if (!target) throw new Error('CDP 未发现页面目标');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(String(e.data));
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
  });
  const send = (method, params = {}, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const mid = ++id;
    const t = setTimeout(() => { pending.delete(mid); reject(new Error(`CDP 超时 ${method}`)); }, timeoutMs);
    pending.set(mid, { resolve: v => { clearTimeout(t); resolve(v); }, reject: err => { clearTimeout(t); reject(err); } });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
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

// ═════════ 1. 墨库（真 service）+ 墨镜（真 service）并行起来 ═════════
step('启动 墨库 / 墨镜 服务（隔离数据目录）');
const mokbDir = path.join(familyRoot, 'mokb');
fsSync.mkdirSync(mokbDir, { recursive: true });
const mokbToken = 'multi-mokb-token';
fsSync.writeFileSync(path.join(mokbDir, 'token'), mokbToken, 'utf8');
const mokbStore = await KbStore.open(path.join(mokbDir, 'kb.db'));
const mokbService = await startService({
  store: mokbStore, settingsFile: path.join(mokbDir, 'kb-settings.json'), port: 0, token: mokbToken,
});
await register(defineCapability({
  id: 'mokb', name: '墨库 MoKB', version: '0.1.0', port: mokbService.port,
  capabilities: ['kb-search'], dataDir: mokbDir,
}), { env });
console.log(`  墨库 service 已启动：port ${mokbService.port}`);

const molensDir = path.join(familyRoot, 'molens');
fsSync.mkdirSync(molensDir, { recursive: true });
const molensToken = await ensureToken(path.join(molensDir, 'token'));
const molensLedger = await Ledger.open(path.join(molensDir, 'ledger.db'));
const molensEndpoints = await startLedgerEndpoints({ ledger: molensLedger, port: 0, token: molensToken });
await register(defineCapability({
  id: 'molens', name: '墨镜 MoLens', version: '0.1.0', port: molensEndpoints.port,
  capabilities: ['ledger-health'], dataDir: molensDir,
}), { env });
console.log(`  墨镜端点已启动：port ${molensEndpoints.port}`);

// ═════════ 2. 墨渠（真 Electron 应用）并行起来 ═════════
step('启动 墨渠 应用（真 Electron，与墨库/墨镜同时在跑）');
const channelDir = path.join(familyRoot, 'mochannel');
fsSync.mkdirSync(path.join(channelDir, 'out'), { recursive: true });
const channelPort = 9410;
const channelProc = spawn(
  path.join(FAMILY, 'mochannel', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['out/main/index.js', `--remote-debugging-port=${channelPort}`, `--user-data-dir=${path.join(tmp, 'channel-profile')}`],
  {
    cwd: path.join(FAMILY, 'mochannel'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, APPDATA: appData, LOCALAPPDATA: path.join(tmp, 'local'), MOCHANNEL_DATA_DIR: channelDir },
  },
);
let channelLogs = '';
channelProc.stdout.on('data', d => { channelLogs += String(d); });
channelProc.stderr.on('data', d => { channelLogs += String(d); });

const cdp = await connectCdp(channelPort);
console.log('  墨渠应用已就绪（CDP 已连上）');

// 墨渠自己的 registry 分片（它启动后登记自己）
let channelApi = null;
for (let i = 0; i < 40; i++) {
  const manifests = await list({ env, maxAgeMs: 90_000 });
  const m = manifests.find(x => x.id === 'mochannel');
  if (m && m.port > 0 && m.dataDir) {
    const tokenFile = path.join(m.dataDir, 'token');
    const token = (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
    if (token) { channelApi = { port: m.port, token }; break; }
  }
  await sleep(500);
}
check('墨渠应用在 registry 登记了自己', !!channelApi, channelApi ? `port=${channelApi.port}` : '未登记');
if (!channelApi) {
  console.log('  ' + channelLogs.split('\n').filter(l => l.trim()).slice(0, 6).join('\n  '));
  await cdp.close();
  channelProc.kill();
  console.log(`\n[multi-app] 结果：${pass} PASS / ${fail} FAIL`);
  process.exit(1);
}

// ═════════ 3. 投喂一个本地文档，让墨渠真跑管线（甄别走真模型）═════════
step('墨渠 接入本地文档 → 甄别（真模型：墨坊优先 / 墨桥兜底）');
const docPath = path.join(tmp, '墨渠联调样例.md');
fsSync.writeFileSync(docPath, `# Agent 能力边界速查

Agent 能否稳定完成任务，取决于四件事：上下文是否够、工具是否可用、失败是否可恢复、结果是否可验证。

- 上下文：把长期记忆放进检索层，按需召回，而不是一次塞满。
- 工具：工具越多，模型越容易选错，要给清晰的能力边界。
- 失败恢复：让每一步可回滚、可重试。
- 结果验证：输出必须能被机器或人独立核验。
`, 'utf8');

const ingestRes = await fetch(`http://127.0.0.1:${channelApi.port}/channel/ingest`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${channelApi.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ sources: [docPath] }),
});
const ingestJson = await ingestRes.json();
const taskId = ingestJson?.payload?.taskId ?? ingestJson?.payload?.task?.id ?? ingestJson?.taskId;
check('墨渠接受了接入请求并建任务', ingestRes.ok && !!taskId, JSON.stringify(ingestJson).slice(0, 200));

// 等决策门（界面上出现 .gate-acts 才算到位）
let atGate = false;
for (let i = 0; i < 90; i++) {
  atGate = await cdp.evaluate(`!!document.querySelector('.gate-acts')`).catch(() => false);
  if (atGate) break;
  await sleep(2000);
}
check('墨渠跑到决策门（甄别完成，等用户拍板）', atGate === true);
const gateText = await cdp.evaluate(`document.body.innerText.slice(0, 600)`).catch(() => '');
console.log('  决策门文本片段：' + String(gateText).replace(/\s+/g, ' ').slice(0, 220));
await cdp.shot(path.join(SHOTS, 'multi-mochannel-gate.png'));

// 真模型调用留痕：必须能看到**真实模型名**（不是"有内容就算"）——否则这条断言不算证据。
const calls = await cdp.evaluate(`(window.mochannel && window.mochannel.callsSnapshot) ? window.mochannel.callsSnapshot() : null`).catch(() => null);
const callRows = calls ?? await cdp.evaluate(
  `Array.from(document.querySelectorAll('.call-row, .calls-row, [class*="call"]')).map(e => e.innerText.replace(/\\s+/g,' ')).slice(0,8)`
).catch(() => []);
const callText = JSON.stringify(callRows);
const modelSeen = /deepseek|flash|glm|qwen|kimi|gpt|claude|sensecore|sensenova/i.test(callText);
check('墨渠产生了真实模型调用留痕（出现真实模型名）', modelSeen, callText.slice(0, 220));
const traceText = await cdp.evaluate(`document.body.innerText.replace(/\\s+/g,' ')`).catch(() => '');
check('任务轨迹里标明走的是哪个通道（墨坊 / 墨桥）',
  /墨坊|mofang/i.test(traceText) || /墨桥|mobridge/i.test(traceText),
  (traceText.match(/墨[坊桥][^，。]{0,24}/g) ?? []).slice(0, 3).join(' / '));

// ═════════ 4. 在界面上点「采纳 → 写入墨库扫描源」═════════
step('在墨渠界面点「采纳 → 写入墨库扫描源」');
const clicked = await cdp.evaluate(`(() => {
  const btn = Array.from(document.querySelectorAll('.gate-acts button'))
    .find(b => (b.innerText || '').includes('采纳'));
  if (!btn) return 'no-button';
  btn.click();
  return 'clicked';
})()`).catch(e => `err:${e.message}`);
check('决策按钮已点击', clicked === 'clicked', String(clicked));

// 等墨库入库（轮询墨库 docsList）
let deposited = [];
for (let i = 0; i < 60; i++) {
  deposited = mokbStore.docsList().map(d => d.doc_path);
  if (deposited.some(p => p.includes('墨渠联调样例'))) break;
  await sleep(2000);
}
check('墨库（另一个应用进程）自动入库了墨渠产物', deposited.some(p => p.includes('墨渠联调样例')), deposited.join(' | ') || '(空)');
check('入库路径带 mochannel 前缀（独立命名空间）', deposited.some(p => p.startsWith('mochannel/')), deposited.join(' | '));

// 墨渠的源清单里应有 mochannel 源（墨库侧注册的）
const kbSettings = JSON.parse(mokbStore.getSetting('kb-settings') ?? '{}');
check('墨库数据源里有 mochannel 源', (kbSettings.sources ?? []).some(s => String(s.root).includes('mochannel')), JSON.stringify(kbSettings.sources ?? []).slice(0, 200));

await cdp.shot(path.join(SHOTS, 'multi-mochannel-after.png'));
await sleep(1500);
await cdp.shot(path.join(SHOTS, 'multi-mochannel-tasks.png'));

// ═════════ 5. 收尾 ═════════
step('收尾');
await cdp.close();
try { channelProc.kill(); } catch { /* */ }
await mokbService.close();
mokbStore.close();
await molensEndpoints.close();
await molensLedger.close();
console.log(`\n[multi-app] 结果：${pass} PASS / ${fail} FAIL`);
console.log(`[multi-app] 隔离目录（可整体删除）：${tmp}`);
if (fail > 0) process.exit(1);
