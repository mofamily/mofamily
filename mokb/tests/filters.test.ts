// T2.3 过滤器单测：文档类型 + 内容变更时间范围（作用于答案的"最新内容"与"路径直达"两段）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KbStore } from '../src/core/kb-store.ts';
import { applyAnswerFilter, assembleAnswer, type AssembledAnswer } from '../src/core/answer.ts';
import { docTypeOf } from '../src/core/chunks.ts';
import type { ZgHit } from '../src/core/zg.ts';

function hit(rank: number, docPath: string, line = 1): ZgHit {
  return { rank, doc_path: docPath, line_start: line, line_end: line + 1, heading: '标题', heading_level: 2, scope: '', preview: '' };
}

test('文档类型判定：按扩展名固定分类（纯函数）', () => {
  assert.equal(docTypeOf('docs/a.md'), 'markdown');
  assert.equal(docTypeOf('docs/a.markdown'), 'markdown');
  assert.equal(docTypeOf('src/a.ts'), 'code');
  assert.equal(docTypeOf('src/a.py'), 'code');
  assert.equal(docTypeOf('conf/a.yaml'), 'config');
  assert.equal(docTypeOf('conf/a.json'), 'config');
  assert.equal(docTypeOf('notes/a.txt'), 'text');
  assert.equal(docTypeOf('docs/a.pdf'), 'pdf');
  assert.equal(docTypeOf('docs/a.xyz'), 'other');
});

test('过滤器：按文档类型过滤答案段', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('docs/note.md', [{ id: 'm1', doc_path: 'docs/note.md', section: 'S', content: 'markdown 内容', line_start: 1, line_end: 2 }], 'h1');
  await store.replaceDocChunks('src/code.ts', [{ id: 'c1', doc_path: 'src/code.ts', section: 'S', content: 'code 内容', line_start: 1, line_end: 2 }], 'h2');

  const answer = assembleAnswer(store, '内容', [hit(1, 'docs/note.md'), hit(2, 'src/code.ts')]);
  assert.equal(answer.latest.length, 2, '不过滤时两段都在');

  const md = applyAnswerFilter(store, answer, { docType: 'markdown' });
  assert.equal(md.latest.length, 1, '只留 markdown');
  assert.equal(md.latest[0].doc_path, 'docs/note.md');

  const code = applyAnswerFilter(store, answer, { docType: 'code' });
  assert.equal(code.latest.length, 1);
  assert.equal(code.latest[0].doc_path, 'src/code.ts');

  const none = applyAnswerFilter(store, answer, { docType: 'pdf' });
  assert.equal(none.latest.length, 0, '没有该类型 → 空结果（如实，不回退）');
  store.close();
});

test('过滤器：无过滤条件时原样返回（不误伤）', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('docs/a.md', [{ id: 'x1', doc_path: 'docs/a.md', section: 'S', content: '内容', line_start: 1, line_end: 2 }], 'h1');
  const answer = assembleAnswer(store, '内容', [hit(1, 'docs/a.md')]);
  const same = applyAnswerFilter(store, answer, {});
  assert.equal(same.latest.length, answer.latest.length);
  store.close();
});

test('过滤器：按内容变更时间范围过滤', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('docs/a.md', [{ id: 'y1', doc_path: 'docs/a.md', section: 'S', content: '内容', line_start: 1, line_end: 2 }], 'h1');
  // 变更史：一次 created（时间基准）
  const base = '2026-12-01T00:00:00.000Z';
  await store.recordTimeline('docs/a.md', [{ chunk_id: 'y1', event: 'created', time: base, source: 'snapshot', summary: '新建' }]);

  const answer = assembleAnswer(store, '内容', [hit(1, 'docs/a.md')]);
  const inRange = applyAnswerFilter(store, answer, { since: '2026-11-01T00:00:00.000Z', until: '2026-12-31T00:00:00.000Z' });
  assert.equal(inRange.latest.length, 1, '区间内 → 保留');

  const before = applyAnswerFilter(store, answer, { until: '2026-11-30T00:00:00.000Z' });
  assert.equal(before.latest.length, 0, '早于区间 → 过滤掉');

  const after = applyAnswerFilter(store, answer, { since: '2026-12-05T00:00:00.000Z' });
  assert.equal(after.latest.length, 0, '晚于区间 → 过滤掉');
  store.close();
});

test('过滤维度端点数据：类型分布 + 时间范围', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('docs/a.md', [{ id: 'z1', doc_path: 'docs/a.md', section: 'S', content: '内容', line_start: 1, line_end: 2 }], 'h1');
  await store.replaceDocChunks('src/b.ts', [{ id: 'z2', doc_path: 'src/b.ts', section: 'S', content: '内容', line_start: 1, line_end: 2 }], 'h2');
  await store.recordTimeline('docs/a.md', [{ chunk_id: 'z1', event: 'created', time: '2026-12-01T10:00:00.000Z', source: 'snapshot', summary: '新建' }]);

  const facets = store.filterFacets();
  const types = facets.types.map(t => t.type).sort();
  assert.deepEqual(types, ['code', 'markdown'], '类型分布如实');
  assert.equal(facets.timeRange.min, '2026-12-01T10:00:00.000Z', '时间范围起点');
  assert.equal(facets.timeRange.max, '2026-12-01T10:00:00.000Z', '时间范围终点');
  store.close();
});
