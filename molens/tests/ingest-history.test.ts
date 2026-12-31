// 采集历史（ingest_runs / ingest_run_sources）：写入往返、分页、筛选、清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'molens-ingest-history-'));
}

function sampleRun(overrides: Record<string, unknown> = {}) {
  return {
    id: `run-${Math.random().toString(36).slice(2)}`,
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 412,
    triggerType: 'manual-all' as const,
    triggerSource: null,
    ok: true,
    error: null,
    sourceCount: 3,
    inserted: 12,
    duplicates: 0,
    badLines: 0,
    failed: 0,
    ledgerTotal: 59162,
    sources: [
      { id: 'bridge', label: '墨桥', kind: 'bridge' as const, status: 'changed' as const, inserted: 12, rows: 0, skipped: false },
      { id: 'mofang', label: '墨坊', kind: 'mofang' as const, status: 'unchanged' as const, inserted: 0, rows: 3, skipped: false },
      { id: 'workbuddy', label: 'WorkBuddy', kind: 'adapter' as const, status: 'failed' as const, inserted: 0, rows: 0, skipped: false, error: '读失败' },
    ],
    ...overrides,
  };
}

test('写入 → 读取：run 与逐来源明细往返不丢字段', async () => {
  const dir = await tmpDir();
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const input = sampleRun({ id: 'run-1' });
  await ledger.recordIngestRun(input);

  const { rows, total } = ledger.ingestRuns({ limit: 10, offset: 0 });
  assert.equal(total, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'run-1');
  assert.equal(rows[0].trigger_type, 'manual-all');
  assert.equal(rows[0].inserted, 12);
  assert.equal(rows[0].ledger_total, 59162);

  const detail = ledger.ingestRun('run-1');
  assert.ok(detail);
  assert.equal(detail?.sources.length, 3);
  assert.equal(detail?.sources.find(s => s.source_id === 'workbuddy')?.status, 'failed');
  assert.equal(detail?.sources.find(s => s.source_id === 'workbuddy')?.error, '读失败');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('分页：limit/offset 正确切页，total 为全量', async () => {
  const dir = await tmpDir();
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  for (let i = 0; i < 25; i++) {
    await ledger.recordIngestRun(sampleRun({ id: `run-${i}`, startedAt: new Date(Date.now() + i * 1000).toISOString() }));
  }
  const page1 = ledger.ingestRuns({ limit: 10, offset: 0 });
  const page2 = ledger.ingestRuns({ limit: 10, offset: 10 });
  const page3 = ledger.ingestRuns({ limit: 10, offset: 20 });
  assert.equal(page1.total, 25);
  assert.equal(page1.rows.length, 10);
  assert.equal(page2.rows.length, 10);
  assert.equal(page3.rows.length, 5);
  // 最新在前
  assert.equal(page1.rows[0].id, 'run-24');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('筛选：类型 / 状态 / 来源搜索', async () => {
  const dir = await tmpDir();
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  await ledger.recordIngestRun(sampleRun({ id: 'a', triggerType: 'manual-all', inserted: 5, failed: 0 }));
  await ledger.recordIngestRun(sampleRun({ id: 'b', triggerType: 'auto', inserted: 0, failed: 0 }));
  await ledger.recordIngestRun(sampleRun({ id: 'c', triggerType: 'auto', inserted: 0, failed: 1 }));

  assert.equal(ledger.ingestRuns({ triggerType: 'auto' }).total, 2);
  assert.equal(ledger.ingestRuns({ status: 'changed' }).total, 1);
  assert.equal(ledger.ingestRuns({ status: 'failed' }).total, 1);
  assert.equal(ledger.ingestRuns({ status: 'unchanged' }).total, 1);
  assert.equal(ledger.ingestRuns({ search: 'WorkBuddy' }).total, 3);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('清理：删除 N 天前的记录（含明细），保留范围内的', async () => {
  const dir = await tmpDir();
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  await ledger.recordIngestRun(sampleRun({ id: 'old', startedAt: old }));
  await ledger.recordIngestRun(sampleRun({ id: 'new' }));
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const removed = await ledger.pruneIngestRuns(cutoff);
  assert.equal(removed, 1);
  assert.equal(ledger.ingestRuns({}).total, 1);
  assert.equal(ledger.ingestRun('old'), null);
  assert.ok(ledger.ingestRun('new'));
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('采集历史随 ledger.db 持久化：重开仍在', async () => {
  const dir = await tmpDir();
  const file = path.join(dir, 'ledger.db');
  const ledger1 = await Ledger.open(file);
  await ledger1.recordIngestRun(sampleRun({ id: 'persist-1' }));
  ledger1.close();
  const ledger2 = await Ledger.open(file);
  assert.equal(ledger2.ingestRuns({}).total, 1);
  assert.ok(ledger2.ingestRun('persist-1'));
  ledger2.close();
  await fs.rm(dir, { recursive: true, force: true });
});
