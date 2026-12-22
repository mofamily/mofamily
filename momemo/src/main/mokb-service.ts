// 墨库服务管理器（T5.5）：开发态由系统 Node 直跑 TypeScript；安装态由 Electron 自带
// Node 运行预编译 JS。数据/端口/生命周期独立，无需用户额外安装系统 Node。
// 数据/端口/生命周期独立：MOKB_DATA_DIR/MOKB_SERVICE_PORT 环境变量透传（verify 隔离用）。

import { spawn, type ChildProcess } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { app } from 'electron';
import { productDir, list } from '@mofamily/kernel';

const require_ = createRequire(import.meta.url);

export interface MokbEmbed {
  ok: boolean;
  url?: string;
  token?: string;
  error?: string;
}

let child: ChildProcess | null = null;
/** 子进程 spawn 级失败（node 不存在等）——spawn ENOENT 不抛异常只触发 error 事件，须显式捕获上报。 */
let spawnError: string | null = null;

function mokbDataDir(): string {
  return process.env.MOKB_DATA_DIR || productDir('mokb');
}

// 端口真源纪律（2026-11-28 审查实锤）：墨库会把实际监听端口写进 registry
// （被占时号段顺序探测，不一定是 31320）——此前硬编码 31320，墨库一挪端口墨忆
// 的知识库页签就永远「未就绪」。解析顺序：MOKB_SERVICE_PORT 覆盖 > registry > 号段默认。
export async function mokbPort(): Promise<number> {
  const override = Number(process.env.MOKB_SERVICE_PORT || 0);
  if (override > 0) return override;
  try {
    const manifest = (await list()).find(m => m.id === 'mokb');
    if (manifest && manifest.port > 0) return manifest.port;
  } catch { /* registry 读不到（墨库从未启动）→ 用号段默认 */ }
  return 31320;
}

/** 本地源码优先直跑 TypeScript；安装版或 npm 包消费方式使用预编译 JS 与 Electron Node。 */
function mokbServiceEntry(): { entry: string; compiled: boolean } {
  const root = path.dirname(require_.resolve('@mofamily/mokb/package.json'));
  const source = path.join(root, 'src', 'service', 'index.ts');
  const compiledEntry = path.join(root, 'out', 'service', 'index.js');
  const compiled = app.isPackaged || !fsSync.existsSync(source);
  return { entry: compiled ? compiledEntry : source, compiled };
}

/** 启动子进程（幂等：已在跑直接复用）。失败返回错误（node 缺失/包未安装）。 */
export function ensureMokbService(log: (line: string) => void): { ok: true } | { ok: false; error: string } {
  if (child && child.exitCode === null) return { ok: true };
  let resolved: { entry: string; compiled: boolean };
  try {
    resolved = mokbServiceEntry();
  } catch {
    return { ok: false, error: '@mofamily/mokb 未安装——在 momemo 目录执行 npm i file:../mokb' };
  }
  const { entry, compiled } = resolved;
  if (compiled && !fsSync.existsSync(entry)) return { ok: false, error: '墨库预编译服务缺失——请检查安装文件或重新构建 mokb' };
  try {
    const command = compiled ? process.execPath : process.platform === 'win32' ? 'node.exe' : 'node';
    const args = compiled ? [entry] : ['--experimental-strip-types', '--no-warnings', entry];
    child = spawn(command, args, {
      env: { ...process.env, ...(compiled ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true, // GUI 主进程 spawn console node 会闪控制台窗
    });
  } catch (error) {
    child = null;
    return { ok: false, error: `Node 子进程启动失败：${(error as Error).message}` };
  }
  spawnError = null;
  child.on('error', error => {
    spawnError = error.message; // node 不在 PATH 等——waitMokbReady 轮询时立即失败并给准确原因
    log(`[mokb] 子进程错误: ${error.message}`);
  });
  log(`[mokb] 子进程启动 pid=${child.pid} entry=${entry}`);
  child.stdout?.on('data', d => { const t = String(d).trim(); if (t) log(`[mokb] ${t}`); });
  child.stderr?.on('data', d => {
    const t = String(d).trim();
    if (t && !/ExperimentalWarning|--experimental-strip-types/i.test(t)) log(`[mokb-err] ${t}`);
  });
  child.on('exit', code => { log(`[mokb] 子进程退出 code=${code}`); child = null; });
  return { ok: true };
}

export function stopMokbService(): void {
  if (child && child.exitCode === null) child.kill();
  child = null;
}

/** 等服务就绪：返回干净 URL 与内存令牌，宿主通过 postMessage 鉴权，令牌不进入地址栏。 */
export async function waitMokbReady(timeoutMs = 20_000): Promise<MokbEmbed> {
  const tokenFile = path.join(mokbDataDir(), 'token');
  const deadline = Date.now() + timeoutMs;
  let lastError = 'token 未就绪';
  while (Date.now() < deadline) {
    if (spawnError) return { ok: false, error: `墨库子进程无法启动（${spawnError}）——${app.isPackaged ? '请检查安装文件是否完整' : '请确认系统已安装 Node.js ≥22.6'}` };
    const token = fsSync.existsSync(tokenFile) ? fsSync.readFileSync(tokenFile, 'utf8').trim() : '';
    if (token) {
      try {
        const port = await mokbPort();
        const res = await fetch(`http://127.0.0.1:${port}/api/stats`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
        if (res.ok) return { ok: true, url: `http://127.0.0.1:${port}/`, token };
        lastError = `HTTP ${res.status}`;
      } catch (error) {
        lastError = (error as Error).message;
      }
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return { ok: false, error: `墨库服务未就绪（${lastError}）——${app.isPackaged ? '检查墨库服务文件是否完整' : '检查系统 Node ≥22.6 与 mokb 依赖安装'}` };
}
