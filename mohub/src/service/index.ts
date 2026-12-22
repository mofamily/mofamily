import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineCapability, newToken, register, heartbeat, unregister, atomicWrite, type FamilyAdapter } from '@mofamily/kernel';
import { WorkBuddyAdapter, workbuddyPaths } from '../adapters/workbuddy.ts';
import { MofangAdapter, mofangPaths } from '../adapters/mofang.ts';
import { QoderAdapter } from '../adapters/qoder.ts';
import { agentHome, dataDir, familyDataDir } from './storage.ts';
import { createMoHubHttp, type McpRuntimeLike, type MoHubHttpHandle } from './http.ts';
import type { DispatchHost } from './dispatch-engine.ts';

export const MOHUB_PORTS = Array.from({ length: 20 }, (_, index) => 31300 + index);

export interface ServiceOptions {
  adapters?: Record<string, FamilyAdapter>;
  host?: DispatchHost | null;
  env?: NodeJS.ProcessEnv;
  portStart?: number;
  /** 仅测试注入；生产默认固定使用 31300–31319。 */
  ports?: readonly number[];
  register?: boolean;
  version?: string;
  /** 注入 MCP 运行时；不传时默认从兄弟目录 mofamily-mcp 动态加载，失败则 503 降级。 */
  mcpRuntime?: McpRuntimeLike | null;
}

/** 默认加载兄弟目录的 mofamily-mcp runtime（与 stdio 网关共用同一份逻辑）。失败只告警，不阻断墨枢。 */
async function defaultMcpRuntime(env: NodeJS.ProcessEnv): Promise<McpRuntimeLike | null> {
  if (env.MOHUB_MCP === '0') return null;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const runtimePath = path.resolve(here, '..', '..', '..', 'mofamily-mcp', 'src', 'runtime.ts');
    // Windows 绝对路径必须先转 file:// URL，否则 ESM loader 把 'G:' 当协议名。
    const mod = await import(/* @vite-ignore */ pathToFileURL(runtimePath).href) as { createGatewayRuntime?: (opts: { env: NodeJS.ProcessEnv; timeoutMs?: number }, log: (line: string) => void) => Promise<McpRuntimeLike> };
    if (typeof mod.createGatewayRuntime !== 'function') throw new Error('createGatewayRuntime 未导出');
    return await mod.createGatewayRuntime({ env, timeoutMs: 5000 }, line => console.warn(`[mohub:mcp] ${line}`));
  } catch (error) {
    console.warn(`[mohub] MCP 网关运行时加载失败（/api/mcp/* 将返回 503）：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export interface ServiceHandle extends MoHubHttpHandle {
  tokenFile: string;
  stop(): Promise<void>;
}

export function defaultAdapters(env: NodeJS.ProcessEnv = process.env): Record<string, FamilyAdapter> {
  return {
    workbuddy: new WorkBuddyAdapter(workbuddyPaths(agentHome('.workbuddy', env)), null, { dataDir: dataDir(env) }),
    mofang: new MofangAdapter(mofangPaths(agentHome('.mofang', env)), null, { dataDir: dataDir(env) }),
    qoder: new QoderAdapter(env.MOHUB_SOURCE_ROOT || env.USERPROFILE || env.HOME || process.env.USERPROFILE || process.env.HOME || '', env),
  };
}

/** 顺序占用 31300–31319；只有 listen 成功后才登记真实端口。 */
export async function startMoHubService(options: ServiceOptions = {}): Promise<ServiceHandle> {
  const env = options.env ?? process.env;
  const dir = dataDir(env);
  const tokenFile = path.join(dir, 'token');
  await fs.mkdir(dir, { recursive: true });
  let token: string;
  try { token = (await fs.readFile(tokenFile, 'utf8')).trim(); } catch { token = newToken(); }
  if (!/^[a-f0-9]{64}$/i.test(token)) token = newToken();
  await atomicWrite(tokenFile, token, { mode: 0o600 });
  await fs.chmod(tokenFile, 0o600).catch(() => {});
  const start = options.portStart ?? 31300;
  const ports = options.ports ?? MOHUB_PORTS.filter(port => port >= start);
  if (!ports.length || ports.some(port => !Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error('墨枢服务端口配置非法');
  }
  const adapters = options.adapters ?? defaultAdapters(env);
  const mcpRuntime = options.mcpRuntime === undefined ? await defaultMcpRuntime(env) : options.mcpRuntime;
  let handle: MoHubHttpHandle | null = null;
  let lastError: unknown;
  for (const port of ports) {
    try {
      // createMoHubHttp 在本轮按指定端口监听；EADDRINUSE 才继续下一个端口。
      handle = await createMoHubHttp({
        adapters, token, version: options.version ?? '0.1.0',
        boardFile: path.join(dir, 'dispatch.jsonl'), quotaPath: path.join(dir, 'quota.json'),
        templatesPath: path.join(dir, 'templates.json'),
        packsDir: env.MOHUB_MOMEMO_EXPORTS_DIR || path.join(familyDataDir(env), 'momemo', 'exports'),
        host: options.host ?? null, port, mcpRuntime,
      });
      break;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') break;
    }
  }
  if (!handle) throw lastError ?? new Error('墨枢端口号段已全部占用');
  const manifest = defineCapability({
    id: 'mohub', name: '墨枢 MoHub', version: options.version ?? '0.1.0', port: handle.port,
    capabilities: ['aggregate', 'memory', 'skills', ...(options.host ? ['dispatch'] : [])], dataDir: dir,
  });
  let instanceId = '';
  let timer: NodeJS.Timeout | null = null;
  if (options.register !== false && env.MOHUB_ISOLATED !== '1') {
    const result = await register(manifest, { env });
    if (result.ok) {
      instanceId = result.manifest?.instanceId ?? manifest.instanceId;
      timer = setInterval(() => { void heartbeat('mohub', { env, instanceId }); }, 30_000);
      timer.unref?.();
    } else console.warn('[mohub] capability 登记失败：', result.error);
  }
  let stopPromise: Promise<void> | null = null;
  return {
    ...handle, tokenFile,
    stop: () => {
      stopPromise ??= (async () => {
        if (timer) clearInterval(timer);
        try { await handle!.close(); }
        finally {
          if (mcpRuntime) await mcpRuntime.close?.().catch(() => {});
          if (instanceId) await unregister('mohub', { env, instanceId });
        }
      })();
      return stopPromise;
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const service = await startMoHubService();
  console.log(`MoHub service listening on http://127.0.0.1:${service.port}`);
  const stop = () => { void service.stop().finally(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
