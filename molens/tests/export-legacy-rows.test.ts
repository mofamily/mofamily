// 导出→导入的「老行不丢」回归（2026-12-28）
// 背景：dedupe_key / stable_key 两列是后来才加的，老库走 ALTER TABLE 补列 ⇒ 历史行这两列是 NULL，
// 而它们的主键是「内容 hash + 当时的 dedupeKey」⇒ 凭导出的列**算不出**那个 id。
// 旧口径拿重算值判它「不自洽」⇒ 整段历史被当坏行丢掉（换机/重装静默丢数据）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, eventIdOf } from '../src/core/ledger.ts';
import { exportedEventIsConsistent, toExportEventRow } from '../src/core/ledger-portability.ts';

test('导出→导入：缺 key 的老行不被当坏行丢掉（凭 manifest 声明信任导出 id）', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-legacy-export-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const ledger = await Ledger.open(path.join(dir, 'a.db'));
  // 一条「现代行」：带 dedupe_key ⇒ 主键可复算
  const modern = {
    software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode', tokensIn: 1200, tokensOut: 3400,
    latencyMs: 820, ok: true, time: '2026-12-27T12:00:00.000Z', category: null, source: 'workbuddy',
    dedupeKey: 'workbuddy:s1:m1', schema_version: 1,
  };
  await ledger.insertEvents([modern]);
  // 一条「老行」：**带 key 插入**（主键含 key），再把 key 列抹成 NULL —— 模拟「老库 ALTER TABLE 补列」的状态
  const legacyEvent = { ...modern, dedupeKey: 'workbuddy:legacy:m1', time: '2026-12-20T12:00:00.000Z' };
  const legacyId = eventIdOf(legacyEvent);
  await ledger.insertEvents([legacyEvent]);
  await ledger.db.run('UPDATE events SET dedupe_key = NULL WHERE id = ?', [legacyId]);
  const legacyRows = await ledger.events({ days: 0, limit: 0 });
  const exported = legacyRows.map(r => toExportEventRow(r, false));
  assert.equal(exported.length, 2);
  assert.equal(ledger.countRowsWithoutKeys(), 1, '有一行缺 key（老行）');

  const legacyExport = exported.find(r => r.id === legacyId)!;
  const modernExport = exported.find(r => r.id !== legacyId)!;
  // 老行：凭列算不出原 id ⇒ 默认（未声明）判为不可信；声明后信任导出 id
  assert.equal(exportedEventIsConsistent(legacyExport), false, '没声明时仍按算不出判不可信');
  assert.equal(exportedEventIsConsistent(legacyExport, { trustLegacyIds: true }), true, '声明后信任导出 id');
  // 现代行：严格复算，改内容即被发现
  assert.equal(exportedEventIsConsistent(modernExport), true);
  assert.equal(exportedEventIsConsistent({ ...modernExport, tokens_in: 999 }), false, '被篡改的行仍会被拒');
  await ledger.close();
});
