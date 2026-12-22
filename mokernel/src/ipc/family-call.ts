// 家族产品间 HTTP 调用原语（蓝图 §六 统一内核的职责）：发现（registry）+ 鉴权（token 文件）
// + 调用（Bearer）一步到位。任何家族产品要调用兄弟产品的 HTTP 端点，走这一个函数——
// 不再各自拼 URL/读令牌/猜端口（registry 是端口唯一真源）。
// 令牌文件约定：<familyRoot>/<productId>/token（mokb/molens 已按此落地）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { list } from '../capability/registry.ts';
import { productDir } from '../fs/paths.ts';
import { FamilyError, verifyEnvelope } from './prepare.ts';

export interface FamilyCallOptions {
  /** 目标产品 id（registry 分片 id，如 'mokb'）。 */
  productId: string;
  /** 端点路径（含 query，如 '/api/stats?x=1'）。 */
  path: string;
  method?: 'GET' | 'POST' | 'DELETE';
  /** JSON body（POST 时发送）。 */
  body?: unknown;
  env?: NodeJS.ProcessEnv;
  /** 端点超时（默认 8s——家族端点都是本机快操作）。 */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** registry 条目最大年龄（默认 120s——过期分片视为不在线）。 */
  maxAgeMs?: number;
  /** 调用方的取消信号（如任务硬中断）：与超时信号合并，任一触发即中断请求。 */
  signal?: AbortSignal;
}

export interface FamilyRequestResult {
  ok: boolean;
  status: number;
  /** 响应为 JSON 时的解析结果（成功与失败都带；非 JSON 响应为 undefined）。 */
  json?: unknown;
  /** 失败原因（发现失败/令牌不可读/HTTP 非 2xx/网络错误）。 */
  error?: string;
}

export interface FamilyCallResult extends FamilyRequestResult {
  /** 2xx 时的信封载荷（已校验版本信封）。 */
  json?: unknown;
}

async function discover(productId: string, env: NodeJS.ProcessEnv, maxAgeMs: number): Promise<{ port: number; token: string } | { error: string }> {
  const entries = await list({ env, maxAgeMs });
  const manifest = entries.find((m: { id: string }) => m.id === productId);
  if (!manifest || !(manifest.port > 0)) {
    return { error: `registry 中没有 ${productId} 的活跃端点（对方可能未运行）` };
  }
  const tokenFile = typeof manifest.dataDir === 'string' && manifest.dataDir.trim()
    ? path.join(manifest.dataDir, 'token')
    : path.join(productDir(productId, env), 'token');
  const token = (await fs.readFile(tokenFile, 'utf8').catch(() => '')).trim();
  if (!token) {
    return { error: `${productId} 的令牌文件不可读（${tokenFile}）——对方可能从未以真实数据目录启动` };
  }
  return { port: manifest.port, token };
}

function errorDetail(json: unknown, text: string): string {
  const body = (json && typeof json === 'object' ? json : {}) as { error?: { message?: string }; payload?: { error?: { message?: string } } };
  return body.payload?.error?.message ?? body.error?.message ?? text.slice(0, 160);
}

/**
 * 发现 + 鉴权 + 请求，原样返回 JSON（不校验信封）。
 * 用于 OpenAI 兼容端点（墨桥 /v1/*）与无法保证信封的存量端点；信封端点请用 familyCall。
 */
export async function familyRequest(opts: FamilyCallOptions): Promise<FamilyRequestResult> {
  try {
    const target = await discover(opts.productId, opts.env ?? process.env, opts.maxAgeMs ?? 120_000);
    if ('error' in target) return { ok: false, status: 0, error: target.error };
    const signals: AbortSignal[] = [AbortSignal.timeout(opts.timeoutMs ?? 8000)];
    if (opts.signal) signals.push(opts.signal);
    const res = await (opts.fetchImpl ?? globalThis.fetch)(`http://127.0.0.1:${target.port}${opts.path}`, {
      method: opts.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${target.token}`,
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.any(signals),
    });
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应原样带 text 不解析 */ }
    if (!res.ok) return { ok: false, status: res.status, json, error: `HTTP ${res.status}：${errorDetail(json, text)}` };
    return { ok: true, status: res.status, json };
  } catch (error) {
    return { ok: false, status: 0, error: (error as Error).message };
  }
}

/** 发现 + 鉴权 + 请求 + 版本信封校验：信封端点（家族各产品的 /family、/api、/ledger、/channel）统一入口。 */
export async function familyCall(opts: FamilyCallOptions): Promise<FamilyCallResult> {
  const result = await familyRequest(opts);
  if (!result.ok) return result;
  try {
    return { ok: true, status: result.status, json: verifyEnvelope(result.json) };
  } catch (error) {
    const detail = error instanceof FamilyError ? error.message : '响应不是合法版本信封';
    return { ok: false, status: result.status, json: result.json, error: `协议校验失败：${detail}` };
  }
}
