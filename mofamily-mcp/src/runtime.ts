// 墨家族 MCP 网关核心（与传输无关）：注册表发现 → spawn 在线产品 MCP → 合并命名空间化工具 → 转发调用。
// stdio 入口（gateway.ts）与墨枢内嵌（mohub）共用这一份逻辑，避免两套实现漂移。
// 运行时纪律：核心不打开任何产品数据库，只 spawn manifest 声明的 MCP 入口。

import fs from 'node:fs';
import path from 'node:path';
import { list } from '../../mokernel/src/capability/registry.ts';
import type { CapabilityManifest } from '../../mokernel/src/capability/defineCapability.ts';
import { McpClient, type McpToolDescriptor } from './mcp-client.ts';

export const GATEWAY_VERSION = '0.1.0';
export const STATUS_TOOL = 'mofamily_status';

export interface GatewayOptions {
  /** 只看这些产品；省略 = 注册表里所有声明 mcp 的在线产品。 */
  providers?: string[];
  /** 偏好顺序：越靠前优先展示/调用。 */
  prefer?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type GatewayLog = (line: string) => void;

export interface ProviderStatus {
  id: string;
  online: boolean;
  mcp: boolean;
  port: number;
  capabilities: string[];
  detail: string;
  tools: number;
}

export interface GatewayRoute {
  name: string;
  originalName: string;
  provider: string;
  descriptor: McpToolDescriptor;
  client: McpClient;
}

export interface McpCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

/** 传输无关的网关运行时：stdio 与墨枢 HTTP 都通过它列工具/调工具。 */
export interface GatewayRuntime {
  listTools(): McpToolDescriptor[];
  callTool(name: string, args: unknown): Promise<McpCallResult>;
  status(): { providers: ProviderStatus[]; tools: Array<{ name: string; provider: string; originalName: string }> };
  close(): Promise<void>;
}

function splitList(value: string): string[] {
  return value.split(',').map(v => v.trim()).filter(Boolean);
}

/** 解析 CLI：既支持 --providers a,b 也支持 --providers=a,b。 */
export function parseArgs(argv: string[]): GatewayOptions {
  const opts: GatewayOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--providers' || arg.startsWith('--providers=')) {
      const value = arg === '--providers' ? argv[++i] ?? '' : arg.slice('--providers='.length);
      opts.providers = splitList(value);
    } else if (arg === '--prefer' || arg.startsWith('--prefer=')) {
      const value = arg === '--prefer' ? argv[++i] ?? '' : arg.slice('--prefer='.length);
      opts.prefer = splitList(value);
    }
  }
  return opts;
}

