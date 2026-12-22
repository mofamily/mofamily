// 极简 MCP stdio 客户端：只实现网关需要的 initialize / tools/list / tools/call。
// 不引入 MCP SDK，避免网关自身变成「又一个需要 install 的产物」；协议是换行分隔 JSON-RPC。

import { spawn, type ChildProcess } from 'node:child_process';

export interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface McpClientOptions {
  id: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onStderr?: (line: string) => void;
}

/** 一个产品 MCP 子进程的长连接客户端。 */
export class McpClient {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';

  private readonly opts: McpClientOptions;

  constructor(opts: McpClientOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const child = spawn(this.opts.command, this.opts.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.opts.env ?? process.env,
      windowsHide: true,
    });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => this.consume(String(chunk)));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      const text = String(chunk).trim();
      if (text) this.opts.onStderr?.(`[${this.opts.id}] ${text}`);
    });
    child.on('error', error => this.failAll(error));
    child.on('exit', (code, signal) => {
      this.failAll(new Error(`MCP 提供方 ${this.opts.id} 已退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`));
    });

    await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mofamily-mcp-gateway', version: '0.1.0' },
    });
    await this.notify('notifications/initialized', {});
  }

  private failAll(error: Error): void {
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message: JsonRpcResponse;
      try { message = JSON.parse(line) as JsonRpcResponse; } catch { continue; }
      if (typeof message.id !== 'number') continue; // 忽略对方的通知
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(new Error(message.error.message ?? `MCP 错误 ${message.error.code ?? ''}`));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    return this.send(method, params, false);
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.send(method, params, true) as Promise<void>;
  }

  private send(method: string, params: unknown, notification: boolean): Promise<unknown> {
    if (!this.child?.stdin?.writable) return Promise.reject(new Error(`MCP 提供方 ${this.opts.id} 通道不可用`));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }) + '\n';
    if (notification) {
      this.child.stdin.write(payload);
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 提供方 ${this.opts.id} 的 ${method} 超时（${this.opts.timeoutMs ?? 10_000}ms）`));
      }, this.opts.timeoutMs ?? 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(payload);
    });
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const result = await this.request('tools/list', {}) as { tools?: unknown };
    if (!Array.isArray(result?.tools)) return [];
    return result.tools.flatMap(tool => {
      if (!tool || typeof tool !== 'object' || typeof (tool as { name?: unknown }).name !== 'string') return [];
      return [tool as McpToolDescriptor];
    });
  }

  callTool(name: string, args: unknown): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args ?? {} });
  }

  close(): void {
    if (this.child && !this.child.killed) this.child.kill();
    this.failAll(new Error(`MCP 提供方 ${this.opts.id} 已关闭`));
    this.child = null;
  }
}
