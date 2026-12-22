// V20 内容实体与副本单测：同一份内容放在多个目录时的识别与去重。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContentEntities, groupDuplicates, chunkContentHash, normalizeForHash, dedupeHitsByContent } from '../src/core/content-entity.ts';
import type { ChunkRow } from '../src/core/kb-store.ts';

function row(id: string, doc_path: string, content: string, hash: string, line_start = 1, line_end = 5): ChunkRow {
  return {
    id, doc_path, section: null, content, line_start, line_end,
    project: doc_path.replace(/\\/g, '/').split('/')[0] ?? '(root)',
    updated_at: '2026-12-08T00:00:00.000Z', hash,
  };
}

test('归一化：换行/缩进/行尾空白差异不影响指纹', () => {
  const a = normalizeForHash('# 标题\r\n\r\n  正文  \r\n\r\n\r\n\r\n结尾');
  const b = normalizeForHash('# 标题\n\n正文\n\n结尾');
  assert.equal(a, b, '归一化后一致');
  assert.equal(chunkContentHash('# 标题\r\n\r\n  正文  '), chunkContentHash('# 标题\n\n正文'), '指纹一致');
});

test('同一文件内容出现在两个目录 → 一个文件级实体 + 两条副本', () => {
  const rows = [
    row('a#1', 'docsA/a.md', '内容', 'same-file-hash'),
    row('b#1', 'docsB/a.md', '内容', 'same-file-hash'),
  ];
  const { entities, copies } = buildContentEntities(rows, 'mokb', '2026-12-08T00:00:00.000Z');
  const fileEntities = entities.filter(e => e.kind === 'file');
  assert.equal(fileEntities.length, 1, '同一文件内容只建一个实体');
  const entityCopies = copies.filter(c => c.entity_id === fileEntities[0].id);
  assert.equal(entityCopies.length, 2, '两个路径各一条副本');
  assert.deepEqual(entityCopies.map(c => c.doc_path).sort(), ['docsA/a.md', 'docsB/a.md']);
});

test('canonical 稳定：按 doc_path 升序取首个（结果可复现，不随扫描顺序漂移）', () => {
  const rows = [
    row('z#1', 'zzz/a.md', '内容', 'h'),
    row('a#1', 'aaa/a.md', '内容', 'h'),
  ];
  const a = buildContentEntities(rows, 'mokb');
  const b = buildContentEntities([...rows].reverse(), 'mokb');
  const pick = (r: typeof a) => r.entities.find(e => e.kind === 'file')!.canonical_path;
  assert.equal(pick(a), pick(b), '两种输入顺序得到同一个 canonical');
  assert.equal(pick(a), 'aaa/a.md');
});

test('同一段落出现在不同文件 → 分片级实体（文件 hash 不同时也能识别）', () => {
  const rows = [
    row('a#1', 'x/a.md', '# 标题\n\n共享的一段正文', 'file-hash-1'),
    row('b#1', 'y/b.md', '# 标题\n\n共享的一段正文', 'file-hash-2'),
  ];
  const { entities, copies } = buildContentEntities(rows, 'mokb');
  const chunkEntities = entities.filter(e => e.kind === 'chunk');
  assert.equal(chunkEntities.length, 1, '段落相同 → 一个 chunk 实体');
  const entityCopies = copies.filter(c => c.entity_id === chunkEntities[0].id);
  assert.equal(entityCopies.length, 2, '两处各一条副本');
});

test('重复分组：只列出现在 ≥2 个文档的实体，单份内容不分组', () => {
  const rows = [
    row('a#1', 'docsA/a.md', '重复内容', 'dup'),
    row('b#1', 'docsB/b.md', '重复内容', 'dup'),
    row('c#1', 'docsC/c.md', '独一份', 'unique'),
  ];
  const { entities, copies } = buildContentEntities(rows, 'mokb');
  const groups = groupDuplicates(entities, copies);
  assert.ok(groups.length >= 1, '有重复组');
  const fileGroups = groups.filter(g => g.kind === 'file');
  assert.equal(fileGroups.length, 1, '只有一个重复文件组');
  assert.deepEqual(fileGroups[0].docs, ['docsA/a.md', 'docsB/b.md']);
  assert.ok(!groups.some(g => g.docs.includes('docsC/c.md')), '独一份内容不进重复组');
});

test('检索去重：同内容实体只留首个命中，其余折进 merged_docs', () => {
  const entityOf = (doc: string) => (doc === 'docsA/a.md' || doc === 'docsB/a.md') ? 'content:file:h' : null;
  const { hits, merged } = dedupeHitsByContent(
    [{ doc_path: 'docsA/a.md' }, { doc_path: 'docsB/a.md' }, { doc_path: 'other/c.md' }],
    entityOf,
  );
  assert.equal(hits.length, 2, '重复内容折叠为一条');
  assert.deepEqual(hits.map(h => h.doc_path), ['docsA/a.md', 'other/c.md']);
  assert.equal(merged.length, 1, '只有发生折叠的命中进 merged（无实体的命中不进）');
  assert.deepEqual(merged[0].merged_docs, ['docsB/a.md'], '被折叠的副本路径记在 merged_docs');
});
