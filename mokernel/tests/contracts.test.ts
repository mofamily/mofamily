import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FAMILY_API, familyApi, familyStatus } from '../src/ipc/contracts.ts';
import { defineCapability, FAMILY_CAPABILITIES, register, resolveCapability } from '../src/capability/index.ts';
import { bearerOf, envelope, tokenEquals } from '../src/ipc/prepare.ts';

// 真实回环服务器 + 真实 registry 分片 + 真实令牌文件：不用模拟传输，
// 按「提供方引用 FAMILY_API 常量实现、调用方用 familyApi 客户端」的约定走完整链路。
async function serve() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mokernel-contracts-'));
  const env = { APPDATA: root };
  const dataDir = path.join(root, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const token = 'c'.repeat(64);
  await fs.writeFile(path.join(dataDir, 'token'), token);
  let savedSettings: unknown = { sources: [{ name: 'docs', root: 'G:/docs', enabled: true }], notifyEnabled: false };
  let scanBody: unknown = null;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!tokenEquals(bearerOf(req.headers.authorization) ?? '', token)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify(envelope({ error: { code: 'unauthorized', message: '令牌缺失或不匹配' } })));
        return;
      }
      const raw = req.method === 'POST' ? await new Promise<string>(resolve => { let text = ''; req.on('data', chunk => { text += chunk; }); req.on('end', () => resolve(text)); }) : '';
      const body = raw ? JSON.parse(raw) : {};
      const send = (payload: unknown, status = 200): void => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(envelope(payload)));
      if (url.pathname === FAMILY_API.mobridge.health) return send({ product: 'mobridge', phase: 'ready' });
      if (url.pathname === FAMILY_API.mobridge.models) return send({ data: [{ id: 'free-a', name: 'Free A' }, { id: 'free-b' }] });
      if (url.pathname === FAMILY_API.mobridge.chat) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok:' + body.model } }] }));
      }
      if (url.pathname === FAMILY_API.mofang.health) return send({ product: 'mofang', phase: 'ready' });
      if (url.pathname === FAMILY_API.mofang.refine) {
        return send({ summary: `共 ${body.points.length} 点`, point_anchors: body.points.map((point: { anchor: string }) => point.anchor).reverse(), references: [], model: 'm', provider: 'p' });
      }
      if (url.pathname === FAMILY_API.mokb.health) return send({ ok: true, product: 'mokb' });
      if (url.pathname === FAMILY_API.mokb.settingsGet) return send(savedSettings);
      if (url.pathname === FAMILY_API.mokb.settingsSet) { savedSettings = body; return send(savedSettings); }
      if (url.pathname === FAMILY_API.mokb.scan) { scanBody = body; return send({ output: 'docs: ok' }); }
      if (url.pathname === FAMILY_API.mokb.search) return send({ query: url.searchParams.get('q'), limit: url.searchParams.get('limit'), latest: [] });
      if (url.pathname === FAMILY_API.mokb.stats) return send({ docs: 3 });
      if (url.pathname === FAMILY_API.molens.health) return send({ status: 'healthy', windowHours: url.searchParams.get('windowHours') });
      if (url.pathname === FAMILY_API.molens.summary) return send({ total: 12 });
      if (url.pathname === FAMILY_API.mochannel.health) return send({ ok: true, product: 'mochannel' });
      if (url.pathname === FAMILY_API.mochannel.ingest) return send({ taskId: 't1', taskIds: body.sources.map((_: string, index: number) => `t${index + 1}`), queued: true });
      send({ error: { code: 'not_found', message: '未知端点' } }, 404);
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const capabilitiesByProduct: Record<string, string[]> = {
    mofang: [FAMILY_CAPABILITIES.modelChat, FAMILY_CAPABILITIES.contentRefine],
    mokb: [FAMILY_CAPABILITIES.kbSearch, FAMILY_CAPABILITIES.kbStats],
    momemo: [FAMILY_CAPABILITIES.memorySearch, FAMILY_CAPABILITIES.memoryStats],
    molens: [FAMILY_CAPABILITIES.ledgerHealth, FAMILY_CAPABILITIES.ledgerSummary],
    mochannel: [FAMILY_CAPABILITIES.contentIngest],
  };
  for (const id of Object.keys(FAMILY_API) as Array<keyof typeof FAMILY_API>) {
    const result = await register(defineCapability({ id, version: '9.9.9', port, capabilities: capabilitiesByProduct[id] ?? [], dataDir }), { env });
    assert.equal(result.ok, true, `${id} 登记`);
  }
  return {
    env, port,
    scanBody: () => scanBody,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test('familyApi：五类接口经真实回环服务器与真实 registry 调通', async () => {
  const ctx = await serve();
  try {
    const models = await familyApi.mobridge.listModels({ env: ctx.env });
    assert.equal(models.ok, true);
    assert.deepEqual(models.data, [{ id: 'free-a', name: 'Free A' }, { id: 'free-b' }]);
    const chat = await familyApi.mobridge.chat({ messages: [{ role: 'user', content: '你好' }] }, { env: ctx.env });
    assert.deepEqual(chat, { ok: true, data: { content: 'ok:free-a', model: 'free-a' } });
    const chatNamed = await familyApi.mobridge.chat({ messages: [{ role: 'user', content: '你好' }], model: 'free-b' }, { env: ctx.env });
    assert.equal(chatNamed.ok && chatNamed.data.model, 'free-b');

    const refine = await familyApi.mofang.refine({ title: '标题', source_url: 'https://example.com/a', points: [{ anchor: 'p1', content: '一' }, { anchor: 'p2', content: '二' }] }, { env: ctx.env });
    assert.deepEqual(refine, { ok: true, data: { summary: '共 2 点', point_anchors: ['p2', 'p1'], references: [], model: 'm', provider: 'p' } });

    const before = await familyApi.mokb.getSettings({ env: ctx.env });
    assert.equal(before.ok && before.data.sources.length, 1);
    const added = await familyApi.mokb.setSettings({ sources: [...(before.ok ? before.data.sources : []), { name: 'mochannel', root: 'G:/out', enabled: true }] }, { env: ctx.env });
    assert.equal(added.ok && added.data.sources.length, 2);
    assert.equal(added.ok && added.data.notifyEnabled, false, 'setSettings 只传 sources 时其余设置保持原值');
    const scan = await familyApi.mokb.scan({ prefixes: ['mochannel'] }, { env: ctx.env });
    assert.deepEqual(scan, { ok: true, data: { output: 'docs: ok' } });
    assert.deepEqual(ctx.scanBody(), { prefixes: ['mochannel'] });
    const search = await familyApi.mokb.search({ q: '墨 家', limit: 3 }, { env: ctx.env });
    assert.deepEqual(search, { ok: true, data: { query: '墨 家', limit: '3', latest: [] } });
    assert.deepEqual(await familyApi.mokb.stats({ env: ctx.env }), { ok: true, data: { docs: 3 } });

    assert.deepEqual(await familyApi.molens.health(6, { env: ctx.env }), { ok: true, data: { status: 'healthy', windowHours: '6' } });
    assert.deepEqual(await familyApi.molens.summary(undefined, { env: ctx.env }), { ok: true, data: { total: 12 } });

    const ingest = await familyApi.mochannel.ingest(['https://example.com/a', 'b.md'], { env: ctx.env });
    assert.deepEqual(ingest, { ok: true, data: { taskId: 't1', taskIds: ['t1', 't2'], queued: true } });
  } finally {
    await ctx.close();
  }
});

test('resolveCapability + familyApi.capability.call：按能力找提供方并通用调用', async () => {
  const ctx = await serve();
  try {
    const kb = await resolveCapability(FAMILY_CAPABILITIES.kbSearch, { env: ctx.env });
    assert.deepEqual(kb.map(p => p.id), ['mokb'], '只返回声明 kb-search 的在线提供方');
    const chat = await resolveCapability(FAMILY_CAPABILITIES.modelChat, { env: ctx.env, prefer: ['not-installed', 'mofang'] });
    assert.equal(chat[0]?.id, 'mofang', 'prefer 顺序优先于心跳');

    const stats = await familyApi.capability.call(kb[0]!, FAMILY_API.mokb.stats, undefined, { env: ctx.env });
    assert.deepEqual(stats, { ok: true, data: { docs: 3 } }, '提供方对象可直接调用');

    const refine = await familyApi.capability.call('mofang', FAMILY_API.mofang.refine, {
      title: '标题', source_url: 'https://example.com/a',
      points: [{ anchor: 'p1', content: '一' }],
    }, { env: ctx.env });
    assert.equal(refine.ok && refine.data.point_anchors[0], 'p1', '产品 id 也可直接调用');

    const bad = await familyApi.capability.call('mofang', '//evil', undefined, { env: ctx.env });
    assert.equal(bad.ok, false, '拒绝外部 URL，能力路由只走本机路径');
  } finally {
    await ctx.close();
  }
});

test('familyStatus：已登记且健康端点可达为在线，未登记为未运行', async () => {
  const ctx = await serve();
  try {
    const status = await familyStatus(['mobridge', 'mofang', 'mokb', 'molens', 'mochannel'], { env: ctx.env });
    assert.deepEqual(status.map(item => [item.id, item.online, item.version]), [
      ['mobridge', true, '9.9.9'], ['mofang', true, '9.9.9'], ['mokb', true, '9.9.9'], ['molens', true, '9.9.9'], ['mochannel', true, '9.9.9'],
    ]);
    assert.equal(status[0].detail, '墨桥在线');
    const partial = await familyStatus(['mobridge', 'mokb'], { env: { APPDATA: await fs.mkdtemp(path.join(os.tmpdir(), 'mokernel-empty-')) } });
    assert.deepEqual(partial.map(item => [item.name, item.online, item.detail]), [
      ['墨桥', false, '墨桥未运行'], ['墨库', false, '墨库未运行'],
    ]);
  } finally {
    await ctx.close();
  }
});

test('familyApi：对方返回错误信封或调用方取消时如实失败', async () => {
  const ctx = await serve();
  try {
    const controller = new AbortController();
    controller.abort(new Error('任务被停止'));
    const aborted = await familyApi.mokb.stats({ env: ctx.env, signal: controller.signal });
    assert.equal(aborted.ok, false);
    const missing = await familyApi.mokb.getSettings({ env: { APPDATA: await fs.mkdtemp(path.join(os.tmpdir(), 'mokernel-empty-')) } });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /没有 mokb 的活跃端点/);
  } finally {
    await ctx.close();
  }
});
