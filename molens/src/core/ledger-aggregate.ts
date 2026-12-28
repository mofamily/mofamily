// 账本**聚合纯函数**：把 EventRow[] 折成总量与多维聚合（按日/渠道/模型/接出方/来源/会话）。
// 从 ledger.ts 拆出：不碰 SQLite、不碰 I/O、不读系统时钟 —— 给定行集合，输出唯一确定，便于单测。
// 口径：成功率 = okCalls / calls；分位用最近邻（nearest-rank）；成本只统计有值行并单列 missingCost；
//       缓存命中率 = cacheTokens / (tokensIn + cacheTokens)；成本按 basis 分布计数。

import type { DimAggregate, EventRow, SourceBreakdown } from './ledger-types.ts';
import { localDay } from './ledger-time.ts';

/** 最近邻分位（nearest-rank）：无样本返回 null。 */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

/** 零值聚合（补零日 / 窗口内无数据时用）。 */
export function emptyAggregate(key: string): DimAggregate {
  return {
    key, calls: 0, okCalls: 0, successRate: 0, tokensIn: 0, tokensOut: 0,
    missingTokens: 0, p50: null, p95: null, costTotal: 0, missingCost: 0, costBasis: {},
    cacheTokens: 0, cacheHitRate: null,
  };
}

/** 把一组明细折成单个聚合（总量、成功率、延迟分位、成本与缓存口径）；breakdownBySource 时附带按来源分解。 */
export function aggregate(rows: EventRow[], breakdownBySource = false): Omit<DimAggregate, 'key'> {
  const sourceMap = breakdownBySource ? new Map<string, SourceBreakdown>() : null;
  const latencies: number[] = [];
  let okCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let missingTokens = 0;
  let costTotal = 0;
  let missingCost = 0;
  let cacheTokens = 0;
  const costBasis: Record<string, number> = {};
  for (const row of rows) {
    if (row.ok) okCalls++;
    if (row.latency_ms !== null) latencies.push(row.latency_ms);
    if (row.tokens_in === null || row.tokens_out === null) missingTokens++;
    tokensIn += row.tokens_in ?? 0;
    tokensOut += row.tokens_out ?? 0;
    if (sourceMap) {
      const s = sourceMap.get(row.source) ?? { key: row.source, calls: 0, tokensIn: 0, tokensOut: 0, costTotal: 0 };
      s.calls++;
      s.tokensIn += row.tokens_in ?? 0;
      s.tokensOut += row.tokens_out ?? 0;
      s.costTotal += row.cost_amount ?? 0;
      sourceMap.set(row.source, s);
    }
    cacheTokens += (row.tokens_cache_read ?? 0) + (row.tokens_cache_write ?? 0);
    if (row.cost_amount === null) missingCost++;
    else {
      costTotal += row.cost_amount;
      const basis = row.cost_basis ?? 'unknown';
      costBasis[basis] = (costBasis[basis] ?? 0) + 1;
    }
  }
  return {
    calls: rows.length,
    okCalls,
    successRate: rows.length ? okCalls / rows.length : 0,
    tokensIn,
    tokensOut,
    missingTokens,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    costTotal,
    missingCost,
    costBasis,
    cacheTokens,
    cacheHitRate: tokensIn + cacheTokens > 0 ? cacheTokens / (tokensIn + cacheTokens) : null,
    ...(sourceMap ? { bySource: [...sourceMap.values()].sort((a, b) =>
      (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut)) } : {}),
  };
}

/** 按 keyOf 分桶后逐桶 aggregate，返回按 key 升序的数组（ISO 日期升序即旧→新）。 */
export function groupBy(rows: EventRow[], keyOf: (row: EventRow) => string, breakdownBySource = false): DimAggregate[] {
  const buckets = new Map<string, EventRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, ...aggregate(bucket, breakdownBySource) }))
    .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1)); // Bug-6 修复：升序 A→Z（byDay 日期 ISO 格式升序=旧→新，UI 侧按需反转）
}
