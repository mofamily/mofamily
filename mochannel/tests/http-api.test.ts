import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureEndpointToken, startChannelEndpoints } from '../src/core/http-api.ts';
import { ChannelStore } from '../src/core/store.ts';
import type { PipelineControllers } from '../src/core/pipeline.ts';

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-http-test-'));
  const dataDir = path.join(dir, 'data');
  const store = await ChannelStore.open(path.join(dataDir, 'channel.db'));
  await store.createTask({ id: 't1', sourceType: 'webpage', site: 'generic', url: 'https://example.com/post', title: '示例' });
  await store.saveAnalysis('t1', 'useful', { verdict: 'useful', reason: 'r', points: [{ content: '事实', anchor: '段落#1' }], official: [], model: 'm' }, 1);
  await store.replaceReferences('t1', [{ target: 'https://docs.example.com/fact', anchor: '段落#1', state: 'verified' }]);
  const runs: string[][] = [];
  const pipeline: PipelineControllers = {
    run: async input => { runs.push(Array.isArray(input) ? input : [input]); return { taskId: 'new', taskIds: ['new'] }; },
    runBatch: async inputs => { runs.push(inputs); return { taskId: 'new', taskIds: ['new'] }; },
    decide: async () => { throw new Error('HTTP 不得触发决策'); },
    stop: () => {},
  };
  const handle = await startChannelEndpoints({ store, pipeline, dataDir, port: 0, token: 'test-token' });
  t.after(async () => { await handle.close(); store.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${handle.port}`;
  const request = async (route: string, init: RequestInit = {}) => fetch(`${base}${route}`, {
    ...init,
    headers: { Authorization: 'Bearer test-token', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
  });
  return { dir, dataDir, store, runs, handle, request };
}

test('HTTP：仅 127.0.0.1 实际端口，Bearer 与版本信封齐全', async t => {
  const { handle, request } = await fixture(t);
  assert.ok(handle.port > 0);
  const unauthorized = await fetch(`http://127.0.0.1:${handle.port}/channel/health`);
  assert.equal(unauthorized.status, 401);
  const wrong = await fetch(`http://127.0.0.1:${handle.port}/channel/health`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(wrong.status, 401);
  const response = await request('/channel/health');
  assert.equal(response.status, 200);
  const body = await response.json() as { v: number; ts: number; payload: { ok: boolean; capabilities: string[] } };
  assert.equal(typeof body.v, 'number');
  assert.equal(typeof body.ts, 'number');
  assert.equal(body.payload.ok, true);
  assert.deepEqual(body.payload.capabilities, ['content-ingest', 'channel-query']);
});

test('HTTP：ingest 单条/批量、任务与引用查询，外部 decide 被禁止', async t => {
  const { store, runs, request } = await fixture(t);
  const single = await request('/channel/ingest', { method: 'POST', body: JSON.stringify({ source: 'https://example.com/a' }) });
  assert.equal(single.status, 200);
  assert.deepEqual(runs[0], ['https://example.com/a']);
  const batch = await request('/channel/ingest', { method: 'POST', body: JSON.stringify({ sources: ['a.md', 'b.md'] }) });
  assert.equal(batch.status, 200);
  assert.deepEqual(runs[1], ['a.md', 'b.md']);
  const detail = await (await request('/channel/tasks/t1')).json() as { payload: { task: { id: string }; points: unknown[]; references: unknown[] } };
  assert.equal(detail.payload.task.id, 't1');
  assert.equal(detail.payload.points.length, 1);
  assert.equal(detail.payload.references.length, 1);
  const refs = await (await request('/channel/references/t1')).json() as { payload: { owner: string; edges: unknown[] } };
  assert.equal(refs.payload.owner, 'mochannel');
  assert.equal(refs.payload.edges.length, 1);
  assert.equal((await request('/channel/tasks')).status, 200);
  const forbidden = await request('/channel/tasks/t1/decide', { method: 'POST', body: JSON.stringify({ decision: 'approved' }) });
  assert.equal(forbidden.status, 403);
  assert.equal((await request('/channel/tasks/missing')).status, 404);
  assert.equal(store.task('t1')?.user_decision, 'pending');
});

test('HTTP：请求校验、64KB 上限与稳定错误信封', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/channel/ingest', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await request('/channel/ingest', { method: 'POST', body: '{bad' })).status, 400);
  assert.equal((await request('/channel/ingest', { method: 'POST', body: JSON.stringify({ source: 'x'.repeat(65 * 1024) }) })).status, 413);
  const unknown = await request('/channel/nope');
  assert.equal(unknown.status, 404);
  const body = await unknown.json() as { v: number; payload: { error: { code: string } } };
  assert.equal(typeof body.v, 'number');
  assert.equal(body.payload.error.code, 'not_found');
});

test('HTTP：令牌落盘一次一发，重复读取不轮换', async t => {
  const { dataDir } = await fixture(t);
  const file = path.join(dataDir, 'another-token');
  const first = await ensureEndpointToken(file);
  const second = await ensureEndpointToken(file);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(second, first);
  assert.equal((await fs.readFile(file, 'utf8')).trim(), first);
});
