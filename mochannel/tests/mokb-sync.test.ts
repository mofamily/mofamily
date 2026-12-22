import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { defineCapability, envelope, register, unregister } from '@mofamily/kernel';
import { mokbSourceStatus, syncMokbSource } from '../src/core/mokb-sync.ts';
import type { CallTrace } from '../src/core/call-log.ts';

test('墨库接入：保留主源追加墨渠，重复同步幂等，停用源保持停用不被重开', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-mokb-sync-'));
  const outDir = path.join(dir, 'out');
  const dataDir = path.join(dir, 'mokb');
  await fs.mkdir(outDir);
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir, 'token'), 'test-token');
  const env = { ...process.env, APPDATA: path.join(dir, 'appdata'), USERPROFILE: dir };
  let sources: Array<Record<string, unknown>> = [{ name: 'docs', root: path.resolve('docs'), type: 'dir', ignores: [], enabled: true, prefix: '' }];
  const scans: string[] = [];
  // 墨库 /api/scan 返回的是扫描结果本身（docs / chunks / aborted / perSource）——没有 output 字段。
  let scanReply: Record<string, unknown> = { files: 1, docs: 3, chunks: 12, events: 3, removedDocs: 0, perSource: [{ source: 'mochannel', root: outDir, files: 1, docs: 3, chunks: 12 }] };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const payload = req.url === '/api/settings-get'
      ? { sources }
      : req.url === '/api/settings-set'
        ? (sources = body.sources, { sources })
        : req.url?.startsWith('/api/scan')
          ? (scans.push(req.url ?? ''), scanReply)
          : null;
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(envelope(payload ?? { error: { message: 'not found' } })));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const registered = await register(defineCapability({ id: 'mokb', name: 'test', version: '0', port: address.port, capabilities: [], dataDir }), { env });
  assert.equal(registered.ok, true);
  t.after(async () => {
    await unregister('mokb', { env, instanceId: registered.manifest?.instanceId });
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const initial = await mokbSourceStatus(outDir, env);
  assert.equal(initial.registered, false, initial.message);
  // 调用留痕：读源清单、写源清单、触发扫描各记一条，内容是墨渠实际发出与收回的 JSON。
  const recorded: CallTrace[] = [];
  const recorder = (trace: CallTrace) => { recorded.push(trace); };
  const first = await syncMokbSource(outDir, env, undefined, recorder);
  assert.equal(first.ok, true, first.message);
  assert.match(first.message, /3 篇文档 \/ 12 个分片/, '入库结果带上墨库实际报的篇数与分片数');
  assert.equal(sources.length, 2);
  assert.equal(sources[0].name, 'docs');
  assert.equal(sources[1].prefix, 'mochannel');
  assert.equal((await mokbSourceStatus(outDir, env)).registered, true);
  assert.equal((await syncMokbSource(outDir, env)).ok, true);
  assert.equal(sources.length, 2);
  assert.equal(scans.length, 2);
  assert.deepEqual(recorded.map(call => [call.stage, call.path, call.ok]), [
    ['mokb-sync', '/api/settings-get', true],
    ['mokb-sync', '/api/settings-set', true],
    ['mokb-sync', '/api/scan', true],
  ]);
  assert.match(recorded[1].request, /"prefix":"mochannel"/);
  assert.match(recorded[2].request, /"prefixes":\["mochannel"\]/, '扫描请求只带 mochannel 前缀');

  sources = sources.map(s => s.prefix === 'mochannel' ? { ...s, enabled: false } : s);
  assert.match((await mokbSourceStatus(outDir, env)).message, /停用/);
  // 用户特意停用的源：同步不得悄悄重开或重置自定义配置，也不再触发扫描（尊重停用意图）。
  const disabled = await syncMokbSource(outDir, env);
  assert.equal(disabled.ok, false);
  assert.match(disabled.message, /停用/);
  assert.equal(sources.length, 2);
  assert.equal(sources[1].enabled, false, '用户停用的源保持停用');
  assert.equal(scans.length, 2, '停用态不触发扫描');

  // 墨库如实报「没读到文档」「扫描被中止」时，不能说「已自动入库」；某个源建索引失败要如实带在后面。
  sources = sources.map(s => s.prefix === 'mochannel' ? { ...s, enabled: true } : s);
  scanReply = { files: 0, docs: 0, chunks: 0, events: 0, removedDocs: 0, perSource: [] };
  const empty = await syncMokbSource(outDir, env);
  assert.equal(empty.ok, false);
  assert.match(empty.message, /没有读到任何文档/);
  scanReply = { files: 1, docs: 1, chunks: 2, events: 1, removedDocs: 0, aborted: true, perSource: [] };
  const aborted = await syncMokbSource(outDir, env);
  assert.equal(aborted.ok, false);
  assert.match(aborted.message, /被中止/);
  scanReply = { files: 1, docs: 1, chunks: 2, events: 1, removedDocs: 0, perSource: [{ source: 'mochannel', root: outDir, files: 1, docs: 1, chunks: 2, error: 'zg 索引失败' }] };
  const partial = await syncMokbSource(outDir, env);
  assert.equal(partial.ok, true);
  assert.match(partial.message, /1 篇文档 \/ 2 个分片；其中源「mochannel」建索引失败：zg 索引失败/);
});
