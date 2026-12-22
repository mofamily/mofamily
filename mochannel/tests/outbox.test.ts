import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deliverableReferences, timestampUrl, writeDeliverable } from '../src/core/outbox.ts';
import type { PointRow, TaskRow } from '../src/core/store.ts';

async function fixture(t: TestContext): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-outbox-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, env: { ...process.env, MOCHANNEL_DATA_DIR: path.join(dir, 'data') } };
}

function task(source = 'https://www.bilibili.com/video/BV1v5TuzJE4v'): TaskRow {
  return {
    id: 't-test', source_type: 'video', site: 'bilibili', source_url: source, title: 'A&B <视频>',
    verdict: 'useful', user_decision: 'approved', status: 'generating', detail: null, model: 'test-model',
    elapsed_ms: 100, created_at: new Date().toISOString(), batch_id: null,
  };
}

function points(): PointRow[] {
  return [
    { id: 't-test#p1', task_id: 't-test', content: 'A&B <script>alert(1)</script> [原始结论]', anchor: '1:02–1:10', verify_state: 'verified', verify_url: 'https://docs.example.com/a?x=1&y=2', verify_note: '两个主机证据一致' },
    { id: 't-test#p2', task_id: 't-test', content: '第二点', anchor: '0:05–0:09', verify_state: 'conflict', verify_url: null, verify_note: '证据冲突' },
  ];
}

test('outbox：缺 target 或数据目录时不创建任何出口', async t => {
  const { dir, env } = await fixture(t);
  await assert.rejects(writeDeliverable(task(), points(), undefined as unknown as 'archive', env), /target/);
  await assert.rejects(writeDeliverable(task(), points(), 'archive', { ...env, MOCHANNEL_DATA_DIR: '', APPDATA: '', USERPROFILE: '' }), /数据目录/);
  await assert.rejects(fs.access(path.join(dir, 'data')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('outbox：Markdown + HTML + sidecar，owner/转义/聚合状态真实', async t => {
  const { dir, env } = await fixture(t);
  const result = await writeDeliverable(task(), points(), 'mokb', env, { summary: '摘要 <b>不改写</b>' });
  assert.equal(result.points, 2);
  assert.equal(result.files.length, 3);
  assert.ok(result.file.startsWith(path.join(dir, 'data', 'out')));
  const md = await fs.readFile(result.file, 'utf8');
  assert.match(md, /owner: mochannel/);
  assert.match(md, /verify_state: conflict/);
  assert.match(md, /A&B/);
  assert.doesNotMatch(md, /A&amp;B/);
  assert.match(md, /\\\[原始结论\\\]/);
  const html = await fs.readFile(result.htmlFile, 'utf8');
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /A&amp;B &lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /docs\.example\.com\/a\?x=1&amp;y=2/);
  const sidecar = JSON.parse(await fs.readFile(result.referencesFile, 'utf8')) as { owner: string; edges: Array<{ to: string; kind: string; evidence: string }> };
  assert.equal(sidecar.owner, 'mochannel');
  assert.ok(sidecar.edges.every(edge => edge.kind === 'references'));
  assert.ok(sidecar.edges.some(edge => edge.to === 'https://www.bilibili.com/video/BV1v5TuzJE4v?t=62'));
  assert.ok(sidecar.edges.some(edge => edge.to === 'https://docs.example.com/a?x=1&y=2'));
});

test('outbox：数据库与 sidecar 共用时间锚点来源边，本地来源也可回溯', async t => {
  const { env } = await fixture(t);
  const local = task('G:\\notes\\demo.mp4');
  const refs = deliverableReferences(local, points());
  assert.equal(refs[0].target, local.source_url);
  assert.equal(refs.some(ref => ref.target.includes('?t=62')), false, '本地路径不得伪造时间 URL');
  const onlineRefs = deliverableReferences(task(), points());
  assert.ok(onlineRefs.some(ref => ref.anchor === '1:02–1:10' && ref.target.endsWith('?t=62')));
});

test('timestampUrl：只生成 B站/YouTube 公网时间跳转', () => {
  assert.equal(timestampUrl('https://www.bilibili.com/video/BV1', '1:02–1:10'), 'https://www.bilibili.com/video/BV1?t=62');
  assert.equal(timestampUrl('https://youtu.be/abc', '1:02:03–1:02:05'), 'https://youtu.be/abc?t=3723s');
  assert.equal(timestampUrl('https://example.com/video', '1:02–1:10'), null);
  assert.equal(timestampUrl('http://127.0.0.1/video', '1:02–1:10'), null);
  assert.equal(timestampUrl('https://www.bilibili.com/video/BV1', '段落#1'), null);
});

test('outbox：预中止零写入，非法验证 URL 不进入引用', async t => {
  const { dir, env } = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(writeDeliverable(task(), points(), 'archive', env, { signal: controller.signal }), /停止/);
  await assert.rejects(fs.access(path.join(env.MOCHANNEL_DATA_DIR!, 'archive')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
  const badPoints = points().map(point => ({ ...point, verify_url: 'javascript:alert(1)' }));
  const result = await writeDeliverable(task(), badPoints, 'archive', env);
  const sidecar = await fs.readFile(result.referencesFile, 'utf8');
  assert.doesNotMatch(sidecar, /javascript:/);
});
