// 墨家族 MCP 网关的 stdio 传输壳（核心逻辑在 runtime.ts，墨枢内嵌共用同一份）。
// 外部 agent 只配一条 stdio 命令；所有日志走 stderr，stdout 只允许 MCP 协议帧。

import {
  createGatewayRuntime,
  GATEWAY_VERSION,
  parseArgs,
  STATUS_TOOL,
  type GatewayOptions,
  type GatewayRuntime,
} from './runtime.ts';

export {
  createGatewayRuntime, GATEWAY_VERSION, parseArgs, resolveCommand,
  selectManifestProviders, STATUS_TOOL,
  type GatewayOptions, type GatewayRuntime, type GatewayLog,
  type ProviderStatus, type GatewayRoute, type McpCallResult,
} from './runtime.ts';

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

export interface GatewayIo {
  stdin: NodeJS.ReadableStream;
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export interface GatewayHandle {
  handleRequest(message: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  routes(): Array<{ name: string; provider: string; originalName: string }>;
  statuses(): ReturnType<GatewayRuntime['status']>['providers'];
}

/**
 * 启动 stdio 网关。runtime 与传输解耦，墨枢可直接 createGatewayRuntime 内嵌。
 * 测试可注入 io 与 handleRequest。
 */
export async function startGateway(opts: GatewayOptions = {}, io: GatewayIo = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
}): Promise<GatewayHandle> {
  const runtime = await createGatewayRuntime(opts, line => io.stderr.write(`${line}\n`));

  const dispatch = async (message: Record<string, unknown>): Promise<unknown> => {
    const method = typeof message.method === 'string' ? message.method : '';
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Record<string, unknown>;
    if (method === 'initialize') {
      return {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mofamily-mcp-gateway', version: GATEWAY_VERSION },
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: runtime.listTools() };
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      if (!name) return { content: [{ type: 'text', text: '缺少工具名' }], isError: true };
      return runtime.callTool(name, params.arguments ?? {});
    }
    throw Object.assign(new Error(`不支持的方法：${method || '(空)'}`), { code: -32601 });
  };

  let closed = false;
  const write = (payload: unknown): void => { io.stdout.write(`${JSON.stringify(payload)}\n`); };
  const handleMessage = async (message: Record<string, unknown>): Promise<void> => {
    if (message.id === undefined || message.id === null) return; // 通知无响应
    try {
      write({ jsonrpc: '2.0', id: message.id, result: await dispatch(message) });
    } catch (error) {
      write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: (error as { code?: number }).code ?? -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  };

  let buffer = '';
  io.stdin.on?.('data', chunk => {
    buffer += String(chunk);
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
      if (!line) continue;
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      void handleMessage(message);
    }
  });
  io.stdin.on?.('end', () => { void handle.close(); });

  const handle: GatewayHandle = {
    handleRequest: message => dispatch(message),
    close: async () => { if (!closed) { closed = true; await runtime.close(); } },
    routes: () => runtime.status().tools,
    statuses: () => runtime.status().providers,
  };
  return handle;
}
