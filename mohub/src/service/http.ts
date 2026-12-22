import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { envelope, bearerOf, tokenEquals, normalizeSkillPack, FamilyError } from '@mofamily/kernel';
import type { FamilyAdapter, ProbeResult, AgentStatus } from '@mofamily/kernel';
import { DispatchSchema, classifyTaskType } from './dispatch-schema.ts';
import { appendBoard, readBoard, type BoardEntry, type DispatchHost } from './dispatch-engine.ts';
import { listMomemoPacks, loadPackText } from './pack.ts';
import { addTemplate, readTemplates, removeTemplate } from './templates.ts';
import { readQuota, setQuota, canTake, type QuotaLevel } from './quota.ts';

/** MCP 网关运行时（由 mofamily-mcp 提供）：墨枢 HTTP 层只依赖这个最小接口，避免编译期硬耦合。 */
export interface McpRuntimeLike {
  listTools(): Array<{ name: string; title?: string; description?: string; inputSchema?: Record<string, unknown>; [key: string]: unknown }>;
  callTool(name: string, args: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean; [key: string]: unknown }>;
  status(): { providers: unknown[]; tools: unknown[] };
  close?(): Promise<void>;
}

export interface MoHubHttpOptions {
  adapters: Record<string, FamilyAdapter>;
  token: string;
  version?: string;
  boardFile: string;
  quotaPath: string;
  templatesPath: string;
  packsDir: string;
  host: DispatchHost | null;
  port?: number;
  /** 内嵌 MCP 网关运行时；未注入时 /api/mcp/* 返回 503（不假装可用）。 */
  mcpRuntime?: McpRuntimeLike | null;
}

export interface MoHubHttpHandle {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

function send(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(envelope(payload)));
}

async function bodyOf(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new FamilyError('请求体超过 1MB', 413, 'body_too_large');
    chunks.push(Buffer.from(chunk));
  }
  try {
    const doc = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc as Record<string, unknown> : {};
  } catch { throw new FamilyError('请求体不是合法 JSON'); }
}

