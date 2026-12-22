// MCP 自动发现专项测试：真实临时文件 + 临时 HOME/USERPROFILE；不启动 server、不联网。

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  discoverMcpServers,
  type McpDiscoveryDiagnosticCode,
} from '../src/core/mcp-discovery.ts';

interface Fixture {
  root: string;
  home: string;
  project: string;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-mcp-discovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(project, { recursive: true });
  return { root, home, project };
}

async function write(file: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function withHomeEnv<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await run();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
}

function hasDiagnostic(
  diagnostics: Array<{ code: McpDiscoveryDiagnosticCode }>,
  code: McpDiscoveryDiagnosticCode,
): boolean {
  return diagnostics.some(diagnostic => diagnostic.code === code);
}

test('JSON/TOML 基础形状：四类来源归一化且源文件字节不变', async t => {
  const { home, project } = await fixture(t);
  const files = {
    project: path.join(project, '.mcp.json'),
    cursor: path.join(home, '.cursor', 'mcp.json'),
    claude: path.join(home, '.claude.json'),
    codex: path.join(home, '.codex', 'config.toml'),
  };
  await write(files.project, JSON.stringify({
    mcpServers: {
      local: {
        command: 'node',
        args: ['server.js', '--port', '3000'],
        env: { API_KEY: 'project-env-secret' },
      },
      remote: {
        transport: 'sse',
        url: 'https://remote.example.test/sse',
        headers: { Authorization: 'Bearer project-header-secret' },
      },
    },
  }));
  // JSON 同时接受常见的 mcp_servers 别名。
  await write(files.cursor, JSON.stringify({
    mcp_servers: {
      cursorHttp: { type: 'http', url: 'https://cursor.example.test/mcp' },
    },
  }));
  await write(files.claude, JSON.stringify({
    mcpServers: {
      claudeLocal: { command: 'npx', args: ['-y', '@example/claude-mcp'], token: 'claude-field-secret' },
    },
    projects: {
      'C:\\other-project': {
        mcpServers: { nestedMustBeIgnored: { command: 'node', args: ['nested.js'] } },
      },
    },
  }));
  await write(files.codex, [
    'model = "unrelated-model"',
    '[mcp_servers.codex]',
    "command = 'npx'",
    'args = [',
    '  "-y",',
    '  "@example/codex-mcp", # 行尾注释',
    ']',
    '[mcp_servers.codex.env]',
    'API_KEY = "codex-env-secret"',
    '[mcp_servers.codexRemote]',
    'url = "https://codex.example.test/mcp"',
  ].join('\n'));
  const before = new Map<string, Buffer>();
  for (const [source, file] of Object.entries(files)) before.set(source, await fs.readFile(file));

  const result = await withHomeEnv(home, () => discoverMcpServers({
    projectRoot: project,
    platform: 'win32',
  }));

  assert.equal(result.diagnostics.length, 0);
  assert.equal(result.servers.length, 6);
  const byName = new Map(result.servers.map(server => [server.name, server]));
  const local = byName.get('local')!;
  assert.deepEqual(local, {
    name: 'local',
    command: 'node',
    args: ['server.js', '--port', '3000'],
    transport: 'stdio',
    sourcePath: files.project,
    scope: 'project',
    source: 'project',
    complete: true,
  });
  assert.equal(byName.get('remote')!.transport, 'sse');
  assert.equal(byName.get('remote')!.url, 'https://remote.example.test/sse');
  assert.equal(byName.get('cursorHttp')!.transport, 'streamable-http');
  assert.equal(byName.get('cursorHttp')!.source, 'cursor');
  assert.equal(byName.get('claudeLocal')!.sourcePath, files.claude);
  assert.equal(byName.get('claudeLocal')!.scope, 'user');
  assert.equal(byName.has('nestedMustBeIgnored'), false, '不猜测 Claude projects 嵌套配置');
  assert.deepEqual(byName.get('codex'), {
    name: 'codex',
    command: 'npx',
    args: ['-y', '@example/codex-mcp'],
    transport: 'stdio',
    sourcePath: files.codex,
    scope: 'user',
    source: 'codex',
    complete: true,
  });
  assert.equal(byName.get('codexRemote')!.transport, 'streamable-http');
  assert.equal(byName.get('codexRemote')!.complete, true);

  for (const [source, file] of Object.entries(files)) {
    assert.deepEqual(await fs.readFile(file), before.get(source), `${source} 源文件保持字节级只读`);
  }
  const serialized = JSON.stringify(result);
  for (const secret of ['project-env-secret', 'project-header-secret', 'claude-field-secret', 'codex-env-secret']) {
    assert.equal(serialized.includes(secret), false, `敏感值不得出现：${secret}`);
  }
});

