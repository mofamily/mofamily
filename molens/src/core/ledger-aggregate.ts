// 账本**聚合纯函数**：把 EventRow[] 折成总量与多维聚合（按日/渠道/模型/接出方/来源/会话）。
// 从 ledger.ts 拆出：不碰 SQLite、不碰 I/O、不读系统时钟 —— 给定行集合，输出唯一确定，便于单测。
// 口径：成功率 = okCalls / calls；分位用最近邻（nearest-rank）；成本只统计有值行并单列 missingCost，
//       并按币种分别合计（不同币种不相加）；成本按 basis 分布计数；
//       costTotal 是**跨币种混合相加的毛合计**，只作粗略参考——对外展示/上报一律用 costByCurrency；
//       缓存按**来源各自的规则**换算（见 cache-policy.ts）：含缓存输入 = inputWithCacheOf(...)，
//       缓存命中率 = cacheTokens / 含缓存输入。

import type { DimAggregate, EventRow, SourceBreakdown } from './ledger-types.ts';
import { localDay } from './ledger-time.ts';
import { inputWithCacheOf } from './cache-policy.ts';

/** 往「币种 → 金额」表里累加一笔（无币种记 unknown，绝不并入其他币种）。 */
function addCost(map: Record<string, number>, amount: number, currency: string | null): void {
  const key = currency || 'unknown';
  map[key] = (map[key] ?? 0) + amount;
}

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
    inputWithCache: 0, cacheTokens: 0, cacheHitRate: null,
    cacheHitRateAll: null, cacheHitRateCached: null,
    inputWithCacheCached: 0, cacheTokensCached: 0,
    cacheReportedRows: 0, cacheMode: 'all',
    costByCurrency: {},
  };
}

/** 把一组明细折成单个聚合（总量、成功率、延迟分位、成本与缓存口径）；breakdownBySource 时附带按来源分解。
 *  cacheMode（2026-12-29）：'all' = 所有来源都算（未上报缓存的来源按命中 0 计入分母）；
 *  'cached-only' = 只统计上报过缓存字段的来源（未上报的来源不参与）。 */
export function aggregate(rows: EventRow[], breakdownBySource = false, cacheMode: 'all' | 'cached-only' = 'all'): Omit<DimAggregate, 'key'> {
  const sourceMap = breakdownBySource ? new Map<string, SourceBreakdown>() : null;
  const latencies: number[] = [];
  let okCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let missingTokens = 0;
  let costTotal = 0;
  let missingCost = 0;
  let cacheTokens = 0;
  let inputWithCache = 0;
  // 两种口径各算一套：all（全部来源）与 cached-only（仅上报过缓存字段的来源）
  let cacheTokensAll = 0;
  let inputWithCacheAll = 0;
  let cacheTokensCached = 0;
  let inputWithCacheCached = 0;
  let cachedSourceRows = 0;
  const costBasis: Record<string, number> = {};
  const costByCurrency: Record<string, number> = {};
  for (const row of rows) {
    if (row.ok) okCalls++;
    if (row.latency_ms !== null) latencies.push(row.latency_ms);
    if (row.tokens_in === null || row.tokens_out === null) missingTokens++;
    const cacheRead = row.tokens_cache_read ?? 0;
    const cacheWrite = row.tokens_cache_write ?? 0;
    tokensIn += row.tokens_in ?? 0;
    tokensOut += row.tokens_out ?? 0;
    const iwc = inputWithCacheOf(row.source, row.tokens_in ?? 0, cacheRead, cacheWrite);
    inputWithCache += iwc;
    inputWithCacheAll += iwc;
    cacheTokensAll += cacheRead + cacheWrite;
    // 是否上报过缓存字段：两列都为 null 才视为「未上报」（0 是合法值，算已上报）
    const reportedCache = row.tokens_cache_read !== null || row.tokens_cache_write !== null;
    if (reportedCache) {
      cachedSourceRows++;
      inputWithCacheCached += iwc;
      cacheTokensCached += cacheRead + cacheWrite;
    }
    if (sourceMap) {
      const s = sourceMap.get(row.source) ?? { key: row.source, calls: 0, tokensIn: 0, tokensOut: 0, costTotal: 0, costByCurrency: {} };
      s.calls++;
      s.tokensIn += row.tokens_in ?? 0;
      s.tokensOut += row.tokens_out ?? 0;
      s.costTotal += row.cost_amount ?? 0;
      if (row.cost_amount !== null) addCost(s.costByCurrency, row.cost_amount, row.cost_currency);
      sourceMap.set(row.source, s);
    }
    cacheTokens += cacheRead + cacheWrite;
    if (row.cost_amount === null) missingCost++;
    else {
      costTotal += row.cost_amount;
      addCost(costByCurrency, row.cost_amount, row.cost_currency);
      const basis = row.cost_basis ?? 'unknown';
      costBasis[basis] = (costBasis[basis] ?? 0) + 1;
    }
  }
  // 两种口径各算一套命中率；主值按用户选定的 cacheMode 输出。
  // ⚠️ inputWithCache / cacheTokens 始终保持「全部来源」口径——它们同时是 KPI「含缓存读总消耗」
  //    的输入侧，不能被口径切换带偏（cached-only 的分子分母另存，只影响命中率展示）。
  const hitRateAll = inputWithCacheAll > 0 ? cacheTokensAll / inputWithCacheAll : null;
  const hitRateCached = inputWithCacheCached > 0 ? cacheTokensCached / inputWithCacheCached : null;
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
    inputWithCache: inputWithCacheAll,
    cacheTokens: cacheTokensAll,
    cacheHitRate: cacheMode === 'cached-only' ? hitRateCached : hitRateAll,
    cacheHitRateAll: hitRateAll,
    cacheHitRateCached: hitRateCached,
    inputWithCacheCached,
    cacheTokensCached,
    cacheReportedRows: cachedSourceRows,
    cacheMode,
    costByCurrency,
    ...(sourceMap ? { bySource: [...sourceMap.values()].sort((a, b) =>
      (b.tokensIn + b.tokensOut) - (a.tokensIn + a.tokensOut)) } : {}),
  };
}

/** 按 keyOf 分桶后逐桶 aggregate，返回按 key 升序的数组（ISO 日期升序即旧→新）。 */
export function groupBy(rows: EventRow[], keyOf: (row: EventRow) => string, breakdownBySource = false, cacheMode: 'all' | 'cached-only' = 'all'): DimAggregate[] {
  const buckets = new Map<string, EventRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, ...aggregate(bucket, breakdownBySource, cacheMode) }))
    .sort((a, b) => (a.key === b.key ? 0 : a.key < b.key ? -1 : 1)); // Bug-6 修复：升序 A→Z（byDay 日期 ISO 格式升序=旧→新，UI 侧按需反转）
}
