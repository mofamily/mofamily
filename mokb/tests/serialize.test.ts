import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStateMutator } from '../src/core/serialize.ts';

test('设置并发更新：每个 updater 都基于最新状态，不丢先完成的源', async () => {
  const mutator = createStateMutator({ sources: ['docs'], notify: true }, async next => {
    await new Promise(resolve => setTimeout(resolve, 5));
    return structuredClone(next);
  });
  await Promise.all([
    mutator.update(current => ({ ...current, sources: [...current.sources, 'mochannel'] })),
    mutator.update(current => ({ ...current, notify: false })),
  ]);
  assert.deepEqual(mutator.get(), { sources: ['docs', 'mochannel'], notify: false });
});

test('前一次保存失败不阻塞后续更新', async () => {
  let fail = true;
  const mutator = createStateMutator({ value: 0 }, async next => {
    if (fail) { fail = false; throw new Error('disk busy'); }
    return next;
  });
  await assert.rejects(() => mutator.update(() => ({ value: 1 })), /disk busy/);
  const saved = await mutator.update(() => ({ value: 2 }));
  assert.deepEqual(saved, { value: 2 });
});
