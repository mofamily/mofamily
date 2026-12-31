import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SOURCE_STATUS_DICT, SOURCE_STATUS_FILTER_OPTIONS, matchesStatusFilter, isCollecting,
  adapterStatus, usageStatus, accessStatus, collectStatus, type SourceStatusContext,
} from '../src/renderer/src/source-status.ts';
import type { SourceView } from '../src/renderer/src/api.ts';

const src = (over: Partial<SourceView> = {}): SourceView => ({
  id: 'workbuddy', label: 'WorkBuddy', kind: 'adapter', granularity: 'single',
  capabilities: [], readOnly: true, enabled: true, adapterImplemented: true,
  paths: ['~/.workbuddy'], note: '', noUsage: false, usageKind: 'exact', ...over,
} as SourceView);

const ctx = (over: Partial<SourceStatusContext> = {}): SourceStatusContext => ({
  detailPaths: new Map(), states: {}, lastIngest: null, ...over,
});

test('状态字典：筛选下拉按四列分组，选项总数与字典项一致', () => {
  assert.equal(SOURCE_STATUS_FILTER_OPTIONS.length, 4);
  const total = Object.values(SOURCE_STATUS_DICT).reduce((n, col) => n + Object.keys(col).length, 0);
  assert.equal(SOURCE_STATUS_FILTER_OPTIONS.reduce((n, g) => n + g.children.length, 0), total);
});

test('状态字典：判定函数返回值与字典定义一致（单一真源）', () => {
  const s = src();
  const c = ctx();
  assert.deepEqual(adapterStatus(s, c), SOURCE_STATUS_DICT.adapter.adapted);
  assert.deepEqual(usageStatus(s), SOURCE_STATUS_DICT.usage.exact);
  assert.deepEqual(accessStatus(s, c), SOURCE_STATUS_DICT.access.connected);
  assert.deepEqual(collectStatus(s, c), SOURCE_STATUS_DICT.collect.pending);
  assert.equal(isCollecting(s, c), false);
});

test('状态筛选：按列:状态键匹配，且与动态「已采集 +N」兼容', () => {
  const s = src({ usageKind: 'estimated' });
  const c = ctx({ states: { workbuddy: { status: 'collected', at: '', inserted: 7 } } });
  assert.equal(matchesStatusFilter(s, c, null), true);
  assert.equal(matchesStatusFilter(s, c, 'usage:estimated'), true);
  assert.equal(matchesStatusFilter(s, c, 'usage:exact'), false);
  assert.equal(matchesStatusFilter(s, c, 'collect:changed'), true);
  assert.equal(matchesStatusFilter(s, c, 'collect:unchanged'), false);
  assert.equal(matchesStatusFilter(s, c, 'collect:collecting'), false);
  assert.equal(isCollecting(s, ctx({ states: { workbuddy: { status: 'collecting', at: '', inserted: 0 } } })), true);
});
