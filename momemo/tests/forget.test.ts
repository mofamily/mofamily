// 遗忘策略测试（T5.3）：recency/frequency 因子 + 衰减重排。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recencyFactor, frequencyFactor, rerankHits } from '../src/core/forget.ts';

const NOW = new Date('2026-11-21T12:00:00.000Z');

test('recency：半衰期 30 天——30 天前减半，60 天前 1/4，坏时间取中性 0.5', () => {
  assert.equal(recencyFactor('2026-11-21T12:00:00.000Z', NOW), 1);
  assert.equal(recencyFactor('2026-10-22T12:00:00.000Z', NOW), 0.5);
  assert.ok(Math.abs(recencyFactor('2026-09-22T12:00:00.000Z', NOW) - 0.25) < 1e-9);
  assert.equal(recencyFactor('not-a-time', NOW), 0.5);
});

test('frequency：0 次 0.8，5 次封顶 1.0，负数不塌', () => {
  assert.equal(frequencyFactor(0), 0.8);
  assert.equal(frequencyFactor(5), 1.0);
  assert.equal(frequencyFactor(100), 1.0, '封顶');
  assert.equal(frequencyFactor(-3), 0.8);
});

test('重排：新且常用者胜出；从未命中的老条目衰减；未知 id 原样', () => {
  const hits = [
    { id: 'old', score: 0.9 },                        // 90 天前，0 命中 → 0.9 × 0.125 × 0.8 = 0.09
    { id: 'fresh', score: 0.7 },                      // 刚命中，5 次 → 0.7 × 1 × 1 = 0.7
    { id: 'ghost', score: 0.95 },                     // meta 缺失 → 原样 0.95（不猜数）
  ];
  const reranked = rerankHits(hits, id => {
    if (id === 'old') return { time: '2026-08-23T00:00:00.000Z', hits: 0 };
    if (id === 'fresh') return { time: '2026-11-21T11:00:00.000Z', hits: 5, lastHitAt: '2026-11-21T12:00:00.000Z' };
    return undefined;
  }, NOW);
  assert.deepEqual(reranked.map(h => h.id), ['ghost', 'fresh', 'old']);
  assert.equal(reranked[0].decayed, false);
  assert.equal(reranked[1].decayed, true);
  assert.ok(Math.abs(reranked[1].score - 0.7) < 1e-9, `刚命中满分 recency=1（实际 ${reranked[1].score}）`);
  assert.ok(reranked[2].score < 0.1);
});

test('重排：last_hit_at 优先于条目自身时间（最近被用过 = 还活着）', () => {
  const hits = [{ id: 'a', score: 1 }];
  const reranked = rerankHits(hits, () => ({
    time: '2026-01-01T00:00:00.000Z', hits: 5, lastHitAt: '2026-11-20T00:00:00.000Z',
  }), NOW);
  // 1.5 天前命中 → recency≈0.9657，freq=1.0（5 次封顶）→ 0.9657
  assert.ok(reranked[0].score > 0.9 && reranked[0].score < 1, `实际 ${reranked[0].score}`);
});
