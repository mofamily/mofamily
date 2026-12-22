// reopen 回归（2026-11-28 家族审查 P0 实锤的防再犯）：
// kb.db 重开后五张表（chunks/nodes/edges/timeline/settings/op_log）必须全部保留。
// 此前的恢复逻辑只读回 chunks，其余表在内存里被静默清零、并被下一次 persist
// 用空表覆盖磁盘——「重启即丢时间线/扫描源配置」的结构性根因。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KbStore } from '../src/core/kb-store.ts';
import type { ChunkDraft } from '../src/core/chunks.ts';

test('kb.db 重开后五张表整库保留（含损坏文件留档路径）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mokb-reopen-'));
  const file = path.join(dir, 'kb.db');
  const a = await KbStore.open(file);
  const draft: ChunkDraft = { id: 'a#1', doc_path: 'docs/a.md', section: '§1', content: 'hello world', line_start: 1, line_end: 4 };
  await a.replaceDocChunks('docs/a.md', [draft], 'hash-a');
  await a.recordTimeline('docs/a.md', [{ chunk_id: 'a#1', event: 'created', time: '2026-11-28T00:00:00.000Z', source: 'snapshot', summary: '新建文档' }]);
  await a.setSetting('sources', JSON.stringify([{ name: 'docs', root: 'G:/15_mofamily/docs' }]));
  await a.recordOp('scan', '首次全量扫描');
  await a.replaceGraph([{ id: 'n1', kind: 'doc', title: 'a', path: 'docs/a.md' }], [{ from_id: 'n1', to_id: 'n1', kind: 'self', evidence: 'test' }]);
  a.close();

  const b = await KbStore.open(file);
  try {
    assert.equal(b.chunksOfDoc('docs/a.md').length, 1, 'chunks 恢复');
    assert.equal(b.timelineOfDoc('docs/a.md').length, 1, 'timeline 恢复');
    assert.equal(b.timelineAll().length, 1, 'timelineAll 恢复（含 doc_path）');
    assert.equal(b.getSetting('sources'), JSON.stringify([{ name: 'docs', root: 'G:/15_mofamily/docs' }]), 'settings 恢复');
    assert.equal(b.listOps().length, 1, 'op_log 恢复');
    assert.equal(b.graphNodes().length, 1, 'nodes 恢复');
    assert.equal(b.graphEdges().length, 1, 'edges 恢复');
    assert.equal(b.corruptBackup, null, '正常库不产生损坏留档');
  } finally {
    b.close();
  }
});

test('损坏的 kb.db：留档 .corrupt-*.bak 并按空库起步，不再静默吞掉旧数据', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mokb-corrupt-'));
  const file = path.join(dir, 'kb.db');
  await fs.writeFile(file, Buffer.from('this is not a sqlite database at all'));
  const store = await KbStore.open(file);
  assert.ok(store.corruptBackup && store.corruptBackup.endsWith('.bak'), `损坏留档：${store.corruptBackup}`);
  const kept = await fs.readdir(dir);
  assert.ok(kept.some(name => name.endsWith('.bak')), '坏文件留在目录里，没被 persist 覆盖销毁');
  assert.deepEqual(store.chunksOfDoc('anything'), [], '空库起步');
  store.close();
});
