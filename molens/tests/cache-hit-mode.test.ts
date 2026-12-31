// 缓存命中率口径（2026-12-29）：'all' 与 'cached-only' 两套算法都要对。
// 场景：一部分来源上报缓存字段，一部分不上报（null）——两种口径的分母/分子不同。
import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate } from '../src/core/ledger-aggregate.ts';
import type { EventRow } from '../src/core/ledger-types.ts';

function row(source: string, tokensIn: number, cacheRead: number | null, cacheWrite: number | null = null): EventRow {
  return {
    id: `${source}-${Math.random()}`, software: 'test', model: 'm', upstream: 'u',
    tokens_in: tokensIn, tokens_out: 100, latency_ms: 100, ok: 1, category: null,
    time: '2026-12-29T00:00:00.000Z', source,
    http_status: null, error_text: null,
    tokens_cache_read: cacheRead, tokens_cache_write: cacheWrite, tokens_reasoning: null,
    session_id: null, calls_reported: null, cost_amount: null, cost_currency: null,
    cost_basis: null, raw_payload: null, dedupe_key: null, stable_key: null,
    cost_rule_id: null, cost_price_version: null, cost_priced_at: null,
  };
}

test('全部来源口径：未上报缓存的来源按命中 0 计入分母', () => {
  // workbuddy（inclusive，输入含缓存）：tokens_in 1000，缓存读 800 → 含缓存输入 1000，命中 800
  // lingxi（未上报缓存）：tokens_in 1000，cache 全 null → 计入分母，命中 0
  const rows = [row('workbuddy', 1000, 800), row('lingxi', 1000, null)];
  const a = aggregate(rows, false, 'all');
  assert.equal(a.cacheHitRateAll, 800 / 2000, '全部来源：800 / (1000 + 1000)');
  assert.equal(a.cacheHitRate, 800 / 2000, '主值按 all 口径');
  assert.equal(a.cacheMode, 'all');
});

test('仅上报缓存口径：未上报来源不参与（分母更小）', () => {
  const rows = [row('workbuddy', 1000, 800), row('lingxi', 1000, null)];
  const c = aggregate(rows, false, 'cached-only');
  assert.equal(c.cacheHitRateCached, 800 / 1000, '仅上报缓存：800 / 1000');
  assert.equal(c.cacheHitRate, 800 / 1000, '主值按 cached-only 口径');
  assert.equal(c.cacheMode, 'cached-only');
  assert.equal(c.cacheReportedRows, 1, '只有 1 行上报过缓存字段');
  assert.equal(c.inputWithCacheCached, 1000);
  assert.equal(c.cacheTokensCached, 800);
});

test('两种口径同时可用：inputWithCache 始终是全部来源口径（不被切换带偏）', () => {
  const rows = [row('workbuddy', 1000, 800), row('lingxi', 1000, null)];
  const a = aggregate(rows, false, 'all');
  const c = aggregate(rows, false, 'cached-only');
  assert.equal(a.inputWithCache, 2000);
  assert.equal(c.inputWithCache, 2000, 'cached-only 下 inputWithCache 仍是全部来源（KPI 含缓存读总消耗不受口径影响）');
  assert.equal(c.cacheHitRateAll, 800 / 2000, '另一种口径的结果也一并返回');
});

test('exclusive 来源（输入不含缓存）的口径换算', () => {
  // claude：EXCLUSIVE，tokens_in 1000（不含缓存），缓存读 2000 → 含缓存输入 = 1000 + 2000 = 3000
  const rows = [row('claude', 1000, 2000)];
  const a = aggregate(rows, false, 'all');
  assert.equal(a.inputWithCache, 3000);
  assert.equal(a.cacheHitRateAll, 2000 / 3000);
});

test('没有数据 / 无缓存字段：两种口径都返回 null（界面显示 —）', () => {
  const empty = aggregate([], false, 'all');
  assert.equal(empty.cacheHitRate, null);
  assert.equal(empty.cacheHitRateAll, null);
  assert.equal(empty.cacheHitRateCached, null);

  const noCache = aggregate([row('lingxi', 1000, null)], false, 'cached-only');
  assert.equal(noCache.cacheHitRateCached, null, '没有任何上报缓存的来源 → cached-only 无意义');
  assert.equal(noCache.cacheHitRate, null);
});
