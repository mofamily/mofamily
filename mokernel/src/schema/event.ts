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
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.event,
  };
}
