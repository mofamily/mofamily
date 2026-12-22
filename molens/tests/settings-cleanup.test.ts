// 设置 + 清理测试：保留天数钳制 / 持久化回环 / events 清理 / 已消费缓冲文件回收。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, saveSettings, clampRetentionDays, RETENTION_DEFAULT } from '../src/core/settings.ts';
import { pruneEvents, pruneInboundFiles } from '../src/core/cleanup.ts';
import { Ledger } from '../src/core/ledger.ts';
import { ingestInbound, inboundDirOf } from '../src/core/ingest.ts';
import { normalizeCallEvent, type CallEvent } from '@mofamily/kernel';

function event(overrides: Partial<CallEvent> = {}): CallEvent {
  return {
    software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode',
    tokensIn: 10, tokensOut: 20, latencyMs: 100, ok: true,
    time: new Date().toISOString(), category: null, source: 'bridge', schema_version: 1,
    ...overrides,
  };
}

test('保留天数钳制：默认 / 下限 / 上限 / 非法值', () => {
  assert.equal(clampRetentionDays(undefined), RETENTION_DEFAULT);
  assert.equal(clampRetentionDays(180), 180);
  assert.equal(clampRetentionDays(1), 30);
  assert.equal(clampRetentionDays(99999), 720);
  assert.equal(clampRetentionDays('abc'), RETENTION_DEFAULT);
  assert.equal(clampRetentionDays(180.7), 181);
});

test('设置持久化回环：坏 JSON / 缺文件回默认', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-settings-'));
  const saved = await saveSettings(dir, { retentionDays: 90 });
  assert.equal(saved.retentionDays, 90);
  assert.equal((await loadSettings(dir)).retentionDays, 90);
  await fs.writeFile(path.join(dir, 'settings.json'), '{ 坏掉');
  assert.equal((await loadSettings(dir)).retentionDays, RETENTION_DEFAULT);
  await fs.rm(dir, { recursive: true, force: true });
});

test('events 清理：过保留期删除，新数据保留', async () => {
  const ledger = await Ledger.open();
  const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
  await ledger.insertEvents([
    event({ time: old }),
    event({ time: new Date(Date.now() - 60_000).toISOString() }),
  ]);
  const removed = await pruneEvents(ledger, 180);
  assert.equal(removed, 1);
  assert.equal(ledger.stats().events, 1, '窗口外旧数据已删');
  assert.equal(await pruneEvents(ledger, 180), 0, '幂等：再跑不删');
  ledger.close();
});

test('缓冲文件清理：只删「消费到底 + 超龄」的，未消费/新鲜/被占用三态各归其位', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-cleanup-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const bridgeDir = inboundDirOf(dir);
  await fs.mkdir(bridgeDir, { recursive: true });
  const now = Date.now();
  const iso = (offset: number) => new Date(now - offset).toISOString();
  const line = (e: Partial<CallEvent>) => JSON.stringify(normalizeCallEvent(e as CallEvent)) + '\n';
  // consumed-old：1 行 + 采集（游标到底）+ mtime 拨到 10 天前 → 应删除
  await fs.writeFile(path.join(bridgeDir, '2026-11-01.jsonl'), line({ software: 'workbuddy', model: 'm', upstream: 'opencode', time: iso(9 * 24 * 3600_000), ok: true, source: 'bridge' }));
  // consumed-fresh：消费到底但 mtime 现在 → 应保留
  await fs.writeFile(path.join(bridgeDir, '2026-11-19.jsonl'), line({ software: 'workbuddy', model: 'm', upstream: 'opencode', time: iso(60_000), ok: true, source: 'bridge' }));
  // unconsumed-old：mtime 拨旧但游标没到底（人为把游标写成 0 再测？）——直接不采集它，游标无键 → offset 0 < size
  await fs.writeFile(path.join(bridgeDir, '2026-11-02.jsonl'), line({ software: 'workbuddy', model: 'm', upstream: 'opencode', time: iso(8 * 24 * 3600_000), ok: true, source: 'bridge' }));
  await fs.utimes(path.join(bridgeDir, '2026-11-01.jsonl'), new Date(now - 10 * 24 * 3600_000), new Date(now - 10 * 24 * 3600_000));
  await fs.utimes(path.join(bridgeDir, '2026-11-02.jsonl'), new Date(now - 10 * 24 * 3600_000), new Date(now - 10 * 24 * 3600_000));

  await ingestInbound({ dataDir: dir, ledger }); // 前两个文件游标到底；第三个也到底了（它也只有完整行）
  // 修正：第三个文件同样被消费到底 → 手动把游标回拨，模拟「还没消费完」
  const cursorFile = path.join(dir, 'cursor.json');
  const cursor = JSON.parse(await fs.readFile(cursorFile, 'utf8')) as { files: Record<string, number> };
  delete cursor.files['bridge/2026-11-02.jsonl'];
  await fs.writeFile(cursorFile, JSON.stringify(cursor));

  const result = await pruneInboundFiles(dir, 7);
  assert.deepEqual(result.removedFiles, ['bridge/2026-11-01.jsonl'], '消费到底 + 超龄 → 删');
  assert.equal((await fs.readdir(bridgeDir)).sort().join(','), '2026-11-02.jsonl,2026-11-19.jsonl', '未消费的与新鲜的保留');
  assert.deepEqual(result.skippedFiles, []);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});
