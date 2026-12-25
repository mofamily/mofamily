// 账本核心测试：幂等写入 / 分位数 / 四维聚合 / 持久化回环。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, percentile, eventIdOf, localDay } from '../src/core/ledger.ts';
import type { CallEvent } from '@mofamily/kernel';

function event(overrides: Partial<CallEvent> = {}): CallEvent {
  return {
    software: 'workbuddy',
    model: 'mimo-v2',
    upstream: 'opencode',
    tokensIn: 10,
    tokensOut: 20,
    latencyMs: 100,
    ok: true,
    time: new Date(Date.now() - 60_000).toISOString(),
    category: null,
    source: 'bridge',
    schema_version: 1,
    ...overrides,
  };
}

test('分位数：nearest-rank（p50/p95）与空样本', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([100, 200, 300, 400], 50), 200);
  assert.equal(percentile([100, 200, 300, 400], 95), 400);
  assert.equal(percentile([7], 95), 7);
});

test('本地日：ISO 时间 → 本地自然日', () => {
  assert.match(localDay('2026-11-20T02:03:04.000Z'), /^\d{4}-\d{2}-\d{2}$/);
});

test('幂等写入：同一事件重放不重复计数', async () => {
  const ledger = await Ledger.open();
  const events = [
    event({ time: new Date(Date.now() - 3 * 60_000).toISOString() }),
    event({ time: new Date(Date.now() - 2 * 60_000).toISOString(), upstream: 'atomcode', latencyMs: 200 }),
  ];
  const first = await ledger.insertEvents(events);
  assert.equal(first.inserted, 2);
  assert.equal(first.duplicates, 0);
  const replay = await ledger.insertEvents(events);
  assert.equal(replay.inserted, 0);
  assert.equal(replay.duplicates, 2);
  assert.equal(ledger.stats().events, 2);
  assert.equal(eventIdOf(events[0]), eventIdOf({ ...events[0] }), '幂等键稳定');
  ledger.close();
});

test('聚合：成功率 / 分位数 / 缺失 token 计数 / 四维分组', async () => {
  const ledger = await Ledger.open();
  const base = Date.now();
  await ledger.insertEvents([
    event({ time: new Date(base - 4 * 60_000).toISOString(), latencyMs: 100 }),
    event({ time: new Date(base - 3 * 60_000).toISOString(), latencyMs: 200 }),
    event({ time: new Date(base - 2 * 60_000).toISOString(), upstream: 'atomcode', ok: false, category: 'timeout', latencyMs: 300 }),
    event({ time: new Date(base - 60_000).toISOString(), upstream: 'atomcode', latencyMs: 400, tokensIn: null, tokensOut: null }),
  ]);
  const summary = ledger.summary(7);
  assert.equal(summary.calls, 4);
  assert.equal(summary.okCalls, 3);
  assert.equal(summary.successRate, 0.75);
  assert.equal(summary.p50, 200);
  assert.equal(summary.p95, 400);
  assert.equal(summary.missingTokens, 1, 'null token 单列计数');
  assert.equal(summary.tokensIn, 30, '前三条各 10，null 按 0 累加，不猜数');

  const opencode = summary.byUpstream.find(row => row.key === 'opencode');
  const atomcode = summary.byUpstream.find(row => row.key === 'atomcode');
  assert.equal(opencode?.calls, 2);
  assert.equal(opencode?.successRate, 1);
  assert.equal(atomcode?.calls, 2);
  assert.equal(atomcode?.successRate, 0.5);
  assert.equal(summary.bySoftware.length, 1, '接出方维度');
  assert.equal(summary.byModel.length, 1, '模型维度');
  assert.equal(summary.byDay.filter(d => d.calls > 0).length, 1, '同一天归入一日（补零日不计入有调用天）');
  assert.equal(summary.byDay.find(d => d.calls > 0)?.calls, 4, '当天 4 次调用');
  ledger.close();
});

test('失败明细：只取 ok=0，分类原样保留', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    event({ time: new Date(Date.now() - 2 * 60_000).toISOString() }),
    event({ time: new Date(Date.now() - 60_000).toISOString(), ok: false, category: 'ratelimit' }),
  ]);
  const failures = ledger.failures(7);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].category, 'ratelimit');
  assert.equal(failures[0].ok, 0);
  ledger.close();
});

test('明细过滤：渠道 / 状态 / 窗口', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    event({ time: new Date(Date.now() - 3 * 60_000).toISOString() }),
    event({ time: new Date(Date.now() - 60_000).toISOString(), upstream: 'atomcode' }),
  ]);
  assert.equal(ledger.events({ days: 7 }).length, 2);
  assert.equal(ledger.events({ days: 7, upstream: 'atomcode' }).length, 1);
  assert.equal(ledger.events({ days: 7, status: 'failed' }).length, 0);
  assert.equal(ledger.events({ days: 7, status: 'ok' }).length, 2);
  ledger.close();
});

test('持久化回环：重启后事件与聚合仍在（重启重算天然幂等）', async () => {
  const dir = path.join(os.tmpdir(), `molens-ledger-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const file = path.join(dir, 'ledger.db');
  const sample = event({ time: new Date(Date.now() - 60_000).toISOString() });
  const first = await Ledger.open(file);
  await first.insertEvents([sample]);
  first.close();

  const reopened = await Ledger.open(file);
  assert.equal(reopened.stats().events, 1);
  const replay = await reopened.insertEvents([sample]);
  assert.equal(replay.inserted, 0, '重启后重放同样幂等');
  reopened.close();
  await fs.rm(dir, { recursive: true, force: true });
});
