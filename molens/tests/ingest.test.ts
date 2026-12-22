// 采集器测试：游标推进 / 半行等待 / 坏行跳过 / 重放幂等 / 文件截断重置。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { ingestInbound, inboundDirOf, parseLine } from '../src/core/ingest.ts';
import { normalizeCallEvent, type CallEvent } from '@mofamily/kernel';

type RawEvent = Partial<CallEvent> & { software: string; model: string; upstream: string; time: string };

function line(raw: RawEvent): string {
  return `${JSON.stringify(normalizeCallEvent(raw))}\n`;
}

async function fixture(): Promise<{ dir: string; ledger: Ledger; file: string; cleanup: () => Promise<void> }> {
  const dir = path.join(os.tmpdir(), `molens-ingest-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const file = path.join(inboundDirOf(dir), '2026-11-20.jsonl');
  return {
    dir,
    ledger,
    file,
    cleanup: async () => {
      ledger.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

const now = (offsetMs = 0): string => new Date(Date.now() - offsetMs).toISOString();

test('parseLine：坏行返回 null，合法行归一化', () => {
  assert.equal(parseLine('not-json'), null);
  assert.equal(parseLine('[]'), null);
  assert.equal(parseLine(JSON.stringify({ model: 'm', upstream: 'u', time: 'bad-time' })), null);
  assert.equal(parseLine(JSON.stringify({ upstream: 'u', time: now() })), null, '缺 model');
  const ok = parseLine(JSON.stringify({ model: 'm', upstream: 'u', time: now(), ok: true, source: 'bridge' }));
  assert.equal(ok?.model, 'm');
  assert.equal(ok?.software, 'unknown', '缺省 software 归 unknown');
});

test('采集：完整行入账 + 坏行跳过 + 半行等待 + 重放幂等', async () => {
  const ctx = await fixture();
  const e1: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(120_000), ok: true, source: 'bridge', tokensIn: 10, tokensOut: 20, latencyMs: 120 };
  const e2: RawEvent = { software: 'mofang', model: 'sensenova', upstream: 'atomcode', time: now(60_000), ok: true, source: 'bridge', tokensIn: 5, tokensOut: 8, latencyMs: 240 };
  const e3: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(30_000), ok: false, category: 'timeout', source: 'bridge', latencyMs: 30_000 };
  const e3Line = JSON.stringify(normalizeCallEvent({ ...e3, model: 'mimo-half' }));
  const half = e3Line.slice(0, 30);

  await fs.mkdir(inboundDirOf(ctx.dir), { recursive: true });
  await fs.writeFile(ctx.file, line(e1) + line(e2) + 'not-json\n' + line(e1) + half);

  const first = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(first.inserted, 2, '两条新事件入账');
  assert.equal(first.duplicates, 1, '重复行被幂等键拦截');
  assert.equal(first.badLines, 1, '坏行跳过');
  assert.equal(first.completeLines, 4, '半行不计数');

  const second = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(second.inserted, 0, '游标已推进，重读无新增');
  assert.equal(second.completeLines, 0);

  // 补齐半行 + 追加一条：下次只消费新增部分
  await fs.appendFile(ctx.file, `${e3Line.slice(30)}\n` + line({ ...e3, time: now(10_000) }));
  const third = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(third.inserted, 2, '补齐的半行 + 新行各入账一条');
  assert.equal(third.badLines, 0);
  assert.equal(ctx.ledger.stats().events, 4);
  await ctx.cleanup();
});

test('采集：文件截断（offset > size）从头重读，幂等键兜底不重复', async () => {
  const ctx = await fixture();
  const e1: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(120_000), ok: true, source: 'bridge' };
  const bulk: RawEvent = { software: 'workbuddy', model: 'x'.repeat(100), upstream: 'opencode', time: now(90_000), ok: true, source: 'bridge' };
  await fs.mkdir(inboundDirOf(ctx.dir), { recursive: true });
  // 两行（第二行很长）→ 游标推进到两行末尾
  await fs.writeFile(ctx.file, line(e1) + line(bulk));
  const first = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(first.inserted, 2);

  // 重建同名文件且更短（游标超出文件长度）→ 从头读
  const e5: RawEvent = { software: 'mofang', model: 'x', upstream: 'atomcode', time: now(5_000), ok: true, source: 'bridge' };
  await fs.writeFile(ctx.file, line(e5) + line(e1));
  const second = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 1);
  assert.equal(ctx.ledger.stats().events, 3);
  await ctx.cleanup();
});

test('采集：游标损坏/缺失时从头读（幂等键保证不重复计数）', async () => {
  const ctx = await fixture();
  const e1: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(120_000), ok: true, source: 'bridge' };
  await fs.mkdir(inboundDirOf(ctx.dir), { recursive: true });
  await fs.writeFile(ctx.file, line(e1));
  assert.equal((await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger })).inserted, 1);

  await fs.writeFile(path.join(ctx.dir, 'cursor.json'), '{ 损坏的游标');
  const replay = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(replay.inserted, 0);
  assert.equal(replay.duplicates, 1);
  assert.equal(ctx.ledger.stats().events, 1);
  await ctx.cleanup();
});

test('采集多源（T4.3 预留）：inbound 下任意子目录都是数据源，游标键带源前缀', async () => {
  const ctx = await fixture();
  const e1: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(120_000), ok: true, source: 'bridge' };
  const e2: RawEvent = { software: 'mofang', model: 'sensenova', upstream: 'mofang-gateway', time: now(60_000), ok: true, source: 'mofang' };
  const bridgeDir = inboundDirOf(ctx.dir);
  const mofangDir = path.join(inboundDirOf(ctx.dir), '..', 'mofang');
  await fs.mkdir(bridgeDir, { recursive: true });
  await fs.mkdir(mofangDir, { recursive: true });
  await fs.writeFile(path.join(bridgeDir, 'day.jsonl'), line(e1));
  await fs.writeFile(path.join(mofangDir, 'day.jsonl'), line(e2));

  const result = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(result.inserted, 2, '两个源各入账一条');
  assert.equal(result.files, 2);
  const cursor = JSON.parse(await fs.readFile(path.join(ctx.dir, 'cursor.json'), 'utf8')) as { version: number; files: Record<string, number> };
  assert.equal(cursor.version, 2);
  assert.ok(cursor.files['bridge/day.jsonl'] > 0, 'bridge 源游标');
  assert.ok(cursor.files['mofang/day.jsonl'] > 0, 'mofang 源游标');
  await ctx.cleanup();
});

test('游标 v1→v2 迁移：裸文件名自动补 bridge/ 前缀，旧游标不丢进度', async () => {
  const ctx = await fixture();
  const e1: RawEvent = { software: 'workbuddy', model: 'mimo', upstream: 'opencode', time: now(120_000), ok: true, source: 'bridge' };
  await fs.mkdir(inboundDirOf(ctx.dir), { recursive: true });
  const firstLine = line(e1);
  await fs.writeFile(ctx.file, firstLine);
  // v1 时代游标：只有 bridge 一个源，键是裸文件名，进度=第一行末尾
  await fs.writeFile(path.join(ctx.dir, 'cursor.json'), JSON.stringify({ version: 1, files: { '2026-11-20.jsonl': Buffer.byteLength(firstLine) } }));
  const result = await ingestInbound({ dataDir: ctx.dir, ledger: ctx.ledger });
  assert.equal(result.inserted, 0, 'v1 进度已迁移——已消费字节不重读');
  assert.equal(result.badLines, 0);
  const cursor = JSON.parse(await fs.readFile(path.join(ctx.dir, 'cursor.json'), 'utf8')) as { version: number; files: Record<string, number> };
  assert.equal(cursor.version, 2);
  assert.ok(cursor.files['bridge/2026-11-20.jsonl'] >= Buffer.byteLength(firstLine), '迁移后键带前缀');
  assert.equal(ctx.ledger.stats().events, 0, '迁移不产生脏数据');
  await ctx.cleanup();
});
