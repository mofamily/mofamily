// 调用事件：墨镜账本的一行——谁在什么时候用了哪个渠道的哪个模型、花了多少、成没成。
// tokens 缺失记 null 不猜数（上游字段差异由数据源适配层归一化，内核不做二次猜测）。

import { SCHEMA_VERSION } from './constants.ts';

export interface CallEvent {
  /** 发起方软件（SOFTWARE 取值）。 */
  software: string;
  model: string;
  /** 渠道（opencode/atomcode/sensenova...）。 */
  upstream: string;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number | null;
  ok: boolean;
  time: string;
  /** 失败分类（timeout/ratelimit/rejected/network/other）——ok=true 时为 null。 */
  category: string | null;
  /** 数据来源（bridge/mofang/...）。 */
  source: string;
  /** 额外幂等键（可选）：日聚合/累计值差额这类"同一时间戳、相同增量"的来源，
   *  仅靠整行内容 hash 会把两次真实不同的采集误判为重放。来源层把"上一次累计值→本次累计值"
   *  的跃迁描述放这里，重放字节相同仍幂等，不同跃迁不再丢账。 */
  dedupeKey?: string | null;
  /** 以下扩展字段全部可选：上游有就留，缺失记 null 不猜数（2026-12-24 墨镜重构）。 */
  httpStatus?: number | null;
  errorText?: string | null;
  tokensCacheRead?: number | null;
  tokensCacheWrite?: number | null;
  tokensReasoning?: number | null;
  sessionId?: string | null;
  callsReported?: number | null;
  costAmount?: number | null;
  costCurrency?: string | null;
  costBasis?: 'reported' | 'priced' | 'estimated' | null;
  /** 原始上报 JSON 字符串：保留未归一化字段，供溯源与未来再解析。 */
  rawPayload?: string | null;
  schema_version: number;
}

const CATEGORIES = new Set(['timeout', 'ratelimit', 'rejected', 'network', 'other']);

function asNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asISO(value: unknown): string {
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

function asText(value: unknown, max = 2000): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function asBasis(value: unknown): CallEvent['costBasis'] {
  return value === 'reported' || value === 'priced' || value === 'estimated' ? value : null;
}

export function normalizeCallEvent(input: unknown): CallEvent {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const ok = source.ok === true;
  const category = typeof source.category === 'string' && CATEGORIES.has(source.category) ? source.category : null;
  return {
    software: typeof source.software === 'string' && source.software ? source.software : 'unknown',
    model: typeof source.model === 'string' ? source.model : 'unknown',
    upstream: typeof source.upstream === 'string' && source.upstream ? source.upstream : 'unknown',
    tokensIn: asNumberOrNull(source.tokensIn ?? source.tokens_in),
    tokensOut: asNumberOrNull(source.tokensOut ?? source.tokens_out),
    latencyMs: asNumberOrNull(source.latencyMs ?? source.latency_ms),
    ok,
    time: asISO(source.time),
    category: ok ? null : (category ?? 'other'),
    source: typeof source.source === 'string' && source.source ? source.source : 'unknown',
    dedupeKey: typeof source.dedupeKey === 'string' && source.dedupeKey.trim() ? source.dedupeKey.trim().slice(0, 128) : null,
    httpStatus: asNumberOrNull(source.httpStatus ?? source.http_status ?? source.status),
    errorText: asText(source.errorText ?? source.error_text ?? source.error, 2000),
    tokensCacheRead: asNumberOrNull(source.tokensCacheRead ?? source.tokens_cache_read ?? source.cacheReadTokens),
    tokensCacheWrite: asNumberOrNull(source.tokensCacheWrite ?? source.tokens_cache_write ?? source.cacheWriteTokens),
    tokensReasoning: asNumberOrNull(source.tokensReasoning ?? source.tokens_reasoning ?? source.reasoningTokens),
    sessionId: asText(source.sessionId ?? source.session_id, 256),
    callsReported: asNumberOrNull(source.callsReported ?? source.calls_reported ?? source.calls),
    costAmount: asNumberOrNull(source.costAmount ?? source.cost_amount ?? source.cost),
    costCurrency: asText(source.costCurrency ?? source.cost_currency ?? source.currency, 16),
    costBasis: asBasis(source.costBasis ?? source.cost_basis),
    rawPayload: asText(source.rawPayload ?? source.raw_payload, 32_000),
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.event,
  };
}
