import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { envelope, type MemoryEntry } from '@mofamily/kernel';
import { WorkBuddyAdapter, workbuddyPaths } from '../src/adapters/workbuddy.ts';
import { createMoHubHttp, type MoHubHttpOptions, type MoHubHttpHandle } from '../src/service/http.ts';
import { startMoHubService } from '../src/service/index.ts';
import type { DispatchHost } from '../src/service/dispatch-engine.ts';

const TOKEN = 'a'.repeat(64);

async function fixture(): Promise<{ root: string; paths: ReturnType<typeof workbuddyPaths>; options: Omit<MoHubHttpOptions, 'port'> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-http-test-'));
  const paths = workbuddyPaths(path.join(root, '.workbuddy'));
  const adapter = new WorkBuddyAdapter(paths, null, { resolveExe: async () => 'C:/fake/WorkBuddy.exe', dataDir: path.join(root, 'data') });
  return { root, paths, options: {
    adapters: { workbuddy: adapter }, token: TOKEN, version: 'test',
    boardFile: path.join(root, 'dispatch.jsonl'), quotaPath: path.join(root, 'quota.json'),
    templatesPath: path.join(root, 'templates.json'), packsDir: path.join(root, 'packs'), host: null,
  } };
}

async function request(handle: MoHubHttpHandle, route: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const response = await fetch(`http://127.0.0.1:${handle.port}/api/${route}`, {
    method: opts.method ?? 'GET',
    headers: { ...(opts.token === null ? {} : { Authorization: `Bearer ${opts.token ?? TOKEN}` }), 'Content-Type': 'application/json' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: response.status, doc: await response.json() as { v: number; ts: number; payload: any } };
}

function memoryEntry(paths: ReturnType<typeof workbuddyPaths>, content = 'HTTP 写入偏好'): MemoryEntry {
  return { id: 'http-entry', software: 'workbuddy', project: 'fixture', content, time: '2026-01-01T00:00:00Z', collected_at: '2026-01-01T00:00:00Z', confidence: 'high', tags: [], source_path: paths.globalMemory, owner: 'manual', schema_version: 1 };
}

test('HTTP：Bearer、版本信封、聚合端点和错误语义', async () => {
  const { root, options } = await fixture();
  const handle = await createMoHubHttp(options);
  try {
    assert.ok(handle.port > 0);
    const denied = await request(handle, 'health', { token: null });
    assert.equal(denied.status, 401); assert.equal(denied.doc.payload.error.code, 'unauthorized'); assert.ok(denied.doc.v > 0);
    const wrong = await request(handle, 'health', { token: 'wrong' });
    assert.equal(wrong.status, 401);
    const health = await request(handle, 'health');
    assert.equal(health.status, 200); assert.equal(health.doc.payload.version, 'test');
    assert.equal((await request(handle, 'probes')).doc.payload.workbuddy.installed, true);
    assert.deepEqual((await request(handle, 'sessions')).doc.payload.workbuddy, []);
    assert.equal((await request(handle, 'status')).doc.payload.workbuddy.running, false);
    const unknown = await request(handle, 'memory/ghost');
    assert.equal(unknown.status, 404); assert.equal(unknown.doc.payload.error.code, 'unknown_software');
    const dispatch = await request(handle, 'dispatch', { method: 'POST', body: { software: 'workbuddy', command: { project: 'p', instruction: 'i' } } });
    assert.equal(dispatch.status, 503); assert.equal(dispatch.doc.payload.error.code, 'dispatch_host_unavailable');
  } finally { await handle.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('HTTP：记忆/技能真实读写、非法请求与看板', async () => {
  const { root, paths, options } = await fixture();
  const calls: string[] = [];
  const host: DispatchHost = {
    async openExternal() { calls.push('open'); }, async launchExe() { calls.push('launch'); },
    writeClipboard(text) { calls.push(`clip:${text}`); }, notify() { calls.push('notify'); },
  };
  const handle = await createMoHubHttp({
    ...options, host,
    adapters: { workbuddy: new WorkBuddyAdapter(paths, host, { resolveExe: async () => 'C:/fake/WorkBuddy.exe', dataDir: path.join(root, 'data') }) },
  });
  try {
    const bad = await request(handle, 'memory/workbuddy', { method: 'POST', body: {} });
    assert.equal(bad.status, 400);
    const write = await request(handle, 'memory/workbuddy', { method: 'POST', body: { entries: [memoryEntry(paths)] } });
    assert.equal(write.doc.payload.ok, true); assert.equal(write.doc.payload.written, 1);
    assert.equal((await request(handle, 'memory/workbuddy')).doc.payload[0].content, 'HTTP 写入偏好');
    assert.ok((await fs.readFile(paths.globalMemory, 'utf8')).includes('mokernel:owner=mohub'));

    const source = path.join(root, 'source');
    await fs.mkdir(source); await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: HTTP 技能\n---\n测试正文');
    const pack = { id: 'http-skill', name: 'HTTP 技能', description: '', version: '1', targets: ['workbuddy'], sourceDir: source, checksum: '', owner: 'mohub', updated_at: '', schema_version: 1 };
    assert.equal((await request(handle, 'skills/workbuddy', { method: 'POST', body: { pack, target: 'global' } })).doc.payload.ok, true);
    assert.equal((await request(handle, 'skills/workbuddy')).doc.payload[0].id, 'http-skill');
    const missing = await request(handle, 'skills/workbuddy', { method: 'POST', body: { pack: { id: 'bad' }, target: 'global' } });
    assert.equal(missing.doc.payload.ok, false);
    const remove = await request(handle, 'skills/workbuddy?target=global', { method: 'DELETE', body: { pack } });
    assert.equal(remove.doc.payload.ok, true);
    assert.deepEqual((await request(handle, 'skills/workbuddy')).doc.payload, []);

    const dispatched = await request(handle, 'dispatch', { method: 'POST', body: { software: 'workbuddy', command: { project: 'fixture', instruction: '执行任务' } } });
    assert.equal(dispatched.doc.payload.state, 'delivered');
    assert.ok(calls.some(call => call === 'clip:执行任务'));
    const board = (await request(handle, 'board')).doc.payload;
    assert.equal(board[0].state, 'delivered'); assert.equal(board[0].instruction, '执行任务');

    await request(handle, 'templates', { method: 'POST', body: { name: '模板', instruction: '任务' } });
    assert.equal((await request(handle, 'templates')).doc.payload.length, 1);
    await request(handle, 'quota', { method: 'PUT', body: { software: 'workbuddy', level: 'tight' } });
    assert.equal((await request(handle, 'quota')).doc.payload.workbuddy.level, 'tight');
  } finally { await handle.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('HTTP：请求体上限与不允许的方法', async () => {
  const { root, options } = await fixture();
  const handle = await createMoHubHttp(options);
  try {
    const oversized = await fetch(`http://127.0.0.1:${handle.port}/api/templates`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', instruction: 'x'.repeat(1024 * 1024) }),
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json() as any).payload.error.code, 'body_too_large');
    const wrongMethod = await request(handle, 'memory/workbuddy', { method: 'PUT', body: {} });
    assert.equal(wrongMethod.status, 405);
  } finally { await handle.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('service：真实端口登记、令牌权限、幂等停止与注销', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-service-test-'));
  const env = { APPDATA: path.join(root, 'appdata'), MOHUB_DATA_DIR: path.join(root, 'data'), MOHUB_ISOLATED: '0' };
  let service: Awaited<ReturnType<typeof startMoHubService>> | null = null;
  try {
    service = await startMoHubService({ env, adapters: {}, ports: [0], host: null, version: 'test' });
    assert.ok(service.port > 0);
    assert.match(await fs.readFile(service.tokenFile, 'utf8'), /^[a-f0-9]{64}$/);
    if (process.platform !== 'win32') assert.equal((await fs.stat(service.tokenFile)).mode & 0o777, 0o600);
    const registry = path.join(env.APPDATA, 'MoFamily', 'registry', 'mohub.json');
    const manifest = JSON.parse(await fs.readFile(registry, 'utf8'));
    assert.equal(manifest.port, service.port); assert.ok(manifest.instanceId);
    assert.deepEqual(manifest.capabilities, ['aggregate', 'memory', 'skills']);
    const token = (await fs.readFile(service.tokenFile, 'utf8')).trim();
    assert.equal((await request(service, 'health', { token })).doc.payload.status, 'ok');
    const first = service.stop(); const second = service.stop();
    assert.equal(first, second);
    await first;
    await assert.rejects(() => fetch(`http://127.0.0.1:${service!.port}/api/health`));
    await assert.rejects(() => fs.readFile(registry));
  } finally { await service?.stop(); await fs.rm(root, { recursive: true, force: true }); }
});

test('service：仅 EADDRINUSE 顺序回退，隔离模式不写 registry', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-fallback-test-'));
  const occupied = http.createServer();
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
  const busyPort = (occupied.address() as AddressInfo).port;
  const env = { APPDATA: path.join(root, 'appdata'), MOHUB_DATA_DIR: path.join(root, 'data'), MOHUB_ISOLATED: '1' };
  let service: Awaited<ReturnType<typeof startMoHubService>> | null = null;
  try {
    service = await startMoHubService({ env, adapters: {}, ports: [busyPort, 0], register: false });
    assert.notEqual(service.port, busyPort); assert.ok(service.port > 0);
    await assert.rejects(() => fs.readFile(path.join(env.APPDATA, 'MoFamily', 'registry', 'mohub.json')));
  } finally {
    await service?.stop();
    await new Promise<void>(resolve => occupied.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('HTTP helper envelope 与测试客户端使用同一版本结构', () => {
  const doc = envelope({ ok: true });
  assert.equal(doc.payload.ok, true); assert.ok(doc.ts > 0);
});

test('HTTP：MCP 工具端点复用注入的 runtime，未注入时如实 503', async () => {
  const { root, options } = await fixture();
  const calls: string[] = [];
  const mcpRuntime = {
    listTools: () => [{ name: 'mokb.kb_search', description: '检索', inputSchema: { type: 'object' } }],
    callTool: async (name: string, args: unknown) => {
      calls.push(`${name}:${JSON.stringify(args)}`);
      return { content: [{ type: 'text', text: JSON.stringify({ name, args }) }] };
    },
    status: () => ({ providers: [{ id: 'mokb', online: true }], tools: [{ name: 'mokb.kb_search' }] }),
  };
  const withMcp = await createMoHubHttp({ ...options, mcpRuntime });
  const withoutMcp = await createMoHubHttp(options);
  try {
    const tools = await request(withMcp, 'mcp/tools');
    assert.equal(tools.status, 200);
    assert.equal(tools.doc.payload.tools[0].name, 'mokb.kb_search');

    const status = await request(withMcp, 'mcp/status');
    assert.equal(status.status, 200);
    assert.equal(status.doc.payload.providers[0].id, 'mokb');

    const called = await request(withMcp, 'mcp/call', { method: 'POST', body: { name: 'mokb.kb_search', arguments: { query: '墨' } } });
    assert.equal(called.status, 200);
    assert.deepEqual(JSON.parse(called.doc.payload.content[0].text), { name: 'mokb.kb_search', args: { query: '墨' } });
    assert.deepEqual(calls, ['mokb.kb_search:{"query":"墨"}']);

    const badName = await request(withMcp, 'mcp/call', { method: 'POST', body: {} });
    assert.equal(badName.status, 400);
    assert.equal(badName.doc.payload.error.code, 'invalid_request');

    const unavailable = await request(withoutMcp, 'mcp/tools');
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.doc.payload.error.code, 'mcp_unavailable');
  } finally {
    await withMcp.close(); await withoutMcp.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
