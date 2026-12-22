// S-20 硬中断测试：预中止的扫描 → aborted:true、库不动、done 进度必达（被取消的不算结论）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { KbStore } from '../src/core/kb-store.ts';
import { CHUNK_ID_SETTING_KEY, CHUNK_ID_VERSION } from '../src/core/chunks.ts';
import { scanAndAttribute, type ScanProgress } from '../src/service/routes.ts';
import type { KbSource } from '../src/core/kb-settings.ts';

function makeSource(root: string): KbSource {
  return { name: '测试源', root, type: 'dir', ignores: [], enabled: true, prefix: '' };
}

test('S-20：预中止的扫描返回 aborted:true 且不动库', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mokb-abort-'));
  writeFileSync(path.join(tmp, 'a.md'), '# A\n\n内容 A。\n');
  writeFileSync(path.join(tmp, 'b.md'), '# B\n\n内容 B。\n');
  const store = await KbStore.open();
  const progress: ScanProgress[] = [];
  const controller = new AbortController();
  controller.abort(); // 预先中止——扫描第一拍就该退出
  const r = await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, {
    signal: controller.signal,
    onProgress: p => progress.push(p),
  });
  assert.equal(r.aborted, true, '结果带 aborted 标记');
  assert.equal(r.docs, 0, '没有文档入库');
  assert.equal(r.stats.docs, 0, '库仍为空——被取消的扫描不算结论');
  assert.ok(progress.some(p => p.phase === 'done'), 'done 进度必达（浮层收尾）');
  store.close();
});

test('扫描批量持久化：多文档只整库导出一次且重开可恢复', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mokb-batch-'));
  const dbFile = path.join(tmp, 'kb.db');
  for (let i = 0; i < 12; i++) writeFileSync(path.join(tmp, `${i}.md`), `# 文档 ${i}\n\n内容 ${i}。\n`);
  const store = await KbStore.open(dbFile);
  let exports = 0;
  const persist = store.persist.bind(store);
  store.persist = async () => { exports++; await persist(); };
  // mofangProbe 替身：本测试与墨坊无关，不探测真实 registry（离线 → 跳过 agent 标注留痕）
  const result = await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, { mofangProbe: async () => false });
  assert.equal(result.docs, 12);
  assert.equal(exports, 1, '逐文档导出整库改为扫描末一次');
  store.close();
  const reopened = await KbStore.open(dbFile);
  assert.equal(reopened.stats().docs, 12);
  reopened.close();
});

test('S-20：正常扫描（无 signal）不携带 aborted 标记', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mokb-scan-'));
  writeFileSync(path.join(tmp, 'a.md'), '# A\n\n内容 A。\n');
  const store = await KbStore.open();
  const r = await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, { mofangProbe: async () => false });
  assert.equal(r.aborted, undefined);
  assert.equal(r.docs, 1);
  assert.equal(r.chunks >= 1, true);
  store.close();
});

test('#3 分片标识升级：版本不一致触发全量重建且不写时间线噪声', async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'mokb-chunk-version-'));
  const dbFile = path.join(tmp, 'kb.db');
  writeFileSync(path.join(tmp, 'a.md'), '# A\n\n内容 A。\n\n## B\n\n内容 B。\n');
  const store = await KbStore.open(dbFile);

  // 先按当前版本正常入库：时间线应有 created 事件作为对照组。
  await store.setSetting(CHUNK_ID_SETTING_KEY, String(CHUNK_ID_VERSION), false);
  await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, { mofangProbe: async () => false });
  const timelineBefore = store.timelineAll(500).length;
  assert.ok(timelineBefore > 0, '首次扫描正常记录 created 时间线');

  // 模拟旧库：版本号落后，但文件内容没变——仍必须重建分片 id。
  await store.setSetting(CHUNK_ID_SETTING_KEY, '1', false);
  const migrated = await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, { mofangProbe: async () => false });
  assert.equal(migrated.chunkIdMigrated, true, '版本差异触发一次性迁移');
  assert.equal(migrated.events, 0, '升级期间不产生 created/removed 事件');
  assert.equal(store.timelineAll(500).length, timelineBefore, '时间线没有新增分片标识噪声');
  assert.equal(store.getSetting(CHUNK_ID_SETTING_KEY), String(CHUNK_ID_VERSION), '成功后写入当前版本');

  const again = await scanAndAttribute(store, [makeSource(tmp)], undefined, undefined, { mofangProbe: async () => false });
  assert.equal(again.chunkIdMigrated, false, '版本一致后不再重复迁移');
  store.close();
});