test('损坏/未知配置逐源隔离，诊断不含配置原文或密钥', async t => {
  const { home, project } = await fixture(t);
  await write(path.join(project, '.mcp.json'),
    '{"mcpServers":{"broken":{"command":"node","env":{"TOKEN":"json-parse-secret"}}}');
  await write(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ unrelated: true }));
  await write(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      badShape: 42,
      badTransport: { transport: 'websocket', command: 'node' },
      missingCommand: { transport: 'stdio', args: [] },
      good: { command: 'node', args: ['good.js'] },
    },
  }));
  await write(path.join(home, '.codex', 'config.toml'), [
    '[mcp_servers.broken',
    'command = "node"',
    'token = "toml-parse-secret"',
  ].join('\n'));

  const result = await withHomeEnv(home, () => discoverMcpServers({ roots: { project, home } }));

  assert.deepEqual(result.servers.map(server => server.name), ['missingCommand', 'good']);
  assert.equal(result.servers[0].complete, false);
  assert.equal(result.servers[0].transport, 'stdio');
  for (const code of [
    'invalid-json',
    'invalid-shape',
    'invalid-server',
    'unsupported-transport',
    'incomplete-server',
    'invalid-toml',
  ] as McpDiscoveryDiagnosticCode[]) {
    assert.equal(hasDiagnostic(result.diagnostics, code), true, `应有诊断 ${code}`);
  }
  const serialized = JSON.stringify(result);
  for (const secret of ['json-parse-secret', 'toml-parse-secret', 'broken', 'websocket']) {
    assert.equal(serialized.includes(secret), false, `诊断不得回显原文：${secret}`);
  }
});

test('敏感字段白名单：env/headers/token 不返回，参数与 URL 秘密值脱敏', async t => {
  const { home, project } = await fixture(t);
  await write(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: {
      safeLocal: {
        command: 'node',
        args: [
          'server.js',
          '--token',
          'arg-token-secret',
          'token',
          'bare-token-secret',
          '--api-key=inline-key-secret',
          'Authorization: Bearer inline-header-secret',
          'https://example.test/mcp?token=arg-url-secret',
        ],
        env: { API_KEY: 'env-secret' },
        headers: { Authorization: 'Bearer headers-secret' },
        token: 'field-token-secret',
      },
      unsafeUrl: {
        url: 'https://url-user:url-password@example.test/mcp?token=query-secret#fragment-secret',
        headers: { Authorization: 'Bearer url-header-secret' },
      },
      unsafeCommand: { command: 'API_KEY=command-secret node', args: [] },
      unsafeFlagSecret: { command: 'node --token inline-command-flag-secret', args: [] },
      unsafeArgSecret: { command: 'node --password separate-command-password-secret', args: [] },
    },
  }));

  const result = await withHomeEnv(home, () => discoverMcpServers({ projectRoot: project, homeDir: home }));
  const local = result.servers.find(server => server.name === 'safeLocal')!;
  assert.deepEqual(local.args, [
    'server.js',
    '--token',
    '[redacted]',
    'token',
    '[redacted]',
    '--api-key=[redacted]',
    '[redacted]',
    'https://example.test/mcp',
  ]);
  assert.equal(local.complete, true);
  for (const key of ['env', 'headers', 'token']) {
    assert.equal(Object.prototype.hasOwnProperty.call(local, key), false, `${key} 不得成为输出字段`);
  }

  const remote = result.servers.find(server => server.name === 'unsafeUrl')!;
  assert.equal(remote.url, 'https://example.test/mcp');
  assert.equal(remote.complete, false);
  assert.equal(hasDiagnostic(result.diagnostics, 'sensitive-url'), true);
  assert.equal(result.servers.some(server => server.name === 'unsafeCommand'), false);
  assert.equal(result.servers.some(server => server.name === 'unsafeFlagSecret'), false);
  assert.equal(result.servers.some(server => server.name === 'unsafeArgSecret'), false);
  assert.equal(result.diagnostics.filter(diagnostic => diagnostic.code === 'sensitive-command').length, 3);
  assert.equal(hasDiagnostic(result.diagnostics, 'sensitive-command'), true);

  const serialized = JSON.stringify(result);
  for (const secret of [
    'arg-token-secret',
    'bare-token-secret',
    'inline-key-secret',
    'inline-header-secret',
    'arg-url-secret',
    'env-secret',
    'headers-secret',
    'field-token-secret',
    'url-user',
    'url-password',
    'query-secret',
    'fragment-secret',
    'url-header-secret',
    'command-secret',
    'inline-command-flag-secret',
    'separate-command-password-secret',
  ]) {
    assert.equal(serialized.includes(secret), false, `敏感值不得出现在结果：${secret}`);
  }
});

