// 重构后新增纯函数模块的单测（2026-12-28）：
// 分页 / 查询参数净化 / 来源中文名 / 展示格式化 / 来源状态四列 / JSONL 增量模板 / 聚合纯函数。
// 这些模块都是「无 I/O、无时钟」的纯函数（jsonl-cursor 用临时目录），用来锁住重构前的行为口径。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pageCount, pageSlice, clampPage } from '../src/core/paging.ts';
import { clampDays, clampInt, asDayString, sanitizeEventFilter, sanitizeSummaryOptions } from '../src/core/query-filter.ts';
import { sourceLabel, SOURCE_LABEL_MAP } from '../src/core/source-labels.ts';
import { fmtPercent, fmtTokens, fmtInt, fmtLatency, fmtTime, fmtCost } from '../src/renderer/src/format.ts';
import { adapterStatus, usageStatus, accessStatus, collectStatus, type SourceStatusContext } from '../src/renderer/src/source-status.ts';
import { readJsonlIncremental } from '../src/core/sources/adapters/jsonl-cursor.ts';
import { percentile, aggregate, groupBy } from '../src/core/ledger-aggregate.ts';
import type { EventRow } from '../src/core/ledger-types.ts';

test('paging：总页数至少 1，切片按 1 起页码，越界页码夹回范围', () => {
  assert.equal(pageCount(0, 20), 1);
  assert.equal(pageCount(41, 20), 3);
  assert.equal(pageCount(40, 20), 2);
  assert.deepEqual(pageSlice([1, 2, 3, 4, 5], 2, 2), [3, 4]);
  assert.deepEqual(pageSlice([1, 2, 3], 9, 2), []);
  assert.equal(clampPage(9, 41, 20), 3);
  assert.equal(clampPage(-1, 41, 20), 1);
});

test('query-filter：非法输入回落默认，合法输入原样放行', () => {
  assert.equal(clampDays('30'), 30);
  assert.equal(clampDays('abc', 7), 7);
  assert.equal(clampDays(0, 7, 0), 0);
  assert.equal(clampDays(99999), 3650);
  assert.equal(clampInt('7', 10, 1, 30), 7);
  assert.equal(clampInt('x', 10, 1, 30), 10);
  assert.equal(clampInt(99, 10, 1, 30), 30);
  assert.equal(asDayString('2026-12-28'), '2026-12-28');
  assert.equal(asDayString('2026-12-28T10:00:00'), '2026-12-28T10:00:00');
  assert.equal(asDayString('not-a-date'), undefined);
  assert.equal(asDayString(20261228), undefined);
  const f = sanitizeEventFilter({ days: '3', from: '2026-01-01', to: 'bad', status: 'failed', limit: '50', source: ' qoder ' });
  assert.equal(f.days, 3);
  assert.equal(f.from, '2026-01-01');
  assert.equal(f.to, undefined);
  assert.equal(f.status, 'failed');
  assert.equal(f.limit, 200);
  assert.equal(f.source, 'qoder');
  assert.equal(sanitizeEventFilter({}).status, 'all');
  assert.deepEqual(sanitizeSummaryOptions(5), { days: 5 });
  assert.equal(sanitizeSummaryOptions('junk').days, 7);
  const s = sanitizeSummaryOptions({ days: 3, fillDays: false, breakdownBySource: true });
  assert.equal(s.fillDays, false);
  assert.equal(s.breakdownBySource, true);
  assert.equal(sanitizeSummaryOptions({ days: 3 }).fillDays, true);
});

test('source-labels：已知来源取中文名，自定义来源加前缀，未知原样返回，映射表冻结', () => {
  assert.equal(sourceLabel('qoder-cn'), 'Qoder CN');
  assert.equal(sourceLabel('qoderwork-cn'), 'QoderWork CN');
  assert.equal(sourceLabel('xiaohuanxiong'), '商汤小浣熊');
  assert.equal(sourceLabel('custom-abc'), '自定义：custom-abc');
  assert.equal(sourceLabel('unknown-x'), 'unknown-x');
  assert.equal(Object.isFrozen(SOURCE_LABEL_MAP), true);
});

