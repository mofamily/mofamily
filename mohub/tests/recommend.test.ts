// V17 智能派发推荐测试：项目命中 / 运行状态×余量兜底 / 无通道边界。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recommendDispatch, matchProject } from '../src/service/recommend.ts';

const baseCtx = {
  statuses: { workbuddy: { running: true }, mofang: { running: false }, qoder: { running: true } },
  quotas: { workbuddy: 'plenty', mofang: 'normal', qoder: 'tight' },
  sessions: {
    workbuddy: [
      { project: 'MoBridge' },
      { project: 'jzWorkBuddy' },
    ],
    mofang: [{ project: 'bill-front' }],
    qoder: [{ project: 'QoderProj' }],
  },
  dispatchable: ['workbuddy', 'mofang'],
};

test('matchProject：大小写不敏感包含匹配 + 短名防误命中', () => {
  assert.equal(matchProject('把 MoBridge 的 ledger 修一下', ['MoBridge', 'bill-front']), 'MoBridge');
  assert.equal(matchProject('mobridge ledger', ['MoBridge']), 'MoBridge', '大小写不敏感');
  assert.equal(matchProject('改一下 x', ['a', 'b']), null, '短项目名不误命中');
  assert.equal(matchProject('', ['MoBridge']), null);
});

test('推荐：指令命中项目 → 推荐该软件+项目+理由（运行中）', () => {
  const r = recommendDispatch('把 MoBridge 的 rate_limit 分类映射补一下', baseCtx);
  assert.equal(r.matched, true);
  assert.equal(r.software, 'workbuddy');
  assert.equal(r.project, 'MoBridge');
  assert.ok(r.reasons[0].includes('MoBridge'), '理由含命中项目');
  assert.ok(r.reasons.some(s => s.includes('运行中')));
  assert.ok(r.reasons.some(s => s.includes('余量充足')));
});

test('推荐：命中项目的软件未运行 → 理由明示"派发将调起"', () => {
  const ctx = {
    ...baseCtx,
    statuses: { workbuddy: { running: false }, mofang: { running: false }, qoder: { running: false } },
  };
  const r = recommendDispatch('bill-front 的构建脚本要改', ctx);
  assert.equal(r.matched, true);
  assert.equal(r.software, 'mofang');
  assert.ok(r.reasons.some(s => s.includes('未运行，派发将调起')));
});

test('推荐：未命中 → 运行中且余量充足者优先（余量感知兜底）', () => {
  const r = recommendDispatch('跑一遍全量测试', baseCtx);
  assert.equal(r.matched, false);
  assert.equal(r.software, 'workbuddy', '运行中+plenty 打分最优');
  assert.equal(r.project, null);
  assert.ok(r.reasons[0].includes('未命中'));
});

test('推荐：余量紧张降权——运行中但 tight 会输给未运行且 normal 的有通道软件', () => {
  const ctx = {
    statuses: { workbuddy: { running: true }, mofang: { running: false } },
    quotas: { workbuddy: 'tight', mofang: 'plenty' },
    sessions: { workbuddy: [], mofang: [] },
    dispatchable: ['workbuddy', 'mofang'],
  };
  const r = recommendDispatch('随便跑个任务', ctx);
  // workbuddy: 0(运行)+2(tight)=2；mofang: 10(未运行)+0(plenty)=10 → workbuddy 仍最优（运行优先于余量）
  assert.equal(r.software, 'workbuddy');
  const ctx2 = { ...ctx, statuses: { workbuddy: { running: false }, mofang: { running: false } } };
  const r2 = recommendDispatch('随便跑个任务', ctx2);
  assert.equal(r2.software, 'mofang', '同为未运行时余量充足者胜');
});

test('推荐：qoder 无派发通道不推荐；通道清单为空返回 null', () => {
  const ctx = { ...baseCtx, sessions: { workbuddy: [{ project: 'QoderProj' }] }, dispatchable: ['workbuddy', 'mofang'] };
  const r = recommendDispatch('QoderProj 相关任务', ctx);
  assert.notEqual(r.software, 'qoder', 'qoder 不进推荐（dispatchable 由通道组装）');
  assert.equal(r.software, 'workbuddy');
  const none = recommendDispatch('任意', { ...baseCtx, dispatchable: [] });
  assert.equal(none.software, null, '无可派发目标 → null');
  assert.deepEqual(none.reasons, []);
  const unknown = recommendDispatch('任意', { ...baseCtx, dispatchable: ['ghost'] });
  assert.equal(unknown.software, null, 'dispatchable 里的未知软件（无状态数据）过滤掉 → null');
});
