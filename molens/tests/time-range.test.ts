// 时间范围口径测试：快捷自然日窗口 + 秒级/分/日边界包含语义 + 查询净化放行秒级时刻
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  naturalDayRange, formatLocalDateTime, rangeStartISO, rangeEndISO, dayStartISO, dayEndISO,
} from '../src/core/ledger-time.ts';
import { sanitizeEventFilter } from '../src/core/query-filter.ts';
import { Ledger } from '../src/core/ledger.ts';

test('快捷自然日窗口：今天=00:00:00~现在，近 N 天=含今天往前 N-1 天 00:00:00~现在', () => {
  const now = new Date(2026, 11, 29, 10, 45, 3, 500);
  assert.equal(formatLocalDateTime(now), '2026-12-29T10:45:03');
  assert.deepEqual(naturalDayRange(1, now), { from: '2026-12-29T00:00:00', to: '2026-12-29T10:45:03' });
  assert.deepEqual(naturalDayRange(7, now), { from: '2026-12-23T00:00:00', to: '2026-12-29T10:45:03' });
  assert.deepEqual(naturalDayRange(30, now), { from: '2026-11-30T00:00:00', to: '2026-12-29T10:45:03' });
});

test('范围边界：到秒包含整秒、到分包含整分、到日包含整天；起点按 0 毫秒', () => {
  const local = (y: number, m: number, d: number, hh: number, mm: number, ss: number, ms = 0) =>
    new Date(y, m - 1, d, hh, mm, ss, ms).toISOString();
  assert.equal(rangeStartISO('2026-12-29T10:45:03'), local(2026, 12, 29, 10, 45, 3, 0));
  assert.equal(rangeEndISO('2026-12-29T10:45:03'), local(2026, 12, 29, 10, 45, 3, 999));
  assert.equal(rangeEndISO('2026-12-29T10:45'), local(2026, 12, 29, 10, 45, 59, 999));
  assert.equal(rangeStartISO('2026-12-29'), dayStartISO('2026-12-29'));
  assert.equal(rangeEndISO('2026-12-29'), dayEndISO('2026-12-29'));
  // 带毫秒则精确边界
  assert.equal(rangeEndISO('2026-12-29T10:45:03.250'), local(2026, 12, 29, 10, 45, 3, 250));
});

test('账本按秒查询：同秒内事件被包含，跨秒/跨分正确排除', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-time-range-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  t.after(async () => { ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const local = (hh: number, mm: number, ss: number, ms = 0) => new Date(2026, 11, 29, hh, mm, ss, ms).toISOString();
  const mk = (time: string) => ({
    software: 'atomcode', model: 'm', upstream: 'atomcode', source: 'atomcode',
    tokensIn: 10, tokensOut: 5, latencyMs: 100, ok: true, time, category: null, schema_version: 1,
  });
  await ledger.insertEvents([
    mk(local(10, 45, 2, 999)) as never,
    mk(local(10, 45, 3, 500)) as never,
    mk(local(10, 45, 4, 0)) as never,
  ] as never);
  assert.equal(ledger.events({ from: '2026-12-29T10:45:03', to: '2026-12-29T10:45:03', limit: 0 }).length, 1, '同秒内 03.500 命中');
  assert.equal(ledger.events({ from: '2026-12-29T00:00:00', to: '2026-12-29T10:45:03', limit: 0 }).length, 2, '02.999 被排除、03.500 被包含');
  assert.equal(ledger.events({ from: '2026-12-29T10:45', to: '2026-12-29T10:45', limit: 0 }).length, 3, '到分包含该分全部秒');
  assert.equal(ledger.summary({ from: '2026-12-29T10:45:03', to: '2026-12-29T10:45:03' }).calls, 1);
});

test('查询参数净化放行到秒时刻', () => {
  const f = sanitizeEventFilter({ days: 7, from: '2026-12-29T10:45:03', to: '2026-12-29T10:45:03', limit: 0 });
  assert.equal(f.from, '2026-12-29T10:45:03');
  assert.equal(f.to, '2026-12-29T10:45:03');
});