test('重复源优先级：project > Cursor > Claude > Codex，其余来源仍可发现', async t => {
  const { home, project } = await fixture(t);
  await write(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: { shared: { command: 'project-command', args: [] } },
  }));
  await write(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      shared: { command: 'cursor-command', args: [] },
      userShared: { command: 'cursor-user-command', args: [] },
      cursorOnly: { command: 'cursor-only-command', args: [] },
    },
  }));
  await write(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      shared: { command: 'claude-command', args: [] },
      userShared: { command: 'claude-user-command', args: [] },
    },
  }));
  await write(path.join(home, '.codex', 'config.toml'), [
    '[mcp_servers.userShared]',
    'command = "codex-user-command"',
  ].join('\n'));

  const result = await withHomeEnv(home, () => discoverMcpServers({ projectRoot: project, homeDir: home }));
  const byName = new Map(result.servers.map(server => [server.name, server]));
  assert.equal(byName.get('shared')!.command, 'project-command');
  assert.equal(byName.get('shared')!.source, 'project');
  assert.equal(byName.get('userShared')!.command, 'cursor-user-command');
  assert.equal(byName.get('userShared')!.source, 'cursor');
  assert.equal(byName.get('cursorOnly')!.source, 'cursor');
  assert.equal(result.servers.length, 3);
  assert.equal(result.diagnostics.filter(diagnostic => diagnostic.code === 'duplicate-server').length, 4);
});

test('platform 注入：分别使用临时 HOME 与 USERPROFILE，roots 可覆盖环境', async t => {
  const { root, project } = await fixture(t);
  const posixHome = path.join(root, 'posix-home');
  const windowsHome = path.join(root, 'windows-home');
  const explicitHome = path.join(root, 'explicit-home');
  await write(path.join(posixHome, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: { fromHome: { command: 'node', args: [] } },
  }));
  await write(path.join(windowsHome, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: { fromUserProfile: { command: 'node', args: [] } },
  }));
  await write(path.join(explicitHome, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: { fromRoots: { command: 'node', args: [] } },
  }));

  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = posixHome;
  process.env.USERPROFILE = windowsHome;
  try {
    const posix = await discoverMcpServers({ projectRoot: project, platform: 'linux' });
    const windows = await discoverMcpServers({ projectRoot: project, platform: 'win32' });
    const explicit = await discoverMcpServers({
      roots: { project, home: explicitHome },
      platform: 'linux',
    });
    assert.deepEqual(posix.servers.map(server => server.name), ['fromHome']);
    assert.deepEqual(windows.servers.map(server => server.name), ['fromUserProfile']);
    assert.deepEqual(explicit.servers.map(server => server.name), ['fromRoots']);
    assert.equal(explicit.servers[0].sourcePath, path.join(explicitHome, '.cursor', 'mcp.json'));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
});

test('大小上限：超大文件不读取，其他来源继续发现', async t => {
  const { home, project } = await fixture(t);
  await write(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: { oversized: { command: 'node', args: ['x'.repeat(200)] } },
  }));
  await write(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: { small: { command: 'node', args: [] } },
  }));

  const result = await withHomeEnv(home, () => discoverMcpServers({
    projectRoot: project,
    homeDir: home,
    maxFileBytes: 100,
  }));
  assert.deepEqual(result.servers.map(server => server.name), ['small']);
  assert.equal(hasDiagnostic(result.diagnostics, 'too-large'), true);
  assert.equal(result.diagnostics.find(diagnostic => diagnostic.code === 'too-large')!.sourcePath,
    path.join(project, '.mcp.json'));
});

test('symlink/junction 边界：拒绝指向允许根目录之外的配置', async t => {
  const { root, home, project } = await fixture(t);
  const outside = path.join(root, 'outside');
  await write(path.join(outside, 'mcp.json'), JSON.stringify({
    mcpServers: { outsideServer: { command: 'node', args: [] } },
  }));
  await write(path.join(project, '.mcp.json'), JSON.stringify({
    mcpServers: { projectServer: { command: 'node', args: [] } },
  }));

  const link = path.join(home, '.cursor');
  try {
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      t.skip('当前系统不允许创建测试 symlink/junction');
      return;
    }
    throw error;
  }

  const result = await withHomeEnv(home, () => discoverMcpServers({ projectRoot: project, homeDir: home }));
  assert.deepEqual(result.servers.map(server => server.name), ['projectServer']);
  assert.equal(hasDiagnostic(result.diagnostics, 'symlink-rejected'), true);
  assert.equal(result.diagnostics.find(diagnostic => diagnostic.code === 'symlink-rejected')!.sourcePath,
    path.join(link, 'mcp.json'));
});

