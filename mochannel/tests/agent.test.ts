import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { defineCapability, envelope, register, unregister } from '@mofamily/kernel';
import { refineWithMofang } from '../src/core/agent.ts';
import type { CallTrace } from '../src/core/call-log.ts';
import type { PointRow, TaskRow } from '../src/core/store.ts';

// 墨坊侧按内核 contracts.ts 的声明起一个真实的本机回环服务（registry 登记 + token 鉴权 + 版本信封），
// 墨渠只经内核接口调用——与真实联调走同一条代码路径，区别仅在于这里的「墨坊」是测试进程里的回环服务。

const task: TaskRow = {
  id: 't1', source_type: 'video', site: 'bilibili', source_url: 'https://www.bilibili.com/video/BV1', title: '课程',
  verdict: 'useful', user_decision: 'approved', status: 'refining', detail: null, model: 'm',
  elapsed_ms: 1, created_at: new Date().toISOString(), batch_id: null,
};
const points: PointRow[] = [
  { id: 't1#a', task_id: 't1', content: '第一条事实', anchor: '0:01–0:03', verify_state: 'verified', verify_url: 'https://docs.example.com/a', verify_note: '一致' },
  { id: 't1#b', task_id: 't1', content: '第二条事实', anchor: '0:04–0:06', verify_state: 'unverified', verify_url: null, verify_note: null },
];

interface MofangRequest {
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}
type Responder = (req: MofangRequest) => { status: number; body: unknown };

interface MofangStub {
  env: NodeJS.ProcessEnv;
  requests: MofangRequest[];
  respond(next: Responder): void;
}

async function mofangFixture(t: TestContext): Promise<MofangStub> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-agent-test-'));
  const dataDir = path.join(dir, 'mofang');
  await fs.mkdir(dataDir);
  await fs.writeFile(path.join(dataDir, 'token'), 'agent-token');
  const env = { ...process.env, APPDATA: dir, USERPROFILE: dir, LOCALAPPDATA: dir, MOCHANNEL_DATA_DIR: path.join(dir, 'data') };
  const requests: MofangRequest[] = [];
  let handler: Responder = () => ({ status: 503, body: 'offline' });
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const authorization = req.headers.authorization ?? null;
    requests.push({ url: req.url ?? '', authorization, body });
    if (req.url === '/family/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(envelope({ ok: true }))); return; }
    const reply = handler({ url: req.url ?? '', authorization, body });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.status === 200 ? envelope(reply.body) : reply.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const registered = await register(defineCapability({ id: 'mofang', name: 'test-forge', version: '0', port: address.port, capabilities: ['content-refine'], dataDir }), { env });
  assert.equal(registered.ok, true);
  t.after(async () => {
    await unregister('mofang', { env, instanceId: registered.manifest?.instanceId });
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return {
    env,
    requests,
    respond(next) { handler = next; },
  };
}

test('M4 墨坊：经内核接口调用 /family/refine，只重排全部原有知识点并过滤虚构引用', async t => {
  const stub = await mofangFixture(t);
  stub.respond(() => ({ status: 200, body: {
    summary: '课程摘要',
    point_anchors: ['0:04–0:06', '0:04–0:06', '0:99–1:00'],
    references: [
      { title: '允许', url: 'https://docs.example.com/a' },
      { title: '编造', url: 'https://evil.example/fake' },
    ],
    model: 'test-model', provider: 'test-provider',
  } }));
  const result = await refineWithMofang(task, points, undefined, {}, stub.env);
  assert.ok(result);
  // 调用留痕：记下墨渠发给墨坊的参数、墨坊返回的结果、模型与耗时。
  const recorded: CallTrace[] = [];
  await refineWithMofang(task, points, undefined, { recordCall: trace => { recorded.push(trace); } }, stub.env);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'refine');
  assert.equal(recorded[0].target, 'mofang');
  assert.equal(recorded[0].model, 'test-model');
  assert.match(recorded[0].request, /第一条事实/);
  assert.match(recorded[0].response ?? '', /课程摘要/);
  assert.equal(recorded[0].ok, true);
  assert.equal(recorded[0].elapsedMs >= 0, true, '耗时应为不小于 0 的毫秒数');
  assert.equal(stub.requests.length, 2, '本用例调用了两次墨坊：一次验证结果，一次验证留痕');
  assert.equal(stub.requests[0].url, '/family/refine');
  assert.equal(stub.requests[0].authorization, 'Bearer agent-token');
  assert.deepEqual((stub.requests[0].body.points as unknown[]).map(point => (point as { anchor: string }).anchor), ['0:01–0:03', '0:04–0:06']);
  assert.equal(result.summary, '课程摘要');
  assert.deepEqual(result.points.map(point => point.id), ['t1#b', 't1#a']);
  assert.deepEqual(result.points.map(point => point.content), ['第二条事实', '第一条事实']);
  assert.deepEqual(result.references, [{ title: '允许', url: 'https://docs.example.com/a' }]);
  assert.match(result.endpoint, /墨坊（test-provider · test-model）/);
});

test('M4 墨坊：非运行/协议不符/null 锚点均诚实降级且不阻塞', async t => {
  const stub = await mofangFixture(t);
  stub.respond(() => ({ status: 503, body: 'offline' }));
  assert.equal(await refineWithMofang(task, points, undefined, {}, stub.env), null);
  stub.respond(() => ({ status: 200, body: 'not-an-envelope' }));
  assert.equal(await refineWithMofang(task, points, undefined, {}, stub.env), null);
  stub.respond(() => ({ status: 200, body: { summary: 'ok', point_anchors: [null, 42] } }));
  const nullAnchors = points.map(point => ({ ...point, anchor: null }));
  const result = await refineWithMofang(task, nullAnchors, undefined, {}, stub.env);
  assert.equal(result?.points.length, 2, '空锚点不得丢知识点或重复返回');
  // 未登记到 registry = 墨坊未运行：如实降级，且不发出任何请求
  const offline = await refineWithMofang(task, points, undefined, {}, { ...stub.env, APPDATA: path.join(stub.env.APPDATA, 'nowhere') });
  assert.equal(offline, null);
  assert.equal(stub.requests.length, 3);
});

test('M4 墨坊：AbortSignal 贯穿', async t => {
  const stub = await mofangFixture(t);
  stub.respond(() => ({ status: 503, body: 'offline' }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(refineWithMofang(task, points, controller.signal, {}, stub.env), /stop|abort/i);
});
