// 账本 HTTP 端点（T3.2，家族首个落地的 mokernel ipc 端点）：
// 127.0.0.1 + Bearer 令牌 + 版本化信封——与墨桥 service 层同一套纪律的提炼落地。
// 只读两个 GET：/ledger/health（墨枢消费）与 /ledger/summary（家族任意产品消费）。
// 端点是锦上添花：监听失败（端口被占）只降级记日志，UI 与采集不受影响。

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { acquireProcessLock, atomicWrite, FamilyError, bearerOf, tokenEquals, envelope, newToken } from '@mofamily/kernel';
import type { Ledger, SummaryOptions } from './ledger.ts';

export interface EndpointHandle {
  port: number;
  close(): Promise<void>;
}

/** 令牌一次一发：文件存在则读，否则生成并写（0600 语义在 Windows 上尽力而为）。 */
export async function ensureToken(tokenFile: string): Promise<string> {
  const lock = await acquireProcessLock(tokenFile);
  try {
    const existing = await fs.readFile(tokenFile, 'utf8').catch(() => '');
    if (existing.trim()) {
      await fs.chmod(tokenFile, 0o600);
      return existing.trim();
    }
    const token = newToken();
    await fs.mkdir(path.dirname(tokenFile), { recursive: true });
    await atomicWrite(tokenFile, token, { mode: 0o600 });
    await fs.chmod(tokenFile, 0o600);
    return token;
  } finally {
    lock.release();
  }
}

function clampInt(value: string | null, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function asDay(value: string | null): string | undefined {
  return value && (/^\d{4}-\d{2}-\d{2}$/.test(value) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) ? value : undefined;
}

/** 路由：GET only；query 解析在 handler 内做。返回 payload 交信封包装。 */
function route(ledger: Ledger, pathname: string, query: URLSearchParams, healthThreshold = 0.9): Record<string, unknown> {
  if (pathname === '/ledger/health') {
    return ledger.health(clampInt(query.get('windowHours'), 24, 1, 24 * 365), healthThreshold) as unknown as Record<string, unknown>;
  }
  if (pathname === '/ledger/summary') {
    const opts: SummaryOptions = {
      days: clampInt(query.get('days'), 7, 0, 3650),
      from: asDay(query.get('from')),
      to: asDay(query.get('to')),
      upstream: query.get('upstream') || undefined,
      software: query.get('software') || undefined,
      model: query.get('model') || undefined,
      source: query.get('source') || undefined,
      status: query.get('status') === 'ok' || query.get('status') === 'failed' ? query.get('status') as 'ok' | 'failed' : 'all',
      breakdownBySource: query.get('breakdownBySource') === '1' || query.get('breakdownBySource') === 'true',
    };
    return ledger.summary(opts) as unknown as Record<string, unknown>;
  }
  if (pathname === '/ledger/credits') {
    return { snapshots: ledger.creditSnapshots(), events: ledger.creditEvents(clampInt(query.get('limit'), 200, 1, 1000)) };
  }
  throw new FamilyError(`未知端点：${pathname}`, 404, 'not_found');
}

/**
 * 端点服务器。返回实际监听端口（port 传 0 时为系统分配，测试用）。
 * 路由抛 FamilyError → 对应 HTTP status + 稳定 code；未知异常 → 500 兜底，不泄露栈。
 */
export function startLedgerEndpoints(opts: { ledger: Ledger; port: number; portEnd?: number; token: string; healthThreshold?: number }): Promise<EndpointHandle> {
  const listen = (port: number): Promise<EndpointHandle> => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (req.method !== 'GET') throw new FamilyError('只支持 GET', 405, 'method_not_allowed');
      const token = bearerOf(req.headers.authorization);
      if (!token || !tokenEquals(token, opts.token)) {
        throw new FamilyError('令牌缺失或不匹配', 401, 'unauthorized');
      }
      const payload = route(opts.ledger, url.pathname, url.searchParams, opts.healthThreshold);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envelope(payload)));
    } catch (error) {
      // FamilyError 的 status/code 是 Object.assign 挂的运行时属性——类型收窄后取用
      const family = error instanceof FamilyError ? (error as FamilyError & { status: number; code: string }) : null;
      const status = family?.status ?? 500;
      const code = family?.code ?? 'internal';
      const message = family?.message ?? '内部错误';
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envelope({ error: { code, message } })));
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        port: actualPort,
        close: () => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }),
      });
    });
  });
  };
  const end = Math.max(opts.port, opts.portEnd ?? opts.port);
  return (async () => {
    let lastError: unknown;
    for (let port = opts.port; port <= end; port++) {
      try {
        return await listen(port);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('账本端点号段无可用端口');
  })();
}
