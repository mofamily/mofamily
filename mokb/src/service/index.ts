// 墨库 service 独立入口（T5.5）：开发态由系统 Node 跑 TypeScript，安装态运行 out/service/index.js。
// 原生模块（DuckDB）留在子进程；墨忆安装版用 Electron 自带 Node，避免额外系统依赖与 ABI 错配。
// 数据/端口/生命周期独立：数据在 productDir('mokb')，端口 31320（MOKB_SERVICE_PORT 可覆盖）。

import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCapability, register, heartbeat, unregister, productDir, newToken, atomicWrite } from '@mofamily/kernel';
import { KbStore } from '../core/kb-store.ts';
import { kbSettingsFile } from '../core/kb-settings.ts';
import { startService, type ServiceHandle } from './server.ts';

const MOKB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 数据根：%APPDATA%\MoFamily\mokb；MOKB_DATA_DIR 可覆盖（测试/隔离）。 */
const dataDir = process.env.MOKB_DATA_DIR || productDir('mokb');
const store = await KbStore.open(path.join(dataDir, 'kb.db'));

// 令牌一次一发：存在即读，否则原子生成；数据库进程锁保证并发启动只有一个写入者。
const tokenFile = path.join(dataDir, 'token');
fsSync.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
let token = fsSync.existsSync(tokenFile) ? fsSync.readFileSync(tokenFile, 'utf8').trim() : '';
if (!token) {
  token = newToken();
  await atomicWrite(tokenFile, token, { mode: 0o600 });
}
fsSync.chmodSync(tokenFile, 0o600);

const version = (JSON.parse(fsSync.readFileSync(path.join(MOKB_ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';

// 端口号段（家族 P0 约定）：默认 31320，被占（家族兄弟/残留进程/任何其他应用）时在
// 31320→31339 顺序探测，最多 20 个——此前被占即退出，墨忆 fork 拉起就整体不可用。
// 实际监听端口经 registry 声明（registry 是端口唯一真源，消费方永远从 registry 拿）。
const basePort = Number(process.env.MOKB_SERVICE_PORT || 31320);
let handle: ServiceHandle | null = null;
let lastError: Error | null = null;
for (let p = basePort; p < basePort + 20 && !handle; p++) {
  handle = await startService({ store, settingsFile: kbSettingsFile(dataDir), port: p, token, staticRoot: path.join(MOKB_ROOT, 'out', 'renderer') })
    .then(h => {
      if (p !== basePort) console.log(`[mokb-service] 端口 ${basePort} 被占，按家族号段改用 ${p}`);
      return h;
    })
    .catch((error: Error) => { lastError = error; return null; });
}
if (!handle) {
  console.error(`[mokb-service] 启动失败（号段 ${basePort}-${basePort + 19} 全部不可用）：${(lastError as Error | null)?.message ?? '未知错误'}`);
  store.close();
  process.exit(1);
}

const serviceHandle: ServiceHandle = handle;
// 隔离运行（MOKB_DATA_DIR 被覆盖 = 测试/verify）不写生产 registry——
// 否则临时 dataDir/token 会污染家族真源（家族集成审查实锤，同墨镜）。
const isolatedRun = process.env.MOKB_DATA_DIR !== undefined;

const registered = isolatedRun ? null : await register(defineCapability({
  id: 'mokb',
  name: '墨库 MoKB',
  version,
  port: serviceHandle.port,
  capabilities: ['kb-search', 'kb-timeline', 'kb-graph'],
  dataDir,
  // 服务由 Node 启动：直接把当前 Node 作为 MCP 子进程运行时，避免 ABI 漂移。
  mcp: {
    command: process.env.MOFAMILY_MCP_NODE || process.execPath,
    args: ['--experimental-strip-types', path.join(MOKB_ROOT, 'src', 'mcp', 'server.ts')],
  },
}));
const registryInstanceId = registered?.manifest?.instanceId ?? '';
const heartbeatTimer = isolatedRun ? null : setInterval(() => { if (registryInstanceId) void heartbeat('mokb', { instanceId: registryInstanceId }); }, 30_000);

console.log(`[mokb-service] listening http://127.0.0.1:${handle.port}/ （settings=${kbSettingsFile(dataDir)}）`);

async function shutdown(): Promise<void> {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (!isolatedRun) await unregister('mokb', { instanceId: registryInstanceId });
  await serviceHandle.close().catch(() => {});
  store.close();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.on('exit', () => { store.close(); });
