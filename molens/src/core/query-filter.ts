// 查询参数净化（纯函数）：把来自 IPC / HTTP 的**不可信输入**收敛成合法的 EventFilter / SummaryOptions。
// 设计意图：主进程 IPC 与账本 HTTP 端点共用同一套白名单口径——非法值一律回落默认，
// 不抛错、不把脏字符串带进 SQL 参数（whereOf 只接受已净化的 from/to/days）。

import type { EventFilter, SummaryOptions } from './ledger-types.ts';

/** 回看天数：接受数字或数字字符串；非有限数回落 fallback；结果夹在 [min, 3650]。 */
export function clampDays(input: unknown, fallback = 7, min = 1): number {
  const n = typeof input === 'number' ? input
    : typeof input === 'string' && input.trim() !== '' ? Number(input) : Number.NaN;
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), 3650) : fallback;
}

/** 整数夹取（HTTP 端点用）：非有限数回落 fallback，结果夹在 [min, max]。 */
export function clampInt(value: string | number | null | undefined, fallback: number, min: number, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 合法日期/时刻字符串（yyyy-MM-dd 或 yyyy-MM-ddTHH:mm[:ss[.SSS]]，且能被 Date 解析）才放行。 */
export function asDayString(input: unknown): string | undefined {
  return typeof input === 'string'
    && (/^\d{4}-\d{2}-\d{2}$/.test(input) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(input))
    && !Number.isNaN(new Date(input).getTime())
    ? input : undefined;
}

function textOrUndefined(input: unknown): string | undefined {
  return typeof input === 'string' && input.trim() ? input.trim() : undefined;
}

/** 明细/聚合通用过滤条件净化（limit 默认 200，最大 100000）。 */
export function sanitizeEventFilter(input: Record<string, unknown>): EventFilter {
  return {
    days: clampDays(input.days, 7, 0),
    from: asDayString(input.from),
    to: asDayString(input.to),
    upstream: textOrUndefined(input.upstream),
    software: textOrUndefined(input.software),
    model: textOrUndefined(input.model),
    source: textOrUndefined(input.source),
    status: input.status === 'ok' || input.status === 'failed' ? input.status : 'all',
    limit: typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.min(100000, Math.max(0, Math.round(input.limit))) : 200,
  };
}

/** 汇总查询参数净化：兼容旧调用 `summary(days)` 与选项对象两种形态。 */
export function sanitizeSummaryOptions(input: unknown): SummaryOptions {
  if (typeof input === 'number') return { days: clampDays(input, 7, 0) };
  if (!input || typeof input !== 'object') return { days: 7 };
  const raw = input as Record<string, unknown>;
  return {
    ...sanitizeEventFilter(raw),
    fillDays: raw.fillDays !== false,
    breakdownBySource: raw.breakdownBySource === true,
    cacheMode: raw.cacheMode === 'cached-only' ? 'cached-only' : 'all',
  };
}
