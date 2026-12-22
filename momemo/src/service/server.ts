// 墨忆只读检索 HTTP 服务（方案 A）：MCP 在墨忆运行时走这里，不再自己打开 memory.db。
// 纪律：127.0.0.1 + Bearer 令牌 + 版本化信封；写操作（命中计数）只由持有写锁的主进程执行。

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { FamilyError, bearerOf, envelope, newToken, tokenEquals } from '@mofamily/kernel';
import type { MemoryStore } from '../core/store.ts';
import type { VectorIndex } from '../core/vector.ts';
import { memorySearchTool, memoryStatsTool } from '../mcp/tools.ts';

export interface MomemoServiceHandle {
  port: number;
  close(): Promise<void>;
}

/** 令牌文件：registry 的 family-call 按 manifest.dataDir/token 读取，必须与 manifest 同源。 */
export async function ensureMomemoToken(dataDir: string): Promise<string> {
  await fs.mkdir(dataDir, { recursive: true });
  const tokenFile = path.join(dataDir, 'token');
  const existing = (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
  if (existing) return existing;
  const token = newToken();
  await fs.writeFile(tokenFile, token, { encoding: 'utf8', mode: 0o600 });
  return token;
}

function readBody(req: http.IncomingMessage, maxBytes = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new FamilyError('请求体过大', 413, 'payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, payload: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(envelope(payload)));
}

/** 启动墨忆服务。port=31310 被占用时传 0 由系统分配，真实端口写回 registry。 */
export async function startMomemoService(opts: {
  store: MemoryStore;
  vector: VectorIndex;
  dataDir: string;
  port: number;
  token: string;
}): Promise<MomemoServiceHandle> {
  const ctx = { store: opts.store, vector: opts.vector };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (!url.pathname.startsWith('/api/')) throw new FamilyError('未知端点', 404, 'not_found');
      const token = bearerOf(req.headers.authorization);
      if (!token || !tokenEquals(token, opts.token)) {
        throw new FamilyError('令牌缺失或不匹配', 401, 'unauthorized');
      }
      if (url.pathname === '/api/health') {
        if (req.method !== 'GET') throw new FamilyError('health 只支持 GET', 405, 'method_not_allowed');
        send(res, {
          ok: true,
          product: 'momemo',
          dataDir: opts.dataDir,
          capabilities: ['memory-search', 'memory-stats'],
        });
        return;
      }
      if (url.pathname === '/api/search') {
        if (req.method !== 'POST') throw new FamilyError('search 只支持 POST', 405, 'method_not_allowed');
        const raw = await readBody(req);
        const parsed = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
        const query = typeof parsed.query === 'string' ? parsed.query : '';
        const topk = typeof parsed.topk === 'number' ? parsed.topk : undefined;
        const project = typeof parsed.project === 'string' && parsed.project.trim() ? parsed.project.trim() : undefined;
        const software = typeof parsed.software === 'string' && parsed.software.trim() ? parsed.software.trim() : undefined;
        const includeArchived = parsed.includeArchived === true;
        const result = await memorySearchTool(ctx, query, { topk, project, software, includeArchived });
        // 命中计数是写操作——必须在持有写锁的主进程执行，不能放回 MCP 子进程。
        await opts.store.incrementHits(result.results.slice(0, 10).map(r => r.id)).catch(error => {
          console.error('[momemo] 命中计数写入失败（不影响检索结果）:', (error as Error).message);
        });
        send(res, result);
        return;
      }
      if (url.pathname === '/api/stats') {
        if (req.method !== 'GET') throw new FamilyError('stats 只支持 GET', 405, 'method_not_allowed');
        send(res, memoryStatsTool(ctx));
        return;
      }
      throw new FamilyError(`未知端点：${url.pathname}`, 404, 'not_found');
    } catch (error) {
      const family = error instanceof FamilyError ? (error as FamilyError & { status: number; code: string }) : null;
      const status = family?.status ?? 500;
      if (!res.headersSent) {
        send(res, { error: { code: family?.code ?? 'internal', message: family?.message ?? '内部错误' } }, status);
      } else {
        res.end();
      }
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : opts.port;
      resolve({
        port,
        close: () => new Promise<void>(resolveClose => { server.close(() => resolveClose()); }),
      });
    });
  });
}
