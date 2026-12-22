// 能力注册表测试（无锁分片语义）：登记/心跳/TTL/摘除/并发（用临时目录，不碰真实 %APPDATA%）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defineCapability, register, heartbeat, unregister, list } from '../src/capability/index.ts';

function tmpDir(): string {
  return path.join(os.tmpdir(), `mokernel-registry-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function manifest(id: string, port: number) {
  return defineCapability({ id, version: '0.1.0', port, capabilities: ['test'], dataDir: os.tmpdir() });
}

test('registry：register 后 list 可见，心跳刷新 lastSeen', async () => {
  const dir = tmpDir();
  const m = manifest('mohub', 31300);
  const registered = await register(m, { entriesDir: dir });
  assert.equal(registered.ok, true);
  const instanceId = registered.manifest!.instanceId;
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].id, 'mohub');
  assert.equal(seen[0].port, 31300);
  // 心跳：lastSeen 前移
  await new Promise(r => setTimeout(r, 5));
  await heartbeat('mohub', { entriesDir: dir, instanceId });
  const after = await list({ entriesDir: dir });
  assert.ok(after[0].lastSeen >= seen[0].lastSeen);
});

test('registry：TTL 过滤——过期的兄弟不可见但分片不删除', async () => {
  const dir = tmpDir();
  await register(manifest('old', 31301), { entriesDir: dir });
  // 手动把 lastSeen 改旧
  const file = path.join(dir, 'old.json');
  const doc = JSON.parse(await fs.readFile(file, 'utf8'));
  doc.lastSeen = new Date(Date.now() - 10 * 60_000).toISOString();
  await fs.writeFile(file, JSON.stringify(doc));
  assert.equal((await list({ entriesDir: dir })).length, 0, '过期不可见');
  assert.ok(await fs.readFile(file, 'utf8'), '过期分片不删除（慢启动保护）');
  assert.equal((await list({ entriesDir: dir, maxAgeMs: 3600_000 })).length, 1, '放宽 TTL 可见');
});

test('registry：同 id 重复登记 = 更新而非重复条目', async () => {
  const dir = tmpDir();
  const first = await register(manifest('momemo', 31310), { entriesDir: dir });
  const second = await register(manifest('momemo', 31311), { entriesDir: dir });
  assert.notEqual(first.manifest!.instanceId, second.manifest!.instanceId);
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].port, 31311, '端口回退后的新值覆盖旧值');
  assert.equal((await heartbeat('momemo', { entriesDir: dir, instanceId: first.manifest!.instanceId })).ok, false);
  assert.equal((await unregister('momemo', { entriesDir: dir, instanceId: first.manifest!.instanceId })).ok, false);
  assert.equal((await list({ entriesDir: dir }))[0].instanceId, second.manifest!.instanceId);
});

test('registry：并发登记零竞争——四家全部在册（分片写各自文件）', async () => {
  const dir = tmpDir();
  const ids = ['mohub', 'momemo', 'mokb', 'molens'];
  await Promise.all(ids.map(id => register(manifest(id, 31300), { entriesDir: dir })));
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 4, '四家全部在册');
  assert.deepEqual(seen.map(s => s.id).sort(), ['mohub', 'mokb', 'molens', 'momemo']);
});

test('registry：unregister 只摘自己的分片', async () => {
  const dir = tmpDir();
  const own = await register(manifest('mohub', 31300), { entriesDir: dir });
  await Promise.all([
    register(manifest('momemo', 31310), { entriesDir: dir }),
  ]);
  await unregister('mohub', { entriesDir: dir, instanceId: own.manifest!.instanceId });
  const seen = await list({ entriesDir: dir });
  assert.deepEqual(seen.map(s => s.id), ['momemo']);
});

test('registry：损坏分片跳过，不影响其余发现', async () => {
  const dir = tmpDir();
  await register(manifest('mohub', 31300), { entriesDir: dir });
  await fs.writeFile(path.join(dir, 'broken.json'), '{{{not json');
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 1, '坏分片被跳过');
  assert.equal(seen[0].id, 'mohub');
});

test('registry：heartbeat 未登记的 id 返回 ok:false（不猜数，不写假条目）', async () => {
  const dir = tmpDir();
  const result = await heartbeat('ghost', { entriesDir: dir, instanceId: 'missing' });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /not registered/);
  assert.equal((await list({ entriesDir: dir })).length, 0, '不产生 port=0 的污染条目');
});

test('registry：压力——10 家并发登记全部在册（分片零竞争）', async () => {
  const dir = tmpDir();
  const ids = Array.from({ length: 10 }, (_, i) => `prod-${i}`);
  await Promise.all(ids.map((id, i) => register(manifest(id, 31300 + i), { entriesDir: dir })));
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 10);
  assert.deepEqual(seen.map(s => s.id).sort(), ids.sort());
});

test('registry：非 JSON 文件不被当成分片（只认 .json）', async () => {
  const dir = tmpDir();
  await register(manifest('mohub', 31300), { entriesDir: dir });
  await fs.writeFile(path.join(dir, 'notes.txt'), 'hello');
  const seen = await list({ entriesDir: dir });
  assert.equal(seen.length, 1);
});