/** node / node.exe 名义的入口交给兼容 Node：优先显式环境变量，其次 nvm 高版本。 */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = path.basename(command).toLowerCase();
  if (name !== 'node' && name !== 'node.exe') return command;
  const override = env.MOFAMILY_MCP_NODE || env.MOFORGE_MCP_NODE;
  if (override && fs.existsSync(override)) return path.resolve(override);
  if (path.isAbsolute(command) && fs.existsSync(command)) return path.resolve(command);
  const nvmHome = env.NVM_HOME;
  if (nvmHome && fs.existsSync(nvmHome)) {
    const exe = process.platform === 'win32' ? 'node.exe' : 'node';
    const versions = fs.readdirSync(nvmHome, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => {
        const pa = a.slice(1).split('.').map(Number);
        const pb = b.slice(1).split('.').map(Number);
        for (let k = 0; k < 3; k++) if (pa[k] !== pb[k]) return pb[k] - pa[k];
        return 0;
      });
    for (const version of versions) {
      const candidate = path.join(nvmHome, version, exe);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return command;
}

/** 选择在线且有 MCP 声明的提供方，按 prefer 顺序 + 最近心跳排序。 */
export function selectManifestProviders(entries: CapabilityManifest[], opts: GatewayOptions = {}): CapabilityManifest[] {
  const wanted = opts.providers?.length ? new Set(opts.providers) : null;
  const rank = new Map((opts.prefer ?? []).map((id, index) => [id, index]));
  return entries
    .filter(entry => entry.port > 0 && !!entry.mcp?.command && (!wanted || wanted.has(entry.id)))
    .sort((a, b) => {
      const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return Date.parse(b.lastSeen) - Date.parse(a.lastSeen);
    });
}

function textResult(text: string, isError = false): McpCallResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/**
 * 创建网关运行时。log 由宿主提供：stdio 写 stderr，墨枢写自己的日志。
 * 调用方负责在退出时 close()，避免 spawn 的子进程泄漏。
 */
export async function createGatewayRuntime(opts: GatewayOptions = {}, log: GatewayLog = () => {}): Promise<GatewayRuntime> {
  const env = opts.env ?? process.env;
  const clients: McpClient[] = [];
  const routes: GatewayRoute[] = [];
  const entries = await list({ env }).catch(() => [] as CapabilityManifest[]);
  const wanted = opts.providers ?? entries.filter(entry => entry.mcp).map(entry => entry.id);
  const statuses: ProviderStatus[] = wanted.map(id => {
    const entry = entries.find(item => item.id === id);
    if (!entry) return { id, online: false, mcp: false, port: 0, capabilities: [], detail: '未运行（注册表中没有条目）', tools: 0 };
    if (entry.port <= 0) return { id, online: false, mcp: !!entry.mcp, port: 0, capabilities: entry.capabilities ?? [], detail: '未运行（端口为 0）', tools: 0 };
    if (!entry.mcp?.command) return { id, online: true, mcp: false, port: entry.port, capabilities: entry.capabilities ?? [], detail: '在线，但未声明 MCP 入口', tools: 0 };
    return { id, online: true, mcp: true, port: entry.port, capabilities: entry.capabilities ?? [], detail: '在线', tools: 0 };
  });

  for (const entry of selectManifestProviders(entries, opts)) {
    const status = statuses.find(item => item.id === entry.id);
    let client: McpClient | null = null;
    try {
      client = new McpClient({
        id: entry.id,
        command: resolveCommand(entry.mcp!.command, env),
        args: entry.mcp!.args ?? [],
        env,
        timeoutMs: opts.timeoutMs ?? 10_000,
        onStderr: line => log(line),
      });
      await client.start();
      clients.push(client);
      const tools = await client.listTools();
      for (const tool of tools) {
        routes.push({
          name: `${entry.id}.${tool.name}`,
          originalName: tool.name,
          provider: entry.id,
          descriptor: {
            ...tool,
            name: `${entry.id}.${tool.name}`,
            title: tool.title ? `[${entry.id}] ${tool.title}` : `[${entry.id}] ${tool.name}`,
            description: tool.description ? `[${entry.id}] ${tool.description}` : `[${entry.id}] 来自墨家族 ${entry.id} 的工具`,
            inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          },
          client,
        });
      }
      if (status) {
        status.tools = tools.length;
        status.detail = `在线，已加载 ${tools.length} 个工具`;
      }
    } catch (error) {
      client?.close();
      const message = error instanceof Error ? error.message : String(error);
      log(`[mofamily-mcp] ${entry.id} 工具加载失败：${message}`);
      if (status) {
        status.detail = `在线但 MCP 工具加载失败：${message}`;
        status.online = false;
      }
    }
  }

  const toolDescriptors: McpToolDescriptor[] = [
    ...routes.map(route => route.descriptor),
    {
      name: STATUS_TOOL,
      title: '墨家族 MCP 状态',
      description: '列出网关发现的家族产品、在线/离线状态与已合并工具',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  let closed = false;
  return {
    listTools: () => toolDescriptors.map(tool => ({ ...tool })),
    callTool: async (name, args) => {
      if (name === STATUS_TOOL) {
        return textResult(JSON.stringify({
          providers: statuses,
          tools: routes.map(route => ({ name: route.name, provider: route.provider, originalName: route.originalName })),
        }, null, 2));
      }
      const route = routes.find(item => item.name === name);
      if (!route) return textResult(`未知工具：${name}`, true);
      try {
        return await route.client.callTool(route.originalName, args ?? {}) as McpCallResult;
      } catch (error) {
        return textResult(`调用 ${name} 失败：${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
    status: () => ({
      providers: statuses.map(item => ({ ...item })),
      tools: routes.map(({ name, provider, originalName }) => ({ name, provider, originalName })),
    }),
    close: async () => {
      if (closed) return;
      closed = true;
      for (const client of clients) client.close();
    },
  };
}
