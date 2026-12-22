// M2/M3 测试：快照归因（created/updated/removed + 前版摘要）+ 答案组装四段式 + timeline 回环。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { splitMarkdownIntoChunks } from '../src/core/chunks.ts';
import { KbStore } from '../src/core/kb-store.ts';
import { diffDocChunks } from '../src/core/snapshot.ts';
import { assembleAnswer } from '../src/core/answer.ts';
import type { ZgHit } from '../src/core/zg.ts';

const DOC = 'momemo/dev/开发文档.md';
const V1 = `# 标题 A

内容 A v1。

## 标题 B

内容 B v1。
`;
const V2 = `# 标题 A

内容 A v2（改了）。

## 标题 B

内容 B v1。
`;

function hit(rank: number, docPath: string, lineStart: number, lineEnd = lineStart + 3): ZgHit {
  return {
    rank, doc_path: docPath, line_start: lineStart, line_end: lineEnd,
    heading: '命中标题', heading_level: 3, scope: '文档::章节', preview: '预览行',
  };
}

test('快照 diff：首次全 created', async () => {
  const store = await KbStore.open();
  const drafts = splitMarkdownIntoChunks(DOC, V1);
  const events = diffDocChunks([], drafts, DOC);
  assert.ok(events.every(e => e.event === 'created'), '首次全 created');
  assert.ok(events.every(e => e.source === 'snapshot'));
  assert.ok(events.every(e => e.summary.length > 0));
});

test('快照 diff：改一段 → 只有变化分片 updated（未变分片不产生事件）', async () => {
  const store = await KbStore.open();
  const v1 = splitMarkdownIntoChunks(DOC, V1);
  await store.replaceDocChunks(DOC, v1, 'h1');
  const oldRows = store.chunksOfDoc(DOC);
  const v2 = splitMarkdownIntoChunks(DOC, V2);
  const events = diffDocChunks(oldRows, v2, DOC);
  assert.equal(events.length, 1, '只有标题 A 的分片变化');
  assert.equal(events[0].event, 'updated');
  assert.ok(events[0].summary.includes('前版'), '保留前版摘要');
  assert.ok(events[0].summary.includes('现版'));
});

test('快照 diff：删分片 → removed（前版摘要保留）', async () => {
  const store = await KbStore.open();
  const v1 = splitMarkdownIntoChunks(DOC, V1);
  await store.replaceDocChunks(DOC, v1, 'h1');
  const oldRows = store.chunksOfDoc(DOC);
  const removed = splitMarkdownIntoChunks(DOC, '# 标题 A\n\n只剩一级标题。');
  const events = diffDocChunks(oldRows, removed, DOC);
  assert.ok(events.some(e => e.event === 'removed'), '被删的 H2 分片产生 removed');
  const removedEvent = events.find(e => e.event === 'removed')!;
  assert.ok(removedEvent.summary.includes('前版'));
});

test('快照 diff：section 重命名 = 旧 removed + 新 created（历史不丢）', async () => {
  const store = await KbStore.open();
  const v1 = splitMarkdownIntoChunks(DOC, '# 标题 A\n\n内容。');
  await store.replaceDocChunks(DOC, v1, 'h1');
  const oldRows = store.chunksOfDoc(DOC);
  const v2 = splitMarkdownIntoChunks(DOC, '# 标题 A 改名\n\n内容。');
  const events = diffDocChunks(oldRows, v2, DOC);
  assert.ok(events.some(e => e.event === 'removed'));
  assert.ok(events.some(e => e.event === 'created'));
});

test('timeline 回环：recordTimeline → timelineOfDoc（removed 事件也能查到）', async () => {
  const base = path.join(os.tmpdir(), `mokb-m2-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const store = await KbStore.open(path.join(base, 'kb.db'));
  const v1 = splitMarkdownIntoChunks(DOC, V1);
  const drafts = splitMarkdownIntoChunks(DOC, V2);
  const events = diffDocChunks(v1, drafts, DOC);
  await store.recordTimeline(DOC, events);
  const rows = store.timelineOfDoc(DOC);
  assert.equal(rows.length, events.length);
  assert.ok(rows.every(r => r.time && r.source === 'snapshot'));
  // removed 分片（id 不在 chunks 表）也能查到——doc_path 关联
  await store.recordTimeline(DOC, [{ chunk_id: 'gone-chunk', event: 'removed', time: new Date().toISOString(), source: 'snapshot', summary: '已删分片' }]);
  assert.equal(store.timelineOfDoc(DOC).length, events.length + 1, 'removed 事件不丢');
});

test('答案组装：四段式（最新内容/时间线/关联文档/路径直达）', async () => {
  const base = path.join(os.tmpdir(), `mokb-m2-answer-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const store = await KbStore.open(path.join(base, 'kb.db'));
  // 命中文档 + 同项目邻居
  await store.replaceDocChunks(DOC, splitMarkdownIntoChunks(DOC, V1), 'h1');
  await store.replaceDocChunks('momemo/dev/开发文档2.md', splitMarkdownIntoChunks('momemo/dev/开发文档2.md', '# 另一篇\n\n邻居内容。'), 'h2');
  await store.recordTimeline(DOC, [{ chunk_id: 't1', event: 'updated', time: '2026-11-20T10:00:00Z', source: 'snapshot', summary: '历史事件' }]);
  // 跨项目文档（不应出现在关联段）
  await store.replaceDocChunks('mohub/dev/x.md', splitMarkdownIntoChunks('mohub/dev/x.md', '# 跨项目'), 'h3');

  const hits: ZgHit[] = [hit(1, DOC, 2)];
  const answer = assembleAnswer(store, '测试 查询', hits);

  assert.equal(answer.query, '测试 查询');
  assert.equal(answer.latest.length, 1, '命中行落在某分片');
  assert.equal(answer.latest[0].project, 'momemo');
  assert.equal(answer.timeline.length, 1);
  assert.ok(answer.related.some(r => r.doc_path === 'momemo/dev/开发文档2.md'), '同项目邻居');
  assert.ok(answer.related.every(r => r.project === 'momemo'), '跨项目不进关联段');
  assert.deepEqual(answer.paths, [{ doc_path: DOC, line_start: 2, line_end: 5 }]);
});

test('答案组装：短关键字过滤语义相似但不含关键字的文档', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks(DOC, splitMarkdownIntoChunks(DOC, V1), 'h1');
  const keyword = assembleAnswer(store, '墨匣', [hit(1, DOC, 2)]);
  assert.deepEqual(keyword.latest, []);
  assert.deepEqual(keyword.paths, []);
  const literal = assembleAnswer(store, 'v1', [hit(1, DOC, 2)]);
  assert.equal(literal.latest.length, 1, '真正包含关键字的文档仍可命中');
  store.close();
});

test('答案组装：忽略 zg 残留的已删文档命中', async () => {
  const store = await KbStore.open();
  const answer = assembleAnswer(store, '墨匣', [hit(1, 'removed/墨匣.md', 1)]);
  assert.deepEqual(answer.latest, []);
  assert.deepEqual(answer.paths, []);
  assert.deepEqual(answer.timeline, []);
  assert.deepEqual(answer.related, []);
  store.close();
});

test('答案组装：多命中去重（同文档多段只留一份时间线）', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks(DOC, splitMarkdownIntoChunks(DOC, V1), 'h1');
  const hits: ZgHit[] = [hit(1, DOC, 2), hit(2, DOC, 6)];
  const answer = assembleAnswer(store, 'q', hits);
  assert.equal(answer.latest.length, 2, '两个不同分片各一段');
  assert.equal(answer.timeline.length, 0, '同文档时间线只取一次');
});
