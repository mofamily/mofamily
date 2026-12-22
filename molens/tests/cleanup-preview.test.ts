import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { planInboundCleanup, pruneInboundFiles, cleanupCutoff } from '../src/core/cleanup.ts';
import type { CallEvent } from '@mofamily/kernel';

test('清理预览只统计不删除，执行后与预览一致', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-cleanup-'));
  try {
    const dir = path.join(root, 'inbound', 'bridge');
    await fs.mkdir(dir, { recursive: true });
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const ready = path.join(dir, 'ready.jsonl');
    const writing = path.join(dir, 'writing.jsonl');
    await fs.writeFile(ready, '{}\n');
    await fs.writeFile(writing, '{}\n');
    await fs.utimes(ready, old, old);
    await fs.utimes(writing, old, old);
    await fs.writeFile(path.join(root, 'cursor.json'), JSON.stringify({ version: 2, files: { 'bridge/ready.jsonl': 3, 'bridge/writing.jsonl': 0 } }));
    const preview = await planInboundCleanup(root);
    assert.deepEqual(preview.files, ['bridge/ready.jsonl']);
    assert.equal(await fs.stat(ready).then(() => true), true);
    const result = await pruneInboundFiles(root);
    assert.deepEqual(result.removedFiles, preview.files);
    assert.equal(await fs.stat(ready).then(() => true, () => false), false);
    assert.equal(await fs.stat(writing).then(() => true), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('明细预览不写库，cutoff 与保留天数一致', async () => {
  const ledger = await Ledger.open();
  try {
    const now = Date.now();
    const event: CallEvent = {
      software: 'workbuddy', model: 'm', upstream: 'u', tokensIn: 1, tokensOut: 1,
      latencyMs: 1, ok: true, category: null, source: 'bridge', schema_version: 1,
      time: new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString(),
    };
    await ledger.insertEvents([event]);
    assert.equal(ledger.countBefore(cleanupCutoff(30, now)), 1);
    assert.equal(ledger.stats().events, 1);
  } finally {
    ledger.close();
  }
});
