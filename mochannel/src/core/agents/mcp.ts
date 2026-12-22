// 外部 agent 的接入方式①：对方按《墨家族MCP接入规范》提供一个 MCP 服务（标准输入输出）。
// 墨渠启动它 → 列工具 → 确认有 mofamily_agent_run → 用 mofamily_agent_run 把问题交过去、把回答拿回来。
// 对方没有这个工具时如实报出它实际有哪些工具，不去猜别的工具名。
// 连接按 agent 复用；被中止或超时的那一次调用连同整个进程一起结束，下次调用重新启动。

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  MOFAMILY_AGENT_INFO_TOOL, MOFAMILY_AGENT_RUN_TOOL, MOFAMILY_MCP_PROTOCOL_VERSION,
  parseMofamilyAgentInfo, parseMofamilyAgentRunResult, type MofamilyAgentInfo,
} from '@mofamily/kernel';
import { DEFAULT_AGENT_TIMEOUT_MS, type AgentProfile, type AgentRunInput, type AgentRunOptions, type AgentRunResult, type McpAgentConfig } from './types.ts';

/** 「测试」与「启动」得到的信息：对方报的名字、版本、能做的步骤，以及它实际提供的工具名。 */
export interface AgentMcpProbe {
  info: MofamilyAgentInfo;
  tools: string[];
  elapsedMs: number;
  /** 对方在标准错误里写的内容（末尾一小段），测试结果里给用户看。 */
  stderrTail: string;
}

/** 握手（启动、列工具、读能力）每一步的最长等待；回答问题用调用方给的时限。 */
export const HANDSHAKE_TIMEOUT_MS = 20_000;
/** 标准错误只留末尾这一段，用来在失败时说明原因（不把对方的密钥或长日志带进任务记录）。 */
const STDERR_TAIL = 600;
const RESULT_LIMIT = 2_000_000;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
}

function errorOf(agent: AgentProfile, reason: string): Error {
  return new Error(`外部 agent「${agent.name}」没有回应（${reason}）`);
}

/** 结束一个子进程和它带起来的所有下级进程（Windows 上只杀父进程会留下孤儿）。 */
export function killProcessTree(child: ChildProcess): void {
  if (child.pid && process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
  } else child.kill();
}

/** 启动命令找不到时的指引：Windows 上 npx/npm 这类 .cmd 垫片不经 shell 启动不了，也不该经 shell 启动（防注入）。 */
export function launchFailure(agent: AgentProfile, command: string, detail: string): Error {
  return errorOf(agent, `启动命令失败：${detail}。命令要能直接启动——写 node 或 .exe 的完整路径；npx、npm 这类 .cmd 垫片请改写成「node 加脚本路径」`);
}

/** 把 tools/call 的结果读成回答：优先读结构化字段，其次把文本内容当作 JSON，最后把文本原样当作回答。 */
function readToolResult(agent: AgentProfile, value: unknown): AgentRunResult {
  if (!value || typeof value !== 'object') throw errorOf(agent, 'mofamily_agent_run 的返回不是一份对象');
  const result = value as { content?: unknown; structuredContent?: unknown; isError?: boolean };
  const structured = parseMofamilyAgentRunResult(result.structuredContent);
  if (structured) return structured;
  const parts = Array.isArray(result.content)
    ? result.content.flatMap(item => item && typeof item === 'object' && (item as { type?: unknown }).type === 'text' && typeof (item as { text?: unknown }).text === 'string' ? [String((item as { text: string }).text)] : [])
    : [];
  const text = parts.join('\n').trim();
  if (result.isError) throw errorOf(agent, `它报告自己做不了：${text || '（没有给出原因）'}`);
  for (const piece of parts) {
    try {
      const parsed = parseMofamilyAgentRunResult(JSON.parse(piece));
      if (parsed) return parsed;
    } catch { /* 不是 JSON，按纯文本处理 */ }
  }
  if (text) return { content: text.slice(0, RESULT_LIMIT) };
  throw errorOf(agent, 'mofamily_agent_run 的返回里没有回答正文（content 为空或结构不对）');
}

class AgentMcpConnection {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';
  stderrTail = '';
  /** 进程已经不在了（退出、被结束）——连接池据此丢弃它，下次重新启动。 */
  dead = false;