export async function createMoHubHttp(opts: MoHubHttpOptions): Promise<MoHubHttpHandle> {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith('/api/')) throw new FamilyError('端点不存在', 404, 'not_found');
      if (!tokenEquals(bearerOf(req.headers.authorization) ?? '', opts.token)) {
        throw new FamilyError('令牌缺失或不匹配', 401, 'unauthorized');
      }
      const method = req.method ?? 'GET';
      const route = url.pathname.slice(5);
      const adapter = (software: string): FamilyAdapter => {
        const found = opts.adapters[software];
        if (!found) throw new FamilyError(`未知软件：${software}`, 404, 'unknown_software');
        return found;
      };
      let payload: unknown;
      if (route === 'health' && method === 'GET') payload = { id: 'mohub', version: opts.version ?? '0.1.0', status: 'ok' };
      // ── MCP 网关内嵌（2026-12-09 #305）：工具清单/调用/提供方状态走同一份 mofamily-mcp runtime ──
      // runtime 未加载（mofamily-mcp 不可用）时如实 503，不伪造空清单。
      else if (route === 'mcp/tools' && method === 'GET') {
        if (!opts.mcpRuntime) throw new FamilyError('MCP 网关未启用（mofamily-mcp 运行时不可用）', 503, 'mcp_unavailable');
        payload = { tools: opts.mcpRuntime.listTools() };
      } else if (route === 'mcp/call' && method === 'POST') {
        if (!opts.mcpRuntime) throw new FamilyError('MCP 网关未启用（mofamily-mcp 运行时不可用）', 503, 'mcp_unavailable');
        const body = await bodyOf(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new FamilyError('name 必填', 400, 'invalid_request');
        payload = await opts.mcpRuntime.callTool(name, body.arguments ?? {});
      } else if (route === 'mcp/status' && method === 'GET') {
        if (!opts.mcpRuntime) throw new FamilyError('MCP 网关未启用（mofamily-mcp 运行时不可用）', 503, 'mcp_unavailable');
        payload = opts.mcpRuntime.status();
      }
      else if (route === 'probes' && method === 'GET') payload = Object.fromEntries(await Promise.all(Object.entries(opts.adapters).map(async ([id, a]) => [id, await Promise.race([a.probe(), new Promise<ProbeResult>((_, reject) => setTimeout(() => reject(new Error('probe 超时')), 10_000))])])));
      else if (route === 'sessions' && method === 'GET') payload = Object.fromEntries(await Promise.all(Object.entries(opts.adapters).map(async ([id, a]) => [id, await a.sessions({ limit: 50, signal: AbortSignal.timeout(10_000) })])));
      else if (route === 'status' && method === 'GET') payload = Object.fromEntries(await Promise.all(Object.entries(opts.adapters).map(async ([id, a]) => [id, await Promise.race([a.status(), new Promise<AgentStatus>((_, reject) => setTimeout(() => reject(new Error('status 超时')), 10_000))])])));
      else if (route === 'dispatch' && method === 'POST') {
        const body = await bodyOf(req);
        if (!opts.host) throw new FamilyError('独立服务未注入桌面宿主，不能执行 shell/clipboard 派发', 503, 'dispatch_host_unavailable');
        const software = String(body.software ?? '');
        // 积分感知调度（V17 审查 P0）：余量紧张档禁止重活派发——canTake 从推荐层延伸到执行层。
        const quotaDoc = await readQuota(opts.quotaPath);
        const quotaLevel = quotaDoc[software]?.level ?? 'normal';
        const command = (body.command && typeof body.command === 'object' ? body.command : {}) as Record<string, unknown>;
        const parsed = DispatchSchema({ ...command, memoryPack: undefined });
        // N-1 修复：HTTP 派发忽略客户端 taskType，强制服务端分类——防止标 light 绕过 quota 拦截
        parsed.taskType = classifyTaskType(parsed.instruction);
        if (!canTake(parsed.taskType ?? 'light', quotaLevel)) {
          throw new FamilyError(`余量紧张（${quotaLevel}），已拦截重活派发。轻活不受限制；如需强制派发请先调整余量档位。`, 403, 'quota_blocked');
        }
        const packFile = typeof command.packFile === 'string' && command.packFile.trim() ? command.packFile.trim() : null;
        const memoryPack = packFile ? await loadPackText(packFile, opts.packsDir) : undefined;
        const outcome = await adapter(software).dispatch(parsed);
        await appendBoard(opts.boardFile, {
          time: new Date().toISOString(), software, project: parsed.project, instruction: parsed.instruction,
          channel: String(outcome.channel ?? 'none'), state: outcome.ok ? 'delivered' : 'failed', error: 'error' in outcome ? outcome.error : undefined,
          pack: packFile ? packFile.split(/[\\/]/).pop() : undefined,
        });
        payload = outcome;
      } else if (route === 'board' && method === 'GET') payload = await readBoard(opts.boardFile);
      else if (route === 'packs' && method === 'GET') payload = await listMomemoPacks(opts.packsDir);
      else if (route === 'templates' && method === 'GET') payload = await readTemplates(opts.templatesPath);
      else if (route === 'templates' && method === 'POST') {
        const body = await bodyOf(req);
        if (typeof body.name !== 'string' || typeof body.instruction !== 'string') throw new FamilyError('name/instruction 须为字符串');
        payload = await addTemplate(body.name, body.instruction, opts.templatesPath);
      } else if (route.startsWith('templates/') && method === 'DELETE') payload = await removeTemplate(decodeURIComponent(route.slice(10)), opts.templatesPath);
      else if (route === 'quota' && method === 'GET') payload = await readQuota(opts.quotaPath);
      else if (route === 'quota' && method === 'PUT') {
        const body = await bodyOf(req);
        const software = String(body.software ?? '');
        const level = String(body.level ?? '') as QuotaLevel;
        if (!['plenty', 'normal', 'tight'].includes(level)) throw new FamilyError('非法余量档位');
        payload = await setQuota(software, level, opts.quotaPath);
      } else if (route.startsWith('memory/')) {
        const software = route.slice(7);
        const memory = adapter(software).memory();
        if (method === 'GET') payload = await memory.read();
        else if (method === 'POST') {
          const body = await bodyOf(req);
          if (!Array.isArray(body.entries)) throw new FamilyError('entries 须为数组');
          payload = await memory.write(body.entries);
        } else throw new FamilyError('方法不允许', 405, 'method_not_allowed');
      } else if (route.startsWith('skills/')) {
        const software = route.slice(7);
        const skills = adapter(software).skills();
        if (method === 'GET') payload = await skills.list();
        else if (method === 'POST') {
          const body = await bodyOf(req);
          payload = await skills.install(normalizeSkillPack(body.pack), String(body.target ?? ''), { signal: AbortSignal.timeout(30_000) });
        } else if (method === 'DELETE') {
          const body = await bodyOf(req);
          payload = await skills.uninstall(normalizeSkillPack(body.pack), String(url.searchParams.get('target') ?? ''), { signal: AbortSignal.timeout(30_000) });
        }
        else throw new FamilyError('方法不允许', 405, 'method_not_allowed');
      } else throw new FamilyError('端点不存在', 404, 'not_found');
      send(res, 200, payload);
    } catch (error) {
      const known = error instanceof FamilyError ? error as FamilyError & { status: number; code: string } : new FamilyError((error as Error).message, 500, 'internal_error') as FamilyError & { status: number; code: string };
      send(res, known.status, { error: { code: known.code, message: known.message } });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server, port,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
