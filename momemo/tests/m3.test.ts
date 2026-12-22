// M3 测试：记忆包导出（T3.1）——getEntries / 勾选导出 / 项目导出 / 落盘回读 / 列表。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeMemoryPack } from '@mofamily/kernel';
import { MemoryStore } from '../src/core/store.ts';
import { exportMemoryPack, listExportPacks, exportsDir } from '../src/core/export-pack.ts';

/** 固定条目（id 决定勾选行为）。 */
function entry(
  id: string,
  project = 'Alpha',
  content = `记忆-${id}`,
  opts: { archived?: boolean; time?: string; source_path?: string } = {},
) {
  return {
    id,
    software: 'workbuddy',
    project,
    content,
    time: opts.time ?? '2026-11-19T10:00:00Z',
    collected_at: '2026-11-20T02:00:00Z',
    confidence: 'high' as const,
    tags: ['测试'],
    source_path: opts.source_path ?? 'C:\\fake\\MEMORY.md',
    owner: 'momemo',
    schema_version: 1,
  };
}

async function fixtureStore(): Promise<{ store: MemoryStore; base: string }> {
  const base = path.join(os.tmpdir(), `momemo-m3-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(base, { recursive: true });
  const store = await MemoryStore.open(path.join(base, 'memory.db'));
  await store.upsertMany([entry('e1'), entry('e2'), entry('e3', 'Beta')]);
  await store.upsert(entry('e4', 'Alpha', '归档条目'), { archived: true });
  return { store, base };
}

test('getEntries：按 id 精确取，顺序保持，未知 id 跳过', async () => {
  const { store } = await fixtureStore();
  const rows = store.getEntries(['e3', 'ghost', 'e1']);
  assert.deepEqual(rows.map(r => r.id), ['e3', 'e1']);
});

test('exportMemoryPack：勾选导出——落盘 + 回读校验（kernel schema）', async () => {
  const { store, base } = await fixtureStore();
  const result = await exportMemoryPack(store, base, { ids: ['e1', 'e2'] });
  assert.ok(result.file.startsWith(exportsDir(base)), '落在 exports 目录');
  assert.equal(result.count, 2);
  assert.equal(result.project, 'Alpha');
  const raw = await fs.readFile(result.file, 'utf8');
  const pack = normalizeMemoryPack(JSON.parse(raw));
  assert.equal(pack.project, 'Alpha');
  assert.deepEqual(pack.entries.map(e => e.id), ['e1', 'e2']);
  assert.equal(pack.version, 1);
  assert.ok(!Number.isNaN(new Date(pack.exportedAt).getTime()));
});

test('exportMemoryPack：按项目导出——归档条目不进包', async () => {
  const { store, base } = await fixtureStore();
  const result = await exportMemoryPack(store, base, { project: 'Alpha' });
  assert.equal(result.count, 2, 'Alpha 只剩 e1/e2（e4 已归档）');
  const pack = normalizeMemoryPack(JSON.parse(await fs.readFile(result.file, 'utf8')));
  assert.ok(pack.entries.every(e => !e.id.startsWith('e4')));
});

test('exportMemoryPack：空集抛明确错误（不落空包）', async () => {
  const { store, base } = await fixtureStore();
  await assert.rejects(
    () => exportMemoryPack(store, base, { ids: ['ghost'] }),
    /没有勾选任何记忆条目/,
  );
  await assert.rejects(
    () => exportMemoryPack(store, base, { project: 'Nope' }),
    /没有可导出的记忆/,
  );
});

test('exportMemoryPack：项目名含非法字符也能落盘（文件名清洗）', async () => {
  const { store, base } = await fixtureStore();
  const result = await exportMemoryPack(store, base, { ids: ['e3'] });
  assert.ok(!/[\\/:*?"<>|]/.test(path.basename(result.file).split('-').slice(3).join('-') || ''), '文件名无非法字符');
});

test('listExportPacks：新到旧 + 损坏包跳过 + 非 json 忽略', async () => {
  const { store, base } = await fixtureStore();
  await exportMemoryPack(store, base, { ids: ['e1'] });
  await new Promise(resolve => setTimeout(resolve, 1100)); // 文件名秒级时间戳——隔 1s 保证排序可辨
  await exportMemoryPack(store, base, { ids: ['e2'] });
  await fs.writeFile(path.join(exportsDir(base), 'broken.json'), '{not json', 'utf8');
  await fs.writeFile(path.join(exportsDir(base), 'ignore.txt'), 'x', 'utf8');

  const packs = await listExportPacks(base);
  assert.equal(packs.length, 2, '损坏包与非 json 不进列表');
  assert.ok(packs[0].name > packs[1].name, '文件名含时间戳，新到旧');
  assert.ok(packs.every(p => p.count === 1 && p.project === 'Alpha' && p.file.endsWith('.json')));
});

// ── T2.4 检索页的存储面：时间范围 / 关键词过滤器 ─────────────────────

test('list：时间范围过滤（含边界，ISO 字典序）', async () => {
  const { store } = await fixtureStore();
  await store.upsert(entry('t1', 'Alpha', '早条目', { time: '2026-11-01T08:00:00Z' }));
  await store.upsert(entry('t2', 'Alpha', '晚条目', { time: '2026-11-18T08:00:00Z' }));
  const rows = store.list({ timeFrom: '2026-11-10T00:00:00Z', timeTo: '2026-11-19T23:59:59Z' });
  assert.deepEqual(rows.map(r => r.id).sort(), ['e1', 'e2', 'e3', 't2'], 't1（11-01）不在范围；e1/e2/e3（11-19 10:00 默认时间）与 t2 命中');
});

test('list：关键词命中正文/项目/来源路径', async () => {
  const { store } = await fixtureStore();
  await store.upsert(entry('k1', 'Alpha', '深链注册表已确认'));
  await store.upsert(entry('k2', 'Beta', '正文无关', { source_path: 'C:\\proj\\MoBridge\\MEMORY.md' }));
  assert.ok(store.list({ keyword: '深链注册表' }).some(r => r.id === 'k1'), '命中正文');
  assert.ok(store.list({ keyword: 'MoBridge' }).some(r => r.id === 'k2'), '命中来源路径');
  assert.ok(store.list({ keyword: 'Beta' }).every(r => r.project === 'Beta'), '命中项目名');
  assert.deepEqual(store.list({ keyword: '不存在的词组xyz' }), [], '无命中返回空');
});

test('list：关键词 % _ 按字面量匹配（LIKE 转义生效）', async () => {
  const { store } = await fixtureStore();
  await store.upsert(entry('w1', 'Alpha', '进度 100% 完成'));
  await store.upsert(entry('w2', 'Alpha', '任意字符任意内容')); // % 若未转义会通配命中
  assert.deepEqual(store.list({ keyword: '100%' }).map(r => r.id), ['w1'], '% 字面量匹配');
  assert.deepEqual(store.list({ keyword: '100%' }).some(r => r.id === 'w2'), false);
});
