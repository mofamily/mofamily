import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { defineCapability } from '../../mokernel/src/capability/defineCapability.ts';
import { register } from '../../mokernel/src/capability/registry.ts';
import { parseArgs, resolveCommand, selectManifestProviders, startGateway } from '../src/gateway.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixture-product.mjs');

test('parseArgs：支持空格与等号两种写法', () => {
  assert.deepEqual(parseArgs(['--providers', 'momemo,mokb', '--prefer=mokb,momemo']), {
    providers: ['momemo', 'mokb'],
    prefer: ['mokb', 'momemo'],
  });
});

test('resolveCommand：node 名义入口优先显式环境变量，其次 nvm 高版本', () => {
  const root = os.tmpdir();
  const fakeNode = path.join(root, 'fake-node.exe');
  assert.equal(resolveCommand('node', { MOFAMILY_MCP_NODE: fakeNode }), 'node', '不存在的覆盖不生效');
  assert.equal(resolveCommand('node.exe', { NVM_HOME: '' }), 'node.exe', '没有 nvm 时原样返回');
});

test('selectManifestProviders：只选在线且声明 mcp 的产品，prefer 优先', () => {
  const base = { instanceId: 'x', name: 'x', version: '1', pid: 1, startedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z' };
  const entries = [
    { ...base, id: 'b', port: 1, capabilities: [], dataDir: 'd', mcp: { command: 'node', args: [] } },
    { ...base, id: 'a', port: 2, capabilities: [], dataDir: 'd', lastSeen: '2026-01-01T00:00:01.000Z', mcp: { command: 'node', args: [] } },
    { ...base, id: 'offline', port: 0, capabilities: [], dataDir: 'd', mcp: { command: 'node', args: [] } },
    { ...base, id: 'no-mcp', port: 3, capabilities: [], dataDir: 'd' },
  ];
  assert.deepEqual(selectManifestProviders(entries).map(e => e.id), ['a', 'b']);
  assert.deepEqual(selectManifestProviders(entries, { prefer: ['b', 'a'] }).map(e => e.id), ['b', 'a']);
});

test('端到端：注册表发现 → 命名空间化 → 工具调用 → 状态可查', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mofamily-mcp-'));
  const env = { ...process.env, APPDATA: root, USERPROFILE: root, FIXTURE_PRODUCT_ID: 'fake' };
  const registered = await register(defineCapability({
    id: 'fake', version: '0.1.0', port: 39991, capabilities: ['test'], dataDir: root,
    mcp: { command: process.execPath, args: [FIXTURE] },
  }), { env });
  assert.equal(registered.ok, true);

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let stderrText = '';
  stderr.on('data', chunk => { stderrText += String(chunk); });
  const handle = await startGateway({ env, providers: ['fake'] }, { stdin, stdout, stderr });
  try {
    const init = await handle.handleRequest({ id: 1, method: 'initialize', params: { protocolVersion: 'test-protocol' } }) as { protocolVersion: string; capabilities: unknown };
    assert.equal(init.protocolVersion, 'test-protocol');
    assert.ok(init.capabilities, '返回工具能力声明');

    const list = await handle.handleRequest({ id: 2, method: 'tools/list' }) as { tools: Array<{ name: string }> };
    assert.deepEqual(list.tools.map(t => t.name).sort(), ['fake.echo', 'mofamily_status']);

    const call = await handle.handleRequest({ id: 3, method: 'tools/call', params: { name: 'fake.echo', arguments: { text: 'hi' } } }) as { content: Array<{ text: string }> };
    assert.deepEqual(JSON.parse(call.content[0].text), { provider: 'fake', echo: 'hi' });

    const status = await handle.handleRequest({ id: 4, method: 'tools/call', params: { name: 'mofamily_status', arguments: {} } }) as { content: Array<{ text: string }> };
    const parsed = JSON.parse(status.content[0].text) as { providers: Array<{ id: string; online: boolean; tools: number }> };
    assert.equal(parsed.providers[0].id, 'fake');
    assert.equal(parsed.providers[0].online, true);
    assert.equal(parsed.providers[0].tools, 1);
  } finally {
    await handle.close();
    stdin.end();
    await fs.rm(root, { recursive: true, force: true });
  }
  assert.equal(stderrText.includes('加载失败'), false, '正常产品不应报工具加载失败');
});