  private readonly agent: AgentProfile;
  private readonly env: NodeJS.ProcessEnv;
  private readonly config: McpAgentConfig;

  constructor(agent: AgentProfile, env: NodeJS.ProcessEnv) {
    this.agent = agent;
    this.env = env;
    this.config = agent.config as unknown as McpAgentConfig;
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
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      const trimmed = line.trim();
      if (!trimmed) continue;
      let message: JsonRpcMessage;
      try { message = JSON.parse(trimmed) as JsonRpcMessage; } catch { continue; }
      if (typeof message.id !== 'number') continue; // 通知（对方主动发来的消息）墨渠不处理
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(errorOf(this.agent, `MCP 错误 ${message.error.code ?? ''}：${message.error.message ?? '对方没有说明原因'}`));
      else pending.resolve(message.result);
    }
  }

  private request(method: string, params: unknown, timeoutMs: number, onTimeout: () => void): Promise<unknown> {
    if (!this.child?.stdin?.writable) return Promise.reject(errorOf(this.agent, `通道不可用，发不出 ${method}（进程没有启动或已经退出）`));
    if (this.buffer.length > 8_000_000) return Promise.reject(errorOf(this.agent, '对方发来的单条消息过大，墨渠读不完'));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        onTimeout();
        reject(errorOf(this.agent, `在限定时间内没有返回（${Math.round(timeoutMs / 1000)} 秒，等的是 ${method}）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(payload, error => {
        if (!error) return;
        this.pending.delete(id);
        clearTimeout(timer);
        reject(errorOf(this.agent, `写不进对方的标准输入（${error.message}）`));
      });
    });
  }

  private spawnChild(): void {
    const child = spawn(this.config.command, this.config.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: this.env });
    this.child = child;
    this.dead = false;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.consume(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL); });
    child.stdin?.on('error', () => { /* 对方已退出：结果由 exit 分支给出 */ });
    child.on('error', (error: NodeJS.ErrnoException) => {
      this.dead = true;
      this.failAll(launchFailure(this.agent, this.config.command, error.message));
    });
    child.on('exit', (code, signal) => {
      this.dead = true;
      this.failAll(errorOf(this.agent, `进程已经退出（退出码 ${code ?? signal ?? '未知'}）${this.stderrTail.trim() ? `；它在错误输出里写的是：${this.stderrTail.trim().slice(-300)}` : ''}`));
    });
  }

  /** 启动并握手：initialize → initialized 通知 → tools/list → mofamily_agent_info。
   *  capMs：握手每一步的等待上限（正式调用时不超过这次调用的时限）。 */
  async start(signal?: AbortSignal, capMs: number = HANDSHAKE_TIMEOUT_MS): Promise<AgentMcpProbe> {
    const began = Date.now();
    const waitMs = Math.min(HANDSHAKE_TIMEOUT_MS, capMs);
    this.spawnChild();
    const onAbort = (): void => this.close();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.request('initialize', {
        protocolVersion: MOFAMILY_MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'mochannel', version: '0.1.0' },
      }, waitMs, () => this.close());
      this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
      const listed = await this.request('tools/list', {}, waitMs, () => this.close()) as { tools?: unknown };
      const tools = Array.isArray(listed?.tools)
        ? listed.tools.flatMap(tool => tool && typeof tool === 'object' && typeof (tool as { name?: unknown }).name === 'string' ? [String((tool as { name: string }).name)] : [])
        : [];
      if (!Array.isArray(listed?.tools)) throw errorOf(this.agent, 'tools/list 的返回里没有 tools 列表');
      if (!tools.includes(MOFAMILY_AGENT_RUN_TOOL)) {
        throw errorOf(this.agent, `它没有提供 ${MOFAMILY_AGENT_RUN_TOOL}（按《墨家族MCP接入规范》必须提供）。它实际提供的工具：${tools.length ? tools.join('、') : '一个也没有'}`);
      }
      const infoResult = await this.request('tools/call', { name: MOFAMILY_AGENT_INFO_TOOL, arguments: {} }, waitMs, () => this.close()) as { content?: unknown; isError?: boolean; structuredContent?: unknown };
      const info = readInfo(infoResult);
      if (!info) throw errorOf(this.agent, `${MOFAMILY_AGENT_INFO_TOOL} 的返回不符合规范（要有不为空的 name、version 和至少一项 steps）`);
      return { info, tools, elapsedMs: Date.now() - began, stderrTail: this.stderrTail.trim().slice(-300) };
    } catch (error) {
      this.close();
      signal?.removeEventListener('abort', onAbort);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 把问题交给 mofamily_agent_run。超时或被中止都结束整个进程，不让它挂着继续算。 */
  async run(input: AgentRunInput, timeoutMs: number, signal?: AbortSignal): Promise<AgentRunResult> {
    if (!this.child || this.dead) throw errorOf(this.agent, '连接已经断开，需要重新启动');
    if (signal?.aborted) throw new Error('任务已停止');
    const onAbort = (): void => this.close();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await this.request('tools/call', {
        name: MOFAMILY_AGENT_RUN_TOOL,
        arguments: { request: { step: input.step, skill: input.skill, messages: input.messages, ...(input.temperature !== undefined ? { temperature: input.temperature } : {}) }, timeout_ms: timeoutMs },
      }, timeoutMs, () => this.close()) as { content?: unknown; isError?: boolean; structuredContent?: unknown };
      return readToolResult(this.agent, result);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  close(): void {
    const child = this.child;
    this.child = null;
    if (child && !this.dead) killProcessTree(child);
    this.dead = true;
    this.failAll(errorOf(this.agent, '连接已关闭'));
  }
}

function readInfo(value: unknown): MofamilyAgentInfo | null {
  if (!value || typeof value !== 'object') return null;
  const result = value as { content?: unknown; structuredContent?: unknown };
  const direct = parseMofamilyAgentInfo(result.structuredContent);
  if (direct) return direct;
  const parts = Array.isArray(result.content) ? result.content : [];
  for (const item of parts) {
    const text = item && typeof item === 'object' && (item as { type?: unknown }).type === 'text' ? (item as { text?: unknown }).text : null;
    if (typeof text !== 'string') continue;
    try {
      const parsed = parseMofamilyAgentInfo(JSON.parse(text));
      if (parsed) return parsed;
    } catch { /* 不是 JSON */ }
  }
  return null;
}

// ── 连接池 ──

const connections = new Map<string, { key: string; connection: AgentMcpConnection }>();

function configKey(agent: AgentProfile): string {
  return `${agent.id}:${createHash('sha1').update(JSON.stringify(agent.config)).digest('hex').slice(0, 12)}`;
}

async function getConnection(agent: AgentProfile, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, timeoutMs: number): Promise<AgentMcpConnection> {
  const key = configKey(agent);
  const existing = connections.get(agent.id);
  if (existing?.connection.dead) { existing.connection.close(); connections.delete(agent.id); }
  else if (existing) {
    if (existing.key === key) return existing.connection;
    // 这个 agent 的启动参数改过了：旧连接还按旧参数在跑，结束它，按新参数重连。
    existing.connection.close();
    connections.delete(agent.id);
  }
  const connection = new AgentMcpConnection(agent, env);
  await connection.start(signal, timeoutMs);
  if (!connection.dead) connections.set(agent.id, { key, connection });
  return connection;
}

/** 「测试」的第一步：启动、握手，返回对方报上的能力。握手完就结束这个进程——不留后台连接。 */
export async function probeMcpAgent(agent: AgentProfile, options: Pick<AgentRunOptions, 'env' | 'signal'>): Promise<AgentMcpProbe> {
  const connection = new AgentMcpConnection(agent, options.env);
  try {
    return await connection.start(options.signal);
  } finally {
    connection.close();
  }
}

/** 运行：复用连接（没有就启动），把问题交给对方的 mofamily_agent_run。 */
export async function runMcpAgent(agent: AgentProfile, input: AgentRunInput, options: AgentRunOptions): Promise<AgentRunResult> {
  const connection = await getConnection(agent, options.env, options.signal, options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS);
  return connection.run(input, options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS, options.signal);
}

/** 关闭某个 agent 的连接（配置改过、被删除、测试之后）。 */
export function closeAgentConnection(agentId: string): void {
  const existing = connections.get(agentId);
  if (existing) { existing.connection.close(); connections.delete(agentId); }
}

/** 关闭全部连接（应用退出时）。 */
export function closeAllAgentConnections(): void {
  for (const existing of connections.values()) existing.connection.close();
  connections.clear();
}
