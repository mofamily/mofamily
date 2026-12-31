// 成本快照（入库即定价）回归（2026-12-28）：
// 改价 / 过期只影响之后入库的事件；reported 原值重算不动；预览只算不写；重算幂等；导出/导入带快照字段。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { toExportEventRow, eventFromExportRow, parseExportRecord, snapshotFromExportRow } from '../src/core/ledger-portability.ts';
import type { PricingDoc } from '../src/core/pricing.ts';
import type { CallEvent } from '@mofamily/kernel';

const T1 = '2026-12-28T10:00:00.000Z';
const T2 = '2026-12-28T10:00:01.000Z';
const T3 = '2026-12-28T10:00:02.000Z';

function ev(over: Partial<CallEvent> = {}): CallEvent {
  return {
    software: 'workbuddy', model: 'm', upstream: 'workbuddy', source: 'workbuddy',
    tokensIn: 1000, tokensOut: 500, latencyMs: 5, ok: true, category: null,
    time: T1, schema_version: 1, ...over,
  };
}
const rule = (inputPer1K: number, outputPer1K: number) =>
  ({ upstream: 'workbuddy', model: 'm', currency: 'CNY', inputPer1K, outputPer1K });

test('入库即定价：改价后历史成本不漂移，新事件按新价；重算只更新变化行且 reported 不动', async () => {
  const ledger = await Ledger.open();
  ledger.setPricing({ version: 1, rules: [rule(1, 2)] });
  await ledger.insertEvents([
    ev(),                                                                // priced: 1 + 1 = 2
    ev({ time: T2, costAmount: 9, costCurrency: 'USD', costBasis: 'reported' }),
  ]);
  let rows = ledger.events({ days: 0, limit: 10 });
  const pricedRow = rows.find(r => r.cost_basis === 'priced');
  assert.equal(pricedRow?.cost_amount, 2);
  assert.equal(pricedRow?.cost_price_version, 'v1');
  assert.ok(pricedRow?.cost_rule_id, '规则身份已落库');
  assert.ok(pricedRow?.cost_priced_at, '定价时刻已落库');

  // 改价 v2（10/20）：历史行不漂移，新入库事件按新价
  ledger.setPricing({ version: 2, rules: [rule(10, 20)] });
  assert.equal(ledger.events({ days: 0, limit: 10 }).find(r => r.time === T1)?.cost_amount, 2, '历史成本不随改价漂移');
  await ledger.insertEvents([ev({ time: T3 })]);
  assert.equal(ledger.events({ days: 0, limit: 10 }).find(r => r.time === T3)?.cost_amount, 20, '新事件按新价');

  // 预览：只算不写；reported 原值计入前后合计
  const preview = ledger.previewPricingRecalc({ days: 0 });
  assert.equal(preview.scanned, 3);
  assert.equal(preview.changed, 1, '只有旧 priced 行会变（新行已是新价，reported 不动）');
  assert.equal(preview.missing, 0);
  assert.deepEqual(preview.before, { CNY: 22, USD: 9 });
  assert.deepEqual(preview.after, { CNY: 40, USD: 9 });
  assert.equal(ledger.events({ days: 0, limit: 10 }).find(r => r.time === T1)?.cost_amount, 2, '预览不写库');

  const r = await ledger.recalcPricing({ days: 0 });
  assert.equal(r.changed, 1);
  rows = ledger.events({ days: 0, limit: 10 });
  assert.equal(rows.find(x => x.time === T1)?.cost_amount, 20, '重算后旧行按新价');
  assert.equal(rows.find(x => x.time === T1)?.cost_price_version, 'v2');
  assert.equal(rows.find(x => x.cost_basis === 'reported')?.cost_amount, 9, 'reported 原值不被重算覆盖');
  assert.equal(ledger.previewPricingRecalc({ days: 0 }).changed, 0, '规则未再变 ⇒ 重算幂等');
  ledger.close();
});

test('未注入费率表时入库 ⇒ 留待重算；规则按「事件时间」匹配（过期规则不影响当时的事件）', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([ev({ time: '2026-06-01T10:00:00.000Z' })]);
  assert.equal(ledger.summary({ days: 0 }).missingCost, 1, '未注入费率表 ⇒ 缺价目（不猜数）');
  ledger.setPricing({
    version: 1,
    rules: [
      { upstream: 'workbuddy', model: 'm', currency: 'CNY', inputPer1K: 1, outputPer1K: 2, effectiveFrom: '2026-01-01', effectiveTo: '2026-06-30' },
      { upstream: 'workbuddy', model: 'm', currency: 'CNY', inputPer1K: 10, outputPer1K: 20, effectiveFrom: '2026-07-01' },
    ],
  });
  const r = await ledger.recalcPricing({ days: 0 });
  assert.equal(r.changed, 1);
  // 2026-06 的事件命中当时的旧规则（1/2），而不是「现在」生效的新规则（10/20）
  assert.equal(ledger.events({ days: 0, limit: 10 })[0]?.cost_amount, 2);
  ledger.close();
});

