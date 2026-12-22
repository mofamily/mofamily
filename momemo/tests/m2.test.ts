// M2 测试：设置归一化 / 待索引队列 / 采集调度器（幂等 + 重试）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/core/store.ts';
import { VectorIndex, pseudoEmbedding } from '../src/core/vector.ts';
import {
  normalizeMomemoSettings, readMomemoSettings, writeMomemoSettings, MOMEMO_SETTINGS_DEFAULTS,
} from '../src/core/settings.ts';
import { runCollect } from '../src/core/scheduler.ts';
import { createWorkbuddyCollector, workbuddyMemoryPaths } from '../src/adapters/workbuddy.ts';
import type { WorkbuddyMemoryPaths } from '../src/adapters/workbuddy.ts';

const DIM = 64;
const embed = (text: string) => pseudoEmbedding(text, DIM);

function tmpDir(): string {
  return path.join(os.tmpdir(), `momemo-m2-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function entry(id: string, content: string) {
  return { id, software: 'workbuddy', project: 'p1', content, owner: 'momemo' };
}

/** 构造 WorkBuddy memory fixture（RAW_JSON 格式，采集器可读）。 */
async function fixtureWb(): Promise<WorkbuddyMemoryPaths> {
  const home = tmpDir();
  const memoryDir = path.join(home, 'memory');
  await fs.mkdir(memoryDir, { recursive: true });
  const uid = '11111111-2222-3333-4444-555555555555';
  const body = [
    `# WorkBuddy Memory — ${uid}`,
    'RAW_JSON_START',
    JSON.stringify({
      memoryBlock: [{ content: '授权模式配置在 settings.json', timestamp: Date.now(), uid: 'u1', version: 1 }],
      version: 1,
      updatedAt: Date.now(),
    }),
    'RAW_JSON_END',
  ].join('\n');
  await fs.writeFile(path.join(memoryDir, `${uid}_memory.md`), body, 'utf8');
  return workbuddyMemoryPaths(home);
}

test('settings：归一化回环 + 非法回落', async () => {
  const wbOnly = { workbuddy: true, trae: false, qoder: false, mofang: false };
  assert.deepEqual(normalizeMomemoSettings({ autoCollect: false, collectIntervalMinutes: 15 }),
    { autoCollect: false, collectIntervalMinutes: 15, collectSources: wbOnly, mokbDualWrite: false });
  assert.equal(normalizeMomemoSettings({ collectIntervalMinutes: 1 }).collectIntervalMinutes, 5, '低于下限夹回 5');
  assert.equal(normalizeMomemoSettings({ collectIntervalMinutes: 'abc' }).collectIntervalMinutes,
    MOMEMO_SETTINGS_DEFAULTS.collectIntervalMinutes, '非法字符串回落默认');
  assert.equal(normalizeMomemoSettings(null).autoCollect, true);
  // 源开关（V17 多源）：合法值生效、脏值回落默认
  assert.deepEqual(normalizeMomemoSettings({ collectSources: { trae: true, mofang: 'yes', zcode: true } }).collectSources,
    { workbuddy: true, trae: true, qoder: false, mofang: false }, 'trae 开、未知键忽略、脏值回落默认');
  // 双写墨库开关（2026-12-14 新增）：缺省回落默认；合法值生效；脏值回落默认
  assert.equal(normalizeMomemoSettings({}).mokbDualWrite, MOMEMO_SETTINGS_DEFAULTS.mokbDualWrite, '缺省回落默认');
  assert.equal(normalizeMomemoSettings({ mokbDualWrite: true }).mokbDualWrite, true, '合法值生效');
  assert.equal(normalizeMomemoSettings({ mokbDualWrite: 'yes' }).mokbDualWrite, MOMEMO_SETTINGS_DEFAULTS.mokbDualWrite, '脏值回落默认');
  const file = path.join(tmpDir(), 'settings.json');
  const written = { autoCollect: false, collectIntervalMinutes: 60, collectSources: { workbuddy: true, trae: true, qoder: false, mofang: true }, mokbDualWrite: true };
  await writeMomemoSettings(file, written);
  assert.deepEqual(await readMomemoSettings(file), written, '源开关与双写开关写入读回一致');
});

test('pending：待索引标记/摘除/计数', async () => {
  const store = await MemoryStore.open(path.join(tmpDir(), 'memory.db'));
  await store.upsertMany([entry('m1', '内容一'), entry('m2', '内容二')], { pendingIndex: true });
  assert.equal(store.pendingCount(), 2);
  assert.deepEqual(store.pendingEntries().map(e => e.id).sort(), ['m1', 'm2']);
  await store.markIndexed('m1');
  assert.equal(store.pendingCount(), 1);
  assert.deepEqual(store.pendingEntries().map(e => e.id), ['m2']);
});

test('pending：持久化恢复后队列保留（重启不丢）', async () => {
  const file = path.join(tmpDir(), 'memory.db');
  const first = await MemoryStore.open(file);
  await first.upsertMany([entry('m1', '内容一')], { pendingIndex: true });
  first.close();
  const second = await MemoryStore.open(file);
  assert.equal(second.pendingCount(), 1, '重启后待索引状态保留');
});

test('调度器：run 采集→索引→幂等（二次 run 无重复）', async () => {
  const wb = await fixtureWb();
  const base = tmpDir();
  const store = await MemoryStore.open(path.join(base, 'memory.db'));
  const vector = new VectorIndex(base, DIM, embed);
  const logs: string[] = [];
  const first = await runCollect({ store, vector, collectors: () => [createWorkbuddyCollector(wb)], log: m => logs.push(m) });
  assert.equal(first.collected, 1);
  assert.equal(first.added, 1);
  if (first.indexed !== 1) {
    console.error('索引失败日志:', logs);
  }
  assert.equal(first.indexed, 1, '向量索引成功');
  assert.equal(first.pendingAfter, 0, '无积压');
  assert.deepEqual(first.perSource, [{ source: 'workbuddy', collected: 1, added: 1, updated: 0, indexed: 1 }], '按源明细');
  const second = await runCollect({ store, vector, collectors: () => [createWorkbuddyCollector(wb)], log: m => logs.push(m) });
  assert.equal(second.added, 0, '幂等键去重：二次采集不新增');
  assert.equal(second.updated, 1, 'version 未变也走 upsert（内容相同）');
  assert.equal(second.pendingAfter, 0);
});

test('调度器：向量失败→入待索引队列→重试成功后清零', async () => {
  const wb = await fixtureWb();
  const base = tmpDir();
  await fs.mkdir(base, { recursive: true });
  const store = await MemoryStore.open(path.join(base, 'memory.db'));
  const logs: string[] = [];
  // 指向一个文件的 basePath——zvec 建目录必然失败，触发待索引
  const brokenFile = path.join(base, 'not-a-dir');
  await fs.writeFile(brokenFile, 'x');
  const brokenVector = new VectorIndex(brokenFile, DIM, embed);
  const first = await runCollect({ store, vector: brokenVector, collectors: () => [createWorkbuddyCollector(wb)], log: m => logs.push(m) });
  assert.equal(first.pendingAfter, 1, '索引失败留在待索引队列');
  assert.equal(store.pendingCount(), 1);
  // 修好向量层（正常目录）——重试成功清零
  const goodVector = new VectorIndex(path.join(base, 'vec'), DIM, embed);
  const retry = await runCollect({ store, vector: goodVector, collectors: () => [createWorkbuddyCollector(wb)], log: m => logs.push(m) });
  assert.equal(retry.pendingAfter, 0, '重试后队列清零');
  assert.equal(retry.indexed, 1, '历史积压被补索引');
});
