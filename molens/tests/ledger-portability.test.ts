// 账本导出 / 导入（P3-3）：换机不丢数据 + 重复导入幂等。
// 关键口径（设计文档 §15.3.3）：导入不走 normalizeCallEvent（那会把 time 改写成规范 ISO，
// 导致幂等键变化、同批数据被当成新数据重复入账）；而是按表列直接映射，
// 再校验「导出的 id === 按列还原后算出的 id」，不一致的行按坏行跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, eventIdOf } from '../src/core/ledger.ts';
import {
  EXPORT_SCHEMA, toExportEventRow, eventFromExportRow, exportedEventIsConsistent,
  parseExportRecord, parseExportManifest,
} from '../src/core/ledger-portability.ts';
import type { CallEvent } from '@mofamily/kernel';

async function tmpLedger(): Promise<{ dir: string; ledger: Ledger }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-port-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  return { dir, ledger };
}

function ev(over: Partial<CallEvent>): CallEvent {
  return {
    software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode',
    tokensIn: 100, tokensOut: 200, latencyMs: 80, ok: true,
    category: null, time: '2026-12-27T10:00:00.000Z', source: 'bridge',
    schema_version: 1, ...over,
  };
}

test('导出→导入：id 集合与内容完全一致', async () => {
  const a = await tmpLedger();
  const b = await tmpLedger();
  const events = [
    ev({ time: '2026-12-27T10:00:00.000Z' }),
    ev({ time: '2026-12-27T10:00:01.000Z', model: 'other', tokensIn: null, tokensOut: null }),
    ev({ ok: false, category: 'timeout', errorText: '超时', time: '2026-12-27T10:00:02.000Z' }),
    ev({ tokensCacheRead: 30, tokensCacheWrite: 10, tokensReasoning: 7, sessionId: 's-1', callsReported: 2, time: '2026-12-27T10:00:03.000Z' }),
    ev({ costAmount: 0.0123, costCurrency: 'CNY', costBasis: 'reported', time: '2026-12-27T10:00:04.000Z' }),
  ];
  await a.ledger.insertEvents(events);

  // 导出（默认不含 raw_payload）
  const lines: string[] = [];
  await a.ledger.eventsForExport({ days: 0 }, async rows => {
    for (const row of rows) lines.push(JSON.stringify(toExportEventRow(row, false)));
  });
  assert.equal(lines.length, events.length);

  // 导入到另一本账
  const batch: Array<{ id: string; event: CallEvent }> = [];
  for (const line of lines) {
    const record = parseExportRecord(line);
    assert.ok(record && record.type === 'event');
    assert.equal(exportedEventIsConsistent(record), true, '导出的 id 必须与按列还原后算出的一致');
    const event = eventFromExportRow(record);
    assert.ok(event);
    batch.push({ id: record.id, event });
  }
  const written = await b.ledger.insertExportedEvents(batch);
  assert.equal(written.inserted, events.length);
  assert.equal(written.duplicates, 0);

  const idsA = a.ledger.events({ days: 0, limit: 1000 }).map(r => r.id).sort();
  const idsB = b.ledger.events({ days: 0, limit: 1000 }).map(r => r.id).sort();
  assert.deepEqual(idsB, idsA, '两本账的 id 集合必须一致');

  // 字段逐列比对（time 必须是原字符串，不能被规范化改写）
  const rowA = a.ledger.events({ days: 0, limit: 1000 }).find(r => r.session_id === 's-1');
  const rowB = b.ledger.events({ days: 0, limit: 1000 }).find(r => r.session_id === 's-1');
  assert.ok(rowA && rowB);
  for (const key of ['software', 'model', 'upstream', 'tokens_in', 'tokens_out', 'latency_ms', 'ok', 'category', 'time', 'source', 'tokens_cache_read', 'tokens_reasoning', 'session_id', 'calls_reported', 'cost_amount', 'cost_currency', 'cost_basis'] as const) {
    assert.deepEqual(rowB[key], rowA[key], `字段 ${key} 应一致`);
  }

  await fs.rm(a.dir, { recursive: true, force: true });
  await fs.rm(b.dir, { recursive: true, force: true });
});

test('重复导入幂等：同一份文件再导一次，新增 0、重复 N', async () => {
  const a = await tmpLedger();
  const b = await tmpLedger();
  await a.ledger.insertEvents([ev({}), ev({ time: '2026-12-27T11:00:00.000Z', model: 'm2' })]);
  const batch: Array<{ id: string; event: CallEvent }> = [];
  await a.ledger.eventsForExport({ days: 0 }, async rows => {
    for (const row of rows) {
      const record = parseExportRecord(JSON.stringify(toExportEventRow(row, false)));
      assert.ok(record && record.type === 'event');
      const event = eventFromExportRow(record);
      assert.ok(event);
      batch.push({ id: record.id, event });
    }
  });
  const first = await b.ledger.insertExportedEvents(batch);
  assert.equal(first.inserted, 2);
  const second = await b.ledger.insertExportedEvents(batch);
  assert.equal(second.inserted, 0, '重复导入不得新增');
  assert.equal(second.duplicates, 2);
  assert.equal(b.ledger.events({ days: 0, limit: 1000 }).length, 2);
  await fs.rm(a.dir, { recursive: true, force: true });
  await fs.rm(b.dir, { recursive: true, force: true });
});