test('导出/导入：成本快照 3 字段完整往返', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-pricing-snap-'));
  try {
    const ledger = await Ledger.open(path.join(dir, 'a.db'));
    ledger.setPricing({ version: 7, rules: [rule(1, 2)] });
    await ledger.insertEvents([ev()]);
    const exported: unknown[] = [];
    await ledger.eventsForExport({ days: 0 }, batch => { for (const row of batch) exported.push(toExportEventRow(row, false)); });
    const record = parseExportRecord(JSON.stringify(exported[0]));
    assert.ok(record && record.type === 'event');
    if (!record || record.type !== 'event') return;
    assert.equal(record.cost_price_version, 'v7');
    assert.ok(record.cost_rule_id);
    assert.ok(record.cost_priced_at);
    const snap = snapshotFromExportRow(record);
    assert.deepEqual(snap, {
      amount: 2, currency: 'CNY', basis: 'priced',
      ruleId: record.cost_rule_id, priceVersion: 'v7', pricedAt: record.cost_priced_at,
    });
    const ledger2 = await Ledger.open(path.join(dir, 'b.db'));
    const event = eventFromExportRow(record);
    assert.ok(event);
    const written = await ledger2.insertExportedEvents([{ id: record.id, event, snapshot: snap }]);
    assert.equal(written.inserted, 1);
    const row = ledger2.events({ days: 0, limit: 10 })[0];
    assert.equal(row?.cost_price_version, 'v7');
    assert.equal(row?.cost_rule_id, record.cost_rule_id);
    assert.equal(row?.cost_priced_at, record.cost_priced_at);
    assert.equal(row?.cost_amount, 2);
    // 老导出文件（无快照字段）→ snapshot 为 null，导入不报错
    assert.equal(snapshotFromExportRow({ ...record, cost_priced_at: undefined, cost_rule_id: undefined, cost_price_version: undefined }), null);
    ledger.close();
    ledger2.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// P1-2 回归（2026-12-28 复审）：SQLite 类无游标适配器每轮全量重发同一批行，
// 已定价旧行的成本快照不得被按新价重写（历史漂移的根）。内容列照常更新；改历史一律走显式重算。
test('重采不覆盖已定价行：成本快照定格，内容列照常更新；显式重算才按新价改', async () => {
  const ledger = await Ledger.open();
  ledger.setPricing({ version: 1, rules: [rule(1, 2)] });
  await ledger.insertEvents([ev({ stableKey: 'src:row-1' })]);           // priced: 1 + 1 = 2
  const find = () => ledger.events({ days: 0, limit: 10 }).find(r => r.stable_key === 'src:row-1');
  assert.equal(find()?.cost_amount, 2);
  assert.ok(find()?.cost_priced_at, '已定价（cost_priced_at 非空）');

  // 改价 v2 + 上游更新了同一行（token 变了、时间变了）→ 全量重发同一事件（同 stableKey ⇒ 同 id）
  ledger.setPricing({ version: 2, rules: [rule(10, 20)] });
  await ledger.insertEvents([ev({ stableKey: 'src:row-1', tokensIn: 2000, tokensOut: 800, time: T2 })]);
  const row = find()!;
  assert.equal(row.tokens_in, 2000, '内容列照常更新（不是整行忽略）');
  assert.equal(row.time, T2);
  assert.equal(row.cost_amount, 2, '成本快照定格在 v1，不按新价重写');
  assert.equal(row.cost_price_version, 'v1');
  assert.equal(row.cost_rule_id, find()?.cost_rule_id, '规则身份也没动');

  // tokens 变了成本没跟：显式重算才按新价 + 新 token 量更新（2000/1000×10 + 800/1000×20 = 36）
  const r = await ledger.recalcPricing({ days: 0 });
  assert.equal(r.changed, 1);
  assert.equal(find()?.cost_amount, 36, '重算后按新价与新 token 量');
  assert.equal(find()?.cost_price_version, 'v2');
  ledger.close();
});
