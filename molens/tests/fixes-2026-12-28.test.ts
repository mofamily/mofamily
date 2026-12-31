// 2026-12-28 修复批次回归：
// P0 导出→导入保留 dedupeKey/stableKey；缓存按来源口径；多币种分列；生效期按自然日；
// 采集报告；设置默认值；通知合并置顶；Claude Code 直接扫 jsonl。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, eventIdOf } from '../src/core/ledger.ts';
import {
  toExportEventRow, eventFromExportRow, exportedEventIsConsistent, parseExportRecord,
} from '../src/core/ledger-portability.ts';
import { billableInputOf, inputWithCacheOf, cachePolicyOf } from '../src/core/cache-policy.ts';
import { aggregate } from '../src/core/ledger-aggregate.ts';
import { findRule, savePricing, loadPricing, type PricingDoc } from '../src/core/pricing.ts';
import { defaultSettings, loadSettings, saveSettings, clampCostCurrency } from '../src/core/settings.ts';
import { upsertNotification } from '../src/core/notifications.ts';
import { buildIngestReport, ingestReportDetail } from '../src/core/ingest-report.ts';
import { costText, costValueOf, dominantCurrency } from '../src/renderer/src/cost.ts';
import { claudeAdapter } from '../src/core/sources/adapters/claude.ts';
import type { EventRow } from '../src/core/ledger-types.ts';
import type { CallEvent } from '@mofamily/kernel';

function baseEvent(over: Partial<CallEvent> = {}): CallEvent {
  return {
    software: 'workbuddy', model: 'm', upstream: 'workbuddy', source: 'workbuddy',
    tokensIn: 10, tokensOut: 2, latencyMs: 5, ok: true, category: null,
    time: '2026-12-27T11:00:00.000Z', schema_version: 1,
    ...over,
  };
}