test('篡改的行会被识破（id 与内容不符 ⇒ 不可信）', async () => {
  const a = await tmpLedger();
  await a.ledger.insertEvents([ev({})]);
  const rows: ReturnType<typeof toExportEventRow>[] = [];
  await a.ledger.eventsForExport({ days: 0 }, async batch => { for (const row of batch) rows.push(toExportEventRow(row, false)); });
  const good = rows[0];
  assert.equal(exportedEventIsConsistent(good), true);
  // 改掉 tokens_in（进了幂等键）→ id 对不上
  assert.equal(exportedEventIsConsistent({ ...good, tokens_in: 999 }), false);
  // 改掉不在幂等键里的列（http_status）→ 仍然自洽（只影响内容，不影响身份）
  assert.equal(exportedEventIsConsistent({ ...good, http_status: 500 }), true);
  // 改 time（幂等键字段之一）→ 不自洽
  assert.equal(exportedEventIsConsistent({ ...good, time: '2026-12-27T10:00:09.000Z' }), false);
  await fs.rm(a.dir, { recursive: true, force: true });
});

test('time 为非规范 ISO 时也能往返（不经过 normalizeCallEvent 就不会被改写）', async () => {
  const a = await tmpLedger();
  const b = await tmpLedger();
  const rawTime = '2026-12-27T19:00:00+08:00';
  await a.ledger.insertEvents([ev({ time: rawTime })]);
  const rows: ReturnType<typeof toExportEventRow>[] = [];
  await a.ledger.eventsForExport({ days: 0 }, async batch => { for (const row of batch) rows.push(toExportEventRow(row, false)); });
  assert.equal(rows[0].time, rawTime, '导出必须保time 原字符串');
  const event = eventFromExportRow(rows[0]);
  assert.ok(event);
  assert.equal(event.time, rawTime);
  assert.equal(eventIdOf(event), rows[0].id, '还原后算出的 id 必须与导出一致');
  const written = await b.ledger.insertExportedEvents([{ id: rows[0].id, event }]);
  assert.equal(written.inserted, 1);
  await fs.rm(a.dir, { recursive: true, force: true });
  await fs.rm(b.dir, { recursive: true, force: true });
});

test('raw_payload 默认不导出，但不影响幂等（幂等键不含它）', async () => {
  const a = await tmpLedger();
  const b = await tmpLedger();
  // 开启保留（账本默认不留原始负载）⇒ 这里专门测「导出不带 raw / 带 raw」两种导出
  a.ledger.setKeepRawPayload(true);
  await a.ledger.insertEvents([ev({ rawPayload: '{"prompt":"秘密内容"}' })]);
  const without: ReturnType<typeof toExportEventRow>[] = [];
  const withRaw: ReturnType<typeof toExportEventRow>[] = [];
  await a.ledger.eventsForExport({ days: 0 }, async batch => {
    for (const row of batch) { without.push(toExportEventRow(row, false)); withRaw.push(toExportEventRow(row, true)); }
  });
  assert.equal(without[0].raw_payload, null, '默认不含原始负载');
  assert.equal(withRaw[0].raw_payload, '{"prompt":"秘密内容"}');
  assert.equal(without[0].id, withRaw[0].id, '原始负载不进幂等键');
  const event = eventFromExportRow(without[0]);
  assert.ok(event);
  assert.equal((await b.ledger.insertExportedEvents([{ id: without[0].id, event }])).inserted, 1);
  await fs.rm(a.dir, { recursive: true, force: true });
  await fs.rm(b.dir, { recursive: true, force: true });
});

test('manifest：版本不符或缺失 → 拒绝导入', async () => {
  assert.equal(parseExportManifest(JSON.stringify({ schema: EXPORT_SCHEMA, exportedAt: 'x' }))?.schema, EXPORT_SCHEMA);
  assert.equal(parseExportManifest(JSON.stringify({ schema: 'other/v9' })), null);
  assert.equal(parseExportManifest('not json'), null);
});

test('明细查询不截断（limit=0 与大 limit 均返回全量），与聚合口径一致', async () => {
  const a = await tmpLedger();
  const many = Array.from({ length: 2300 }, (_, i) => ev({ time: new Date(Date.UTC(2026, 11, 27, 0, 0, i)).toISOString(), model: `m${i}` }));
  await a.ledger.insertEvents(many);
  assert.equal(a.ledger.events({ days: 0, limit: 0 }).length, 2300, 'limit=0 返回全量明细');
  assert.equal(a.ledger.events({ days: 0, limit: 100000 }).length, 2300, '大 limit 不再被 1000 截断');
  assert.equal(a.ledger.events({ days: 0 }).length, 200, '未传 limit 仍默认 200 条');
  let seen = 0;
  const count = await a.ledger.eventsForExport({ days: 0 }, async rows => { seen += rows.length; });
  assert.equal(count, 2300, '流式导出不受上限约束');
  assert.equal(seen, 2300);
  await fs.rm(a.dir, { recursive: true, force: true });
});

test('CodeArts 与 CodeBuddy 的 UA 归一化互不混淆', async () => {
  const { normalizeSoftware } = await import('../src/core/software.ts');
  assert.equal(normalizeSoftware('CodeArts/5.0'), 'CodeArts');
  assert.equal(normalizeSoftware('CodeBuddy/1.0'), 'CodeBuddy');
  assert.notEqual(normalizeSoftware('CodeArts/5.0'), normalizeSoftware('CodeBuddy/1.0'));
});
