// M4 墨渠 HTTP 能力端点：仅绑定 127.0.0.1，Bearer 一次一发 + 版本信封。
// 对外只开放接入与只读查询；决策门仍由用户在墨渠 UI 完成，agent 不能代为同意。

import http from 'node:http';
import path from 'node:path';
import { FAMILY_API, FamilyError, atomicWrite, bearerOf, envelope, newToken, tokenEquals } from '@mofamily/kernel';
import type { ChannelStore } from './store.ts';
import type { PipelineControllers } from './pipeline.ts';

export interface EndpointHandle {
  port: number;
  close(): Promise<void>;
}

export async function ensureEndpointToken(tokenFile: string): Promise<string> {
  const existing = (await fsRead(tokenFile)).trim();
  if (existing) return existing;
  const token = newToken();
  await atomicWrite(tokenFile, token);
  return token;
}

async function fsRead(file: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile(file, 'utf8').catch(() => '');
}

function taskPayload(store: ChannelStore, id: string): Record<string, unknown> {
  const task = store.task(id);
  if (!task) throw new FamilyError('任务不存在', 404, 'not_found');
  return {
    task,
    points: store.pointsOf(id),
    references: store.referencesOf(id),
    deliverables: store.deliverablesOf(id),
  };
}

async function route(store: ChannelStore, pipeline: PipelineControllers, method: string, pathname: string, query: URLSearchParams, body: unknown): Promise<Record<string, unknown>> {
  // 路径与内核 contracts.ts 里声明的墨渠接口保持同一份常量（familyApi.mochannel 即按此调用）。
  if (method === 'GET' && pathname === FAMILY_API.mochannel.health) return Promise.resolve({ ok: true, product: 'mochannel', capabilities: ['content-ingest', 'channel-query'] });
  if (method === 'POST' && pathname === FAMILY_API.mochannel.ingest) {
    const value = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const sources = Array.isArray(value.sources) ? value.sources : value.source;
    const input = Array.isArray(sources) ? sources : [sources];
    if (!input.length || input.some(item => typeof item !== 'string' || !item.trim())) throw new FamilyError('source 或 sources 必填', 400, 'invalid_request');
    try {
      return await pipeline.run(input as string[]).then(result => ({ ...result, queued: true }));
    } catch (error) {
      throw new FamilyError((error as Error).message, 400, 'invalid_request');
    }
  }
  if (method === 'GET' && pathname === '/channel/tasks') {
    const limit = Math.min(50, Math.max(1, Number(query.get('limit')) || 20));
    return Promise.resolve({ tasks: store.recentTasks(limit) });
  }
  const taskMatch = /^\/channel\/tasks\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && taskMatch) return Promise.resolve(taskPayload(store, decodeURIComponent(taskMatch[1])));
  const refMatch = /^\/channel\/references\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && refMatch) {
    const id = decodeURIComponent(refMatch[1]);
    if (!store.task(id)) throw new FamilyError('任务不存在', 404, 'not_found');
    return Promise.resolve({ task_id: id, owner: 'mochannel', edges: store.referencesOf(id) });
  }
  throw new FamilyError(method === 'POST' && pathname.startsWith('/channel/tasks/') ? '决策只能由用户在墨渠中完成' : '未知端点', method === 'POST' && pathname.startsWith('/channel/tasks/') ? 403 : 404, 'not_found');
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 64 * 1024) throw new FamilyError('请求体超过 64KB', 413, 'body_too_large');
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new FamilyError('请求体不是合法 JSON', 400, 'invalid_json'); }
}

export async function startChannelEndpoints(opts: {
  store: ChannelStore;
  pipeline: PipelineControllers;
  dataDir: string;
  port?: number;
  portEnd?: number;
  token?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<EndpointHandle> {
  const env = opts.env ?? process.env;
  if (!opts.token) opts.token = await ensureEndpointToken(path.join(opts.dataDir, 'token'));
  const { chmod } = await import('node:fs/promises');
  await chmod(path.join(opts.dataDir, 'token'), 0o600).catch(() => {});
  const startPort = opts.port ?? Number(env.MOCHANNEL_HTTP_PORT || 31340);
  const endPort = opts.portEnd ?? Number(env.MOCHANNEL_HTTP_PORT_END || startPort + 19);
  const listen = (port: number): Promise<EndpointHandle> => new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void (async () => {
        try {
          const token = bearerOf(req.headers.authorization);
          if (!opts.token || !token || !tokenEquals(token, opts.token)) throw new FamilyError('令牌缺失或不匹配', 401, 'unauthorized');
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const body = req.method === 'POST' ? await readBody(req) : {};
          const payload = await route(opts.store, opts.pipeline, req.method ?? 'GET', url.pathname, url.searchParams, body);
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope(payload)));
        } catch (error) {
          const family = error instanceof FamilyError ? error as FamilyError & { status: number; code: string } : null;
          res.writeHead(family?.status ?? 500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(envelope({ error: { code: family?.code ?? 'internal', message: family?.message ?? '内部错误' } })));
        }
      })();
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        port: typeof address === 'object' && address ? address.port : port,
        close: () => new Promise(resolveClose => {
          server.close(() => resolveClose());
          server.closeAllConnections();
        }),
      });
    });
  });
  return (async () => {
    let lastError: unknown;
    for (let port = startPort; port <= endPort; port++) {
      try { return await listen(port); } catch (error) { lastError = error; }
    }
    throw lastError instanceof Error ? lastError : new Error('墨渠端点号段无可用端口');
  })();
}