test('format：展示格式化口径', () => {
  assert.equal(fmtPercent(0.1234), '12.3%');
  assert.equal(fmtTokens(999), '999');
  assert.equal(fmtTokens(1500), '1.5k');
  assert.equal(fmtTokens(2_500_000), '2.50M');
  assert.equal(fmtTokens(1_000_000_000), '1.00B');
  assert.equal(fmtInt(1234.4), '1,234');
  assert.equal(fmtLatency(null), '—');
  assert.equal(fmtLatency(120), '120ms');
  assert.equal(fmtTime('not-a-time'), '—');
  assert.equal(fmtCost(null), '—');
  assert.equal(fmtCost(0.5, 'CNY'), '¥0.5000');
  assert.equal(fmtCost(2, 'USD'), '$2.00');
  assert.equal(fmtCost(3, 'points'), '3.00');
});

function src(over: Record<string, unknown> = {}): Parameters<typeof adapterStatus>[0] {
  return { id: 's1', enabled: false, adapterImplemented: false, usageKind: 'none', noUsage: false, ...over } as never;
}
function ctx(over: Partial<SourceStatusContext> = {}): SourceStatusContext {
  return { detailPaths: new Map(), states: {}, lastIngest: null, ...over };
}

test('source-status：适配 / 用量 / 接入 / 采集 四列判定', () => {
  assert.equal(adapterStatus(src({ enabled: true }), ctx()).label, '已适配');
  assert.equal(adapterStatus(src({ adapterImplemented: true }), ctx()).label, '已适配');
  assert.equal(adapterStatus(src(), ctx({ detailPaths: new Map([['s1', ['/x']]]) })).label, '已发现 · 未适配');
  assert.equal(adapterStatus(src({ noUsage: true }), ctx()).label, '已发现 · 未适配');
  assert.equal(adapterStatus(src(), ctx()).label, '未发现');
  assert.equal(usageStatus(src({ usageKind: 'exact' })).label, '精确记录');
  assert.equal(usageStatus(src({ usageKind: 'estimated' })).label, '估算记录');
  assert.equal(usageStatus(src()).label, '本机无记录');
  assert.equal(accessStatus(src(), ctx({ states: { s1: { status: 'collected', at: '', inserted: 0 } } })).label, '已接入');
  assert.equal(accessStatus(src(), ctx()).label, '未接入');
  const at = (status: string, extra: Record<string, unknown> = {}) => ctx({ states: { s1: { status, at: '', inserted: 0, ...extra } } });
  assert.equal(collectStatus(src(), at('collecting')).label, '采集中');
  assert.equal(collectStatus(src(), at('failed')).label, '采集失败');
  assert.equal(collectStatus(src(), at('collected', { skipped: true })).label, '源未变化');
  assert.equal(collectStatus(src(), at('collected', { inserted: 3 })).label, '已采集 +3');
  assert.equal(collectStatus(src(), at('collected')).label, '已采集（无新增）');
  assert.equal(collectStatus(src(), ctx({ lastIngest: { adapters: [{ id: 's1', inserted: 5 }] } as never })).label, '已采集 +5');
  assert.equal(collectStatus(src({ adapterImplemented: true }), ctx()).label, '未采集');
  assert.equal(collectStatus(src(), ctx()).label, '—');
});

