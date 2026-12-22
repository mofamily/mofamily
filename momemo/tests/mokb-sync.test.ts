// 墨忆 → 墨库双写（core/mokb-sync.ts）：临时文件用后即删——成功、墨库返回错误、请求失败三种情况都要删；
// 每次同步先清掉上一次留下的文件，旧文件不会混进这一次的入库清单。fetch 与临时目录都注入，不连真实墨库。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { MemoryEntry } from '@mofamily/kernel';
import { syncToMokb } from '../src/core/mokb-sync.ts';

function tmpDir(): string {
  return path.join(os.tmpdir(), `momemo-mokb-sync-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function entry(id: string, content: string): MemoryEntry {
  return {
    id, software: 'workbuddy', project: '示例项目', content, time: '2026-12-14T10:00:00.000Z', collected_at: '2026-12-14T10:05:00.000Z',
    confidence: 'high', tags: [], source_path: 'C:\\mem\\a.md', owner: 'momemo',
  } as MemoryEntry;
}

/** 假的墨库接口：记下每次请求，按给定方式回应。 */
function fakeMokb(respond: 'ok' | 'http-error' | 'throw') {
  const calls: Array<{ url: string; body: { product: string; files: string[] }; auth: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get('Authorization') });
    if (respond === 'throw') throw new Error('connect ECONNREFUSED 127.0.0.1:31320');
    if (respond === 'http-error') return new Response('墨库内部错误', { status: 500 });
    return Response.json({ data: { deposit: { deposited: 2 }, scan: { docs: 2, chunks: 5 } } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const exists = (dir: string) => fs.access(dir).then(() => true, () => false);

test('双写墨库：成功时带上文件清单与令牌，结果带回入库与分片数量，临时文件随即删除', async () => {
  const tempDir = tmpDir();
  const mokb = fakeMokb('ok');
  const result = await syncToMokb([entry('m1', '内容一'), entry('m2', '内容二')], { token: 't-token', port: 31320, fetchImpl: mokb.fetchImpl, tempDir });
  assert.deepEqual(result, { ok: true, deposited: 2, docs: 2, chunks: 5 });
  assert.equal(mokb.calls.length, 1);
  assert.equal(mokb.calls[0].url, 'http://127.0.0.1:31320/api/deposit');
  assert.equal(mokb.calls[0].auth, 'Bearer t-token');
  assert.equal(mokb.calls[0].body.product, 'momemo');
  assert.equal(mokb.calls[0].body.files.length, 2, '两条记忆各写一个 .md 文件');
  assert.equal(await exists(tempDir), false, '成功后临时目录已删除');
});

test('双写墨库：墨库返回错误或请求失败时如实返回原因，临时文件同样删除', async () => {
  for (const respond of ['http-error', 'throw'] as const) {
    const tempDir = tmpDir();
    const result = await syncToMokb([entry('m1', '内容一')], { token: 't-token', port: 31320, fetchImpl: fakeMokb(respond).fetchImpl, tempDir });
    assert.equal(result.ok, false, respond);
    assert.match(result.error ?? '', respond === 'http-error' ? /HTTP 500/ : /请求失败/, respond);
    assert.equal(await exists(tempDir), false, `${respond}：临时目录已删除`);
  }
});

test('双写墨库：上一次同步留下的文件不会混进这一次的入库清单', async () => {
  const tempDir = tmpDir();
  await fs.mkdir(tempDir, { recursive: true });
  await fs.writeFile(path.join(tempDir, '1-旧项目-deadbeef.md'), '上一次同步留下的文件', 'utf8');
  const mokb = fakeMokb('ok');
  const result = await syncToMokb([entry('m1', '内容一')], { token: 't-token', port: 31320, fetchImpl: mokb.fetchImpl, tempDir });
  assert.equal(result.ok, true);
  assert.equal(mokb.calls[0].body.files.length, 1, '只提交这一次写入的文件');
  assert.equal(mokb.calls[0].body.files.some(file => file.includes('旧项目')), false);
});

test('双写墨库：没有条目时不发请求；令牌未就绪时如实说明', async () => {
  const mokb = fakeMokb('ok');
  assert.deepEqual(await syncToMokb([], { token: 't-token', port: 31320, fetchImpl: mokb.fetchImpl, tempDir: tmpDir() }), { ok: true, deposited: 0 });
  assert.equal(mokb.calls.length, 0, '没有条目不请求墨库');
  const noToken = await syncToMokb([entry('m1', '内容一')], { token: '', port: 31320, fetchImpl: mokb.fetchImpl, tempDir: tmpDir() });
  assert.equal(noToken.ok, false);
  assert.match(noToken.error ?? '', /墨库令牌未就绪/);
  assert.equal(mokb.calls.length, 0);
});
