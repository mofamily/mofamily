// 家族进程间协议：本机端口 + Bearer 令牌 + 版本化信封。
// 令牌一次一发、只走 127.0.0.1——与墨桥 service 层同一套纪律的提炼。

import { randomBytes } from 'node:crypto';
import { SCHEMA_VERSION } from '../schema/constants.ts';

/** 协议错误：携带 HTTP 语义（status）与稳定 code，端点层直接映射为响应。 */
export class FamilyError extends Error {
  constructor(message: string, status = 400, code = 'invalid_request') {
    super(message);
    Object.assign(this, { status, code });
  }
}

/** 生成本机令牌（一次一发，只存数据目录 0600）。 */
export function newToken(): string {
  return randomBytes(32).toString('hex');
}

export interface Envelope<T> {
  v: number;
  ts: number;
  payload: T;
}

/** 构造信封：版本 + 时间戳 + 载荷。 */
export function envelope<T>(payload: T): Envelope<T> {
  return { v: SCHEMA_VERSION.envelope, ts: Date.now(), payload };
}

/**
 * 校验并解出信封载荷：版本一致、时间戳新鲜（防重放）、载荷存在。
 * 任何不合法都抛 FamilyError——含糊比报错危险。
 */
export function verifyEnvelope<T>(
  body: unknown,
  opts: { maxAgeMs?: number; version?: number } = {},
): T {
  const maxAgeMs = opts.maxAgeMs ?? 30_000;
  const version = opts.version ?? SCHEMA_VERSION.envelope;
  const source = (body && typeof body === 'object' && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!source) throw new FamilyError('信封缺失或不是对象');
  if (source.v !== version) throw new FamilyError(`协议版本不匹配：期望 ${version}`, 400, 'version_mismatch');
  const ts = typeof source.ts === 'number' ? source.ts : NaN;
  if (!Number.isFinite(ts)) throw new FamilyError('时间戳缺失', 400, 'bad_timestamp');
  if (Date.now() - ts > maxAgeMs) throw new FamilyError('信封已过期（重放？）', 401, 'stale_envelope');
  if (!('payload' in source)) throw new FamilyError('载荷缺失', 400, 'missing_payload');
  return source.payload as T;
}

/** 从 Authorization 头解出 Bearer 令牌；缺失/格式错返回 null。 */
export function bearerOf(authorization: string | undefined | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match ? match[1].trim() : null;
}

/** 常量时间令牌比较（防时序侧信道）。 */
export function tokenEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