test('jsonl-cursor：只消费完整行；可疑零产出不推进；截断重读；pathsChanged', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-cursor-'));
  const stateFile = path.join(dir, 's-state.json');
  const file = path.join(dir, 'a.jsonl');
  const opts = {
    files: [file], stateFile,
    parse: (row: Record<string, unknown>) => (row.type === 'evt' ? ({ id: String(row.id) } as never) : null),
    isSuspicious: (_line: string, parsed: Record<string, unknown> | null) => parsed !== null,
  };
  try {
    const l1 = JSON.stringify({ type: 'evt', id: 'e1' }) + '\n';
    const l2 = JSON.stringify({ type: 'evt', id: 'e2' }) + '\n';
    const partial = JSON.stringify({ type: 'evt', id: 'e3' });
    await fs.writeFile(file, l1 + l2 + partial, 'utf8');
    let r = await readJsonlIncremental(opts);
    assert.equal(r.events.length, 2);
    assert.equal(r.badLines, 0);
    assert.equal(r.rows, 1);
    assert.equal(r.pathsChanged, false);
    assert.equal(r.stalled, false, '正常解析时不是 stalled');
    assert.equal(r.state?.files[file], l1.length + l2.length);

    // 本函数不落游标（由主进程入账后写）：未落盘时重读整文件，尾行补全后即可读出 3 条
    await fs.appendFile(file, '\n', 'utf8');
    r = await readJsonlIncremental({ ...opts, stateFile: stateFile });
    assert.equal(r.events.length, 3);
    await fs.writeFile(stateFile, JSON.stringify({ version: 2, files: { [file]: l1.length + l2.length } }), 'utf8');
    r = await readJsonlIncremental(opts);
    assert.equal(r.events.length, 1);
    assert.equal(r.pathsChanged, false);

    // 疑似协议不匹配且零产出：游标停在 0
    await fs.writeFile(file, JSON.stringify({ type: 'unknown', id: 'u1' }) + '\n', 'utf8');
    await fs.writeFile(stateFile, JSON.stringify({ version: 2, files: { [file]: 0 } }), 'utf8');
    r = await readJsonlIncremental(opts);
    assert.equal(r.events.length, 0);
    assert.equal(r.state?.files[file], 0);
    assert.equal(r.stalled, true, '疑似协议不匹配零产出 ⇒ stalled(true)，主进程不得记指纹');

    // 文件被截断（offset > 文件长度）：从头重读
    await fs.writeFile(file, l1, 'utf8');
    await fs.writeFile(stateFile, JSON.stringify({ version: 2, files: { [file]: 99999 } }), 'utf8');
    r = await readJsonlIncremental(opts);
    assert.equal(r.events.length, 1);

    // 游标里的文件全部消失 ⇒ pathsChanged
    await fs.writeFile(stateFile, JSON.stringify({ version: 2, files: { [path.join(dir, 'old.jsonl')]: 10 } }), 'utf8');
    r = await readJsonlIncremental(opts);
    assert.equal(r.pathsChanged, true);

    // rows 口径：countBadLinesInRows 时 = 文件数 + 坏行数
    await fs.writeFile(file, 'not-json\n' + l1, 'utf8');
    await fs.writeFile(stateFile, JSON.stringify({ version: 2, files: {} }), 'utf8');
    r = await readJsonlIncremental({ ...opts, countBadLinesInRows: true });
    assert.equal(r.badLines, 1);
    assert.equal(r.rows, 2);

    const empty = await readJsonlIncremental({ ...opts, files: [] });
    assert.equal(empty.state, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function row(over: Partial<EventRow>): EventRow {
  return {
    id: 'r', software: 's', model: 'm', upstream: 'u', tokens_in: 0, tokens_out: 0, latency_ms: null,
    ok: 1, category: null, time: '2026-12-28T10:00:00.000Z', source: 'claude', http_status: null,
    error_text: null, tokens_cache_read: null, tokens_cache_write: null, tokens_reasoning: null,
    session_id: null, calls_reported: null, cost_amount: null, cost_currency: null, cost_basis: null,
    raw_payload: null, ...over,
  };
}

test('ledger-aggregate：最近邻分位与总量 / 来源分解', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 95), 40);
  const rows = [
    row({ ok: 1, tokens_in: 100, tokens_out: 50, latency_ms: 100, cost_amount: 0.5, cost_basis: 'rule', tokens_cache_read: 100 }),
    row({ ok: 0, tokens_in: 200, tokens_out: null, latency_ms: 300, cost_amount: null, source: 'codex' }),
    row({ ok: 1, tokens_in: 300, tokens_out: 100, latency_ms: 200, cost_amount: 1, cost_basis: 'rule', source: 'codex' }),
  ];
  const a = aggregate(rows, true);
  assert.equal(a.calls, 3);
  assert.equal(a.okCalls, 2);
  assert.equal(a.tokensIn, 600);
  assert.equal(a.tokensOut, 150);
  assert.equal(a.missingTokens, 1);
  assert.equal(a.missingCost, 1);
  assert.equal(a.costTotal, 1.5);
  assert.deepEqual(a.costBasis, { rule: 2 });
  assert.equal(a.p50, 200);
  assert.equal(a.cacheHitRate, 100 / 700);
  assert.deepEqual(a.bySource?.map(s => s.key), ['codex', 'claude']); // 按 tokens 总量降序
  const g = groupBy(rows, r => r.source);
  assert.deepEqual(g.map(x => x.key), ['claude', 'codex']);
  assert.equal(aggregate([]).successRate, 0);
  assert.equal(aggregate([]).cacheHitRate, null);
});