test('导出→导入：带 dedupeKey / stableKey 的事件能复算主键并完整往返', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-export-keys-'));
  try {
    const ledger = await Ledger.open(path.join(dir, 'a.db'));
    await ledger.insertEvents([
      baseEvent({ dedupeKey: 'wb:s1:m1' }),
      baseEvent({ time: '2026-12-27T11:00:01.000Z', dedupeKey: 'wb:s1:m2', stableKey: 'qoder-cn:msg-1' }),
      baseEvent({ time: '2026-12-27T11:00:02.000Z' }), // 无 key：主键 = 内容 hash
    ]);
    const rows: EventRow[] = [];
    await ledger.eventsForExport({ days: 0 }, batch => { rows.push(...batch); });
    assert.equal(rows.length, 3);
    assert.equal(rows.find(r => r.dedupe_key === 'wb:s1:m1')?.stable_key, null);
    assert.equal(rows.find(r => r.stable_key === 'qoder-cn:msg-1')?.dedupe_key, 'wb:s1:m2');

    const exported = rows.map(r => parseExportRecord(JSON.stringify(toExportEventRow(r, false)))!);
    for (const record of exported) {
      assert.equal(record.type, 'event');
      if (record.type === 'event') assert.equal(exportedEventIsConsistent(record), true, '导出 id 与还原后算出的 id 一致');
    }

    const ledger2 = await Ledger.open(path.join(dir, 'b.db'));
    const batch = exported.map(record => {
      if (record.type !== 'event') throw new Error('expected event');
      const event = eventFromExportRow(record);
      assert.ok(event);
      return { id: record.id, event };
    });
    const written = await ledger2.insertExportedEvents(batch);
    assert.equal(written.inserted, 3, '带 key 的事件全部入账（不再被当坏行拒绝）');
    const restored = ledger2.events({ days: 0, limit: 10 });
    assert.ok(restored.some(r => r.dedupe_key === 'wb:s1:m1'));
    assert.ok(restored.some(r => r.stable_key === 'qoder-cn:msg-1' && r.dedupe_key === 'wb:s1:m2'));
    // 同一文件重复导入幂等
    const again = await ledger2.insertExportedEvents(batch);
    assert.equal(again.inserted, 0);
    ledger.close();
    ledger2.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('导出自洽校验：缺 key 字段的老导出文件仍按无 key 内容哈希校验', () => {
  const event = baseEvent({ time: '2026-12-27T12:00:00.000Z' });
  const row = {
    type: 'event' as const, id: eventIdOf(event), software: event.software, model: event.model, upstream: event.upstream,
    tokens_in: 10, tokens_out: 2, latency_ms: 5, ok: 1, category: null, time: event.time, source: 'workbuddy',
    http_status: null, error_text: null, tokens_cache_read: null, tokens_cache_write: null, tokens_reasoning: null,
    session_id: null, calls_reported: null, cost_amount: null, cost_currency: null, cost_basis: null, raw_payload: null,
  };
  assert.equal(exportedEventIsConsistent(row), true);
  assert.equal(exportedEventIsConsistent({ ...row, id: 'tampered' }), false, '被篡改的行仍会被拒');
});

test('账本身份：同一文件重开 id 不变；新库 id 不同', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-ledger-id-'));
  try {
    const a1 = await Ledger.open(path.join(dir, 'a.db'));
    const idA = a1.id;
    a1.close();
    const a2 = await Ledger.open(path.join(dir, 'a.db'));
    assert.equal(a2.id, idA, '同一账本重开身份不变');
    a2.close();
    const b = await Ledger.open(path.join(dir, 'b.db'));
    assert.notEqual(b.id, idA, '另一个账本身份不同');
    b.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('缓存口径：Anthropic 系（claude）输入不含缓存；OpenAI 系（workbuddy）与 qoder-cn/zcode 输入含缓存', () => {
  assert.equal(cachePolicyOf('claude').inputIncludesCacheRead, false);
  assert.equal(cachePolicyOf('workbuddy').inputIncludesCacheRead, true);
  // 2026-12-29 实测校正（用 CC Switch 数据对账）：
  //   qoder-cn 的 input_tokens 已含 cache_read_input_tokens（844/844 行 input >= cache_read），
  //   zcode 的 inputTokens 已含 cacheReadInputTokens（2183/2209 行）⇒ 两者都是 INCLUSIVE。
  assert.equal(cachePolicyOf('qoder-cn').inputIncludesCacheRead, true, 'qoder-cn 输入已含缓存读');
  assert.equal(cachePolicyOf('zcode').inputIncludesCacheRead, true, 'zcode 输入已含缓存读');
  assert.equal(billableInputOf('qoder-cn', 1000, 300, 0), 700, 'qoder-cn：输入含缓存，扣掉缓存');
  assert.equal(inputWithCacheOf('qoder-cn', 1000, 300, 0), 1000, 'qoder-cn：含缓存输入 = tokens_in（不重复加）');
  assert.equal(billableInputOf('claude', 1000, 300, 100), 1000, 'claude：输入不含缓存，不扣');
  assert.equal(billableInputOf('workbuddy', 1000, 300, 100), 600, 'workbuddy：输入含缓存，扣掉缓存');
  assert.equal(inputWithCacheOf('claude', 1000, 300, 100), 1400);
  assert.equal(inputWithCacheOf('workbuddy', 1000, 300, 100), 1000);

  const doc: PricingDoc = {
    version: 1,
    rules: [{ upstream: '*', model: '*', currency: 'USD', inputPer1K: 0.01, outputPer1K: 0.02, cacheReadPer1K: 0.001, cacheWritePer1K: 0.005 }],
  };
  const row = (source: string): EventRow => ({
    id: 'r', software: source, model: 'm', upstream: source, tokens_in: 1000, tokens_out: 500, latency_ms: null,
    ok: 1, category: null, time: '2026-12-28T10:00:00.000Z', source, http_status: null, error_text: null,
    tokens_cache_read: 300, tokens_cache_write: 100, tokens_reasoning: null, session_id: null, calls_reported: null,
    cost_amount: null, cost_currency: null, cost_basis: null, raw_payload: null, dedupe_key: null, stable_key: null,
  });
  // claude：1000×0.01 + 300×0.001 + 100×0.005 + 500×0.02 = 0.0208
  const claude = aggregate([row('claude')]);
  assert.equal(claude.cacheHitRate, 400 / 1400);
  assert.equal(claude.inputWithCache, 1400);
  // workbuddy：600×0.01 + 300×0.001 + 100×0.005 + 500×0.02 = 0.0168（由 pricing 计算）
  const wb = aggregate([row('workbuddy')]);
  assert.equal(wb.cacheHitRate, 400 / 1000);
  assert.equal(wb.inputWithCache, 1000);
});

test('多币种：按币种分别合计，绝不相加', () => {
  const r = (currency: string, amount: number, source: string): EventRow => ({
    id: 'r', software: source, model: 'm', upstream: source, tokens_in: 1, tokens_out: 1, latency_ms: null,
    ok: 1, category: null, time: '2026-12-28T10:00:00.000Z', source, http_status: null, error_text: null,
    tokens_cache_read: null, tokens_cache_write: null, tokens_reasoning: null, session_id: null, calls_reported: null,
    cost_amount: amount, cost_currency: currency, cost_basis: 'priced', raw_payload: null, dedupe_key: null, stable_key: null,
  });
  const agg = aggregate([r('CNY', 1.5, 'a'), r('USD', 2, 'b'), r('points', 30, 'c')]);
  assert.deepEqual(agg.costByCurrency, { CNY: 1.5, USD: 2, points: 30 });
  assert.equal(costText(agg.costByCurrency, 'CNY'), '¥1.50');
  assert.equal(costText(agg.costByCurrency, 'USD'), '$2.00');
  assert.equal(costText(agg.costByCurrency, 'points'), '30.00');
  assert.equal(costText(agg.costByCurrency, 'all'), '¥1.50 · $2.00 · 30.00', '分币种并列，不相加');
  assert.equal(costText({ CNY: 3 }, 'all'), '¥3.00', '单币种直接显示');
  assert.equal(costValueOf(agg.costByCurrency, 'USD'), 2);
  assert.equal(costValueOf(agg.costByCurrency, 'all'), null, '多币种时不合成一个数');
  assert.equal(dominantCurrency(agg.costByCurrency), 'points');
  assert.equal(costText(undefined, 'all'), '—');
});

test('费率生效期：纯日期 effectiveTo 当天仍生效；savePricing 过滤缺数值的规则', async () => {
  const doc: PricingDoc = { version: 1, rules: [{ upstream: 'u', model: 'm', currency: 'CNY', inputPer1K: 1, outputPer1K: 2, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }] };
  const row = { upstream: 'u', model: 'm', software: 'x' } as EventRow;
  assert.ok(findRule(doc, row, new Date('2026-12-31T12:00:00')), '截止日当天中午仍生效');
  assert.equal(findRule(doc, row, new Date('2027-01-01T00:00:01')), null, '过了截止日失效');
  assert.equal(findRule(doc, row, new Date('2026-11-30T23:59:59')), null, '起始日之前不生效');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-pricing-save-'));
  try {
    const saved = await savePricing(dir, { version: 1, rules: [
      { upstream: 'u', model: 'ok', currency: 'CNY', inputPer1K: 1, outputPer1K: 2 },
      { upstream: 'u', model: 'bad', currency: 'CNY', inputPer1K: NaN, outputPer1K: 2 },
    ] });
    assert.equal(saved.rules.length, 1);
    assert.equal((await loadPricing(dir)).rules.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('设置：keepRawPayload 默认 false 且读写一致；costCurrency 净化', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-settings-'));
  try {
    assert.equal(defaultSettings().keepRawPayload, false);
    assert.equal((await loadSettings(dir)).keepRawPayload, false, '无 settings.json → 默认不保留');
    await saveSettings(dir, { ...defaultSettings(), keepRawPayload: true, costCurrency: 'USD' });
    const loaded = await loadSettings(dir);
    assert.equal(loaded.keepRawPayload, true);
    assert.equal(loaded.costCurrency, 'USD');
    // 旧 settings.json 没有 keepRawPayload 字段 → 与默认值一致（false），不再「看有没有旧文件」
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ retentionDays: 90 }), 'utf8');
    assert.equal((await loadSettings(dir)).keepRawPayload, false);
    assert.equal(clampCostCurrency('EUR'), 'all');
    assert.equal(clampCostCurrency('points'), 'points');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('通知：合并后的条目移到最前', () => {
  const t0 = Date.now();
  let list = upsertNotification([], { kind: 'ingest', level: 'success', title: '采集完成', detail: 'a', at: new Date(t0).toISOString() });
  list = upsertNotification(list, { kind: 'system', level: 'info', title: '其他', detail: 'b', at: new Date(t0 + 1000).toISOString() });
  list = upsertNotification(list, { kind: 'ingest', level: 'success', title: '采集完成', detail: 'c', at: new Date(t0 + 2000).toISOString() });
  assert.equal(list.length, 2);
  assert.equal(list[0].title, '采集完成');
  assert.equal(list[0].count, 2);
});

test('采集报告：逐来源摊平 + 通知摘要保留「新增」', () => {
  const report = buildIngestReport({
    inserted: 2, duplicates: 1, badLines: 0,
    mofang: { ok: true, inserted: 3, rows: 10 },
    dsh: { ok: false, error: 'boom' },
    custom: { inserted: 1, duplicates: 0, badLines: 0, errors: [], perSource: [{ id: 'custom-x', inserted: 1 }] },
    adapters: [
      { id: 'workbuddy', ok: true, inserted: 5, rows: 100, skipped: false },
      { id: 'codex', ok: true, inserted: 0, rows: 0, skipped: true },
      { id: 'claude', ok: false, error: 'bad', inserted: 0, rows: 0 },
    ],
  });
  assert.equal(report.totalInserted, 11);
  assert.equal(report.failed, 2);
  assert.equal(report.sourceCount, 7);
  assert.deepEqual(report.sources.map(s => s.id), ['bridge', 'mofang', 'dsh', 'custom-x', 'workbuddy', 'codex', 'claude']);
  assert.equal(report.sources.find(s => s.id === 'codex')?.skipped, true);
  assert.equal(report.sources.find(s => s.id === 'bridge')?.label, '墨桥');
  assert.equal(report.sources.find(s => s.id === 'custom-x')?.label, '自定义：custom-x');
  const detail = ingestReportDetail(report);
  assert.match(detail, /新增 11 条/);
  assert.match(detail, /WorkBuddy \+5/);
  assert.match(detail, /失败 2 个/);
});

test('Claude Code 适配器：直接扫 projects/*/*.jsonl，过期索引不影响；索引只用来补 sessionId', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-claude-scan-'));
  try {
    const proj = path.join(dir, 'projects', 'G--demo');
    await fs.mkdir(proj, { recursive: true });
    const line = (uuid: string, sid: string) => JSON.stringify({
      type: 'assistant', uuid, timestamp: '2026-12-28T10:00:00.000Z', sessionId: sid,
      message: { model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } },
    });
    await fs.writeFile(path.join(proj, 's1.jsonl'), `${line('u1', 'cs-1')}\n`, 'utf8');
    await fs.writeFile(path.join(proj, 's2.jsonl'), `${line('u2', 'cs-2')}\n`, 'utf8');
    // 索引：一条指向不存在的文件（过期），一条指向 s2（补 sessionId）
    await fs.writeFile(path.join(proj, 'sessions-index.json'), JSON.stringify({
      version: 1,
      entries: [
        { sessionId: 'old', fullPath: path.join(proj, 'gone.jsonl') },
        { sessionId: 'idx-2', fullPath: path.join(proj, 's2.jsonl') },
      ],
    }), 'utf8');
    const res = await claudeAdapter.read({ stateFile: path.join(dir, 'claude-state.json'), env: { CLAUDE_DATA_DIR: dir } as NodeJS.ProcessEnv });
    assert.equal(res.ok, true);
    assert.equal(res.events.length, 2, '目录里真实存在的 jsonl 都被采到');
    const bySession = new Map(res.events.map(e => [e.dedupeKey, e.sessionId]));
    assert.equal(bySession.get('claude:idx-2:u2'), 'idx-2', '索引里有记录 → 用索引的 sessionId');
    assert.equal(bySession.get('claude:cs-1:u1'), 'cs-1', '索引里没有 → 用行内 sessionId');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// P2-1 回归（生产者真实形状）：门控跳过的适配器结果必须把 skipped 带进 AdapterResult，
// 否则 buildIngestReport 永远读不到 ⇒ 报告里显示「新增 0 条」而不是「无变化（跳过读取）」。
test('采集报告：主进程 adapters.push 的真实形状带 skipped（门控跳过透传到报告）', () => {
  // main/index.ts 门控跳过分支返回的对象 → adapters.push 的 AdapterResult（现在带 skipped）
  const gated = { id: 'codex', ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0, skipped: true };
  const read = { id: 'claude', ok: true, emitted: 3, inserted: 3, duplicates: 0, rows: 3, skipped: false };
  const report = buildIngestReport({ inserted: 0, duplicates: 0, badLines: 0, adapters: [gated, read] });
  assert.equal(report.sources.find(s => s.id === 'codex')?.skipped, true, '门控跳过 ⇒ skipped=true');
  assert.equal(report.sources.find(s => s.id === 'claude')?.skipped, false, '真读过 ⇒ skipped=false');
});
