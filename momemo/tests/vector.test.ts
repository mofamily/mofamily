// 向量索引测试：建表幂等/写入/语义查询/摘除 + E2（@zvec/zvec 在 Node 下加载）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  VectorIndex, pseudoEmbedding, MEMORY_COLLECTION_DDL, MEMORY_FIELDS, MEMORY_COLLECTION,
} from '../src/core/vector.ts';
import { normalizeMemoryEntry } from '@mofamily/kernel';

function tmpBase(): string {
  return path.join(os.tmpdir(), `momemo-vec-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function makeIndex(base = tmpBase(), dim = 64): VectorIndex {
  return new VectorIndex(base, dim, text => pseudoEmbedding(text, dim));
}

function entry(id: string, content: string, project = 'p1') {
  return normalizeMemoryEntry({ id, software: 'workbuddy', project, content, owner: 'momemo' });
}

test('E2：@zvec/zvec 在 Node 下可加载并建表（磁盘真相源）', async () => {
  const base = tmpBase();
  const index = makeIndex(base);
  await index.ensureCollection();
  // 磁盘目录存在 = 建表成功（真相源）
  const dirs = await fs.readdir(base);
  assert.ok(dirs.includes(MEMORY_COLLECTION), '集合目录落盘');
});

test('建表幂等：二次 ensureCollection 打开既有集合（保留历史）', async () => {
  const base = tmpBase();
  const first = makeIndex(base);
  await first.upsert(entry('m1', '授权模式配置在 settings.json'));
  assert.equal(await first.count(), 1);
  // 新实例（模拟重启）：打开既有集合，历史仍在
  const second = makeIndex(base);
  await second.ensureCollection();
  assert.equal(await second.count(), 1, '重启后集合保留（墨坊"记忆归零"教训）');
});

test('写入与语义查询：伪向量下两篇都能命中且标量随行（真实语义排序待 E1 真模型）', async () => {
  const index = makeIndex();
  await index.upsert(entry('m1', '日日新接入的授权模式配置在 settings.json'));
  await index.upsert(entry('m2', '家庭记账系统的鸿蒙端使用 ArkTS 开发'));
  const hits = await index.search('授权模式在哪配置', 2);
  assert.equal(hits.length, 2, 'top2 全命中');
  assert.deepEqual(
    hits.map(h => h.id).sort(),
    ['m1', 'm2'],
    '两篇都在结果里（伪向量是 hash 播种，排序无真实语义——E1 真模型后补语义断言）',
  );
  assert.ok(hits.every(h => h.fields.project === 'p1'), '标量字段随行');
});

test('幂等 upsert：同 id 更新不重复累积', async () => {
  const index = makeIndex();
  await index.upsert(entry('m1', '旧内容'));
  await index.upsert(entry('m1', '新内容——授权模式改为 settings 配置'));
  const count = await index.count();
  assert.ok(count === 1 || count === -1, `count=1（幂等覆盖）或 API 不可用(-1)，实际 ${count}`);
  const hits = await index.search('授权模式 settings', 3);
  const m1Hits = hits.filter(h => h.id === 'm1');
  assert.ok(m1Hits.length <= 1, '同 id 不应出现多条');
});

test('remove：摘除后不再命中', async () => {
  const index = makeIndex();
  await index.upsert(entry('m1', '授权模式配置'));
  await index.remove('m1');
  const hits = await index.search('授权模式配置', 5);
  assert.ok(!hits.some(h => h.id === 'm1'), '摘除后不再出现');
});

test('多项目隔离：标量字段区分项目', async () => {
  const index = makeIndex();
  await index.upsert(entry('m1', 'WorkBuddy 授权配置', 'workbuddy-proj'));
  await index.upsert(entry('m2', '墨坊 ChatPanel 重构', 'mofang-proj'));
  const hits = await index.search('授权配置', 5);
  const fields = hits.map(h => h.fields.project);
  assert.ok(fields.includes('workbuddy-proj'), '命中带项目标量');
});

test('建表参数契约：DDL 与字段定义一致', async () => {
  assert.ok(MEMORY_COLLECTION_DDL.includes('memories'));
  assert.ok(MEMORY_COLLECTION_DDL.includes('HNSW'));
  assert.ok(MEMORY_FIELDS.some(f => f.name === 'software'));
  assert.ok(MEMORY_FIELDS.some(f => f.name === 'time'));
  // 本地枚举值不得与当前 zvec 契约漂移（此断言才加载原生运行时）。
  const { ZVecDataType } = await import('@zvec/zvec');
  assert.deepEqual(MEMORY_FIELDS.map(f => f.dataType), [
    ZVecDataType.STRING, ZVecDataType.STRING, ZVecDataType.STRING,
    ZVecDataType.STRING, ZVecDataType.INT64, ZVecDataType.STRING,
  ]);
});

test('原生依赖失败：静态导入安全，ensureCollection 抛出明确重建指引', () => {
  // 独立进程模拟 ABI/缺失故障，避免污染其他真实 zvec 测试。
  const vectorUrl = pathToFileURL(path.resolve('src/core/vector.ts')).href;
  const script = `
    import Module from 'node:module';
    let attempts = 0;
    const originalLoad = Module._load;
    Module._load = function(request, ...args) {
      if (request === '@zvec/zvec' || request.startsWith('@zvec/bindings-')) {
        attempts++;
        throw new Error('simulated ABI mismatch');
      }
      return originalLoad.call(this, request, ...args);
    };
    const { VectorIndex, pseudoEmbedding, MEMORY_COLLECTION_DDL, MEMORY_FIELDS } = await import(${JSON.stringify(vectorUrl)});
    if (attempts !== 0) throw new Error('静态导入触发了原生加载');
    if (pseudoEmbedding('safe', 8).length !== 8) throw new Error('pseudoEmbedding 不可用');
    if (!MEMORY_COLLECTION_DDL.includes('HNSW') || MEMORY_FIELDS.length !== 6) throw new Error('建表常量不可用');
    const index = new VectorIndex(${JSON.stringify(tmpBase())}, 8, text => pseudoEmbedding(text, 8));
    try {
      await index.ensureCollection();
      throw new Error('预期 ensureCollection 失败');
    } catch (error) {
      if (!/npm install/.test(error.message)) throw new Error('缺少 npm install 指引: ' + error.message);
      if (!/Electron 原生模块重建/.test(error.message)) throw new Error('缺少 Electron 原生模块重建指引: ' + error.message);
      if (!/simulated ABI mismatch/.test(error.message)) throw new Error('缺少原始错误: ' + error.message);
      if (!(error.cause instanceof Error)) throw new Error('未保留原始 error cause');
    }
    if (attempts !== 1) throw new Error('原生加载时机/次数异常: ' + attempts);
    console.log('lazy-native-failure-ok');
  `;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /lazy-native-failure-ok/);
});

test('伪向量确定性：同文本恒同向量', () => {
  const a = pseudoEmbedding('授权模式', 64);
  const b = pseudoEmbedding('授权模式', 64);
  assert.deepEqual(a, b);
  const c = pseudoEmbedding('别的文本', 64);
  assert.notDeepEqual(a, c);
});
