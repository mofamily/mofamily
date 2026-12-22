import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { MofangAdapter, mofangPaths, readRecentConversations, isMofangActive, readMofangMemory } from '../src/adapters/mofang.ts';
import { QoderAdapter, discoverVariants, appDataQoder } from '../src/adapters/qoder.ts';
import { readQuota, setQuota, canTake } from '../src/service/quota.ts';
import type { DispatchHost } from '../src/service/dispatch-engine.ts';

async function fixtureMofang(opts: { walFreshMsAgo?: number; memory?: boolean } = {}): Promise<{ root: string; paths: ReturnType<typeof mofangPaths>; data: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-mofang-test-'));
  const paths = mofangPaths(path.join(root, '.mofang'));
  const data = path.join(root, 'data');
  await fs.mkdir(paths.home, { recursive: true });
  const SQL = await initSqlJs(); const db = new SQL.Database();
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, project_path TEXT, model TEXT, created_at TEXT, updated_at TEXT, workspace_dir TEXT, agent_id TEXT, agent_type TEXT);
    CREATE TABLE user_profile (id TEXT PRIMARY KEY, kind TEXT, text TEXT, session_id TEXT, created_at TEXT, last_seen_at TEXT);`);
  db.run('INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?,?)', ['c1', '测试会话', 'G:/x/my-project', 'm1', new Date().toISOString(), new Date().toISOString(), '', 'a', 'default']);
  if (opts.memory !== false) db.run('INSERT INTO user_profile VALUES (?,?,?,?,?,?)', ['mem1', 'preference', '使用严格类型', 'c1', '2026-01-01', '2026-01-02']);
  await fs.writeFile(paths.sessionsDb, Buffer.from(db.export())); db.close();
  const walTime = new Date(Date.now() - (opts.walFreshMsAgo ?? 1000));
  await fs.writeFile(paths.walFile, ''); await fs.utimes(paths.walFile, walTime, walTime);
  return { root, paths, data };
}

function host(failLaunch = false): DispatchHost & { calls: string[] } {
  const calls: string[] = [];
  return { calls,
    async openExternal() { calls.push('open'); },
    async launchExe(exe) { calls.push(`launch:${exe}`); if (failLaunch) throw new Error('no app'); },
    writeClipboard(text) { calls.push(`clip:${text}`); },
    notify(title, body) { calls.push(`notify:${title}/${body}`); },
  };
}

test('墨坊 fixture 会话、WAL 与结构化记忆读取', async () => {
  const { root, paths } = await fixtureMofang();
  try {
    assert.equal((await readRecentConversations(paths))[0].id, 'c1');
    assert.equal((await new MofangAdapter(paths).sessions())[0].project, 'my-project');
    assert.equal(await isMofangActive(paths), true);
    const memory = await readMofangMemory(paths);
    assert.equal(memory[0].text, '使用严格类型');
    const adapter = new MofangAdapter(paths);
    assert.equal((await adapter.memory().read())[0].software, 'mofang');
    const write = await adapter.memory().write([]);
    assert.equal(write.ok, false);
    assert.match(write.error ?? '', /SQLite/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('墨坊 dispatch：剪贴板就位、应用调起与失败降级均真实', async () => {
  const { root, paths } = await fixtureMofang();
  try {
    const h = host();
    const adapter = new MofangAdapter(paths, h, { resolveExe: async () => 'C:/fake/墨坊.exe' });
    assert.ok((await adapter.probe()).dispatchChannels.includes('clipboard'));
    const result = await adapter.dispatch({ project: 'p', instruction: '任务', memoryPack: '背景' });
    assert.equal(result.ok, true); assert.equal(result.channel, 'clipboard');
    assert.ok(h.calls.some(call => call === 'launch:C:/fake/墨坊.exe'));
    assert.ok(h.calls.some(call => call.includes('背景') && call.includes('任务')));
    const fallback = host(true);
    assert.equal((await new MofangAdapter(paths, fallback, { resolveExe: async () => 'C:/fake/墨坊.exe' }).dispatch({ project: 'p', instruction: 'i' })).ok, true);
    assert.ok(fallback.calls.some(call => call.startsWith('notify:')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('墨坊 skills：已验证 .md 布局可安装，外部技能不可卸载', async () => {
  const { root, paths, data } = await fixtureMofang();
  try {
    const source = path.join(root, 'source.md');
    await fs.writeFile(source, '---\nname: 总结\ndescription: 总结会话\n---\n输出摘要');
    const adapter = new MofangAdapter(paths, null, { dataDir: data });
    const pack = { id: 'summary', name: '总结', description: '', version: '1', targets: ['mofang'], sourceDir: source.replace(/\.md$/, ''), checksum: '', owner: 'mohub', updated_at: '', schema_version: 1 };
    assert.equal((await adapter.skills().install(pack, 'global')).ok, true);
    assert.equal((await adapter.skills().list())[0].id, 'summary');
    await fs.writeFile(path.join(paths.home, 'skills', 'external.md'), 'keep');
    assert.equal((await adapter.skills().uninstall({ ...pack, id: 'external' }, 'global')).ok, false);
    assert.equal((await adapter.skills().uninstall(pack, 'global')).ok, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Qoder：从已验证 CLI JSONL 聚合会话，忽略损坏/非 UUID 文件', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-qoder-test-'));
  try {
    const dir = path.join(root, '.qoder-cn', 'projects', 'G--proj');
    await fs.mkdir(dir, { recursive: true });
    const id = '12345678-1234-1234-1234-123456789abc';
    await fs.writeFile(path.join(dir, `${id}.jsonl`), [
      { type: 'user', uuid: 'u1', message: { content: '修复测试' }, cwd: 'G:/proj/demo', timestamp: '2026-01-01T00:00:00Z' },
      '{bad json',
      { type: 'custom-title', customTitle: '修复失败用例', timestamp: '2026-01-01T00:01:00Z' },
    ].map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
    await fs.writeFile(path.join(dir, 'not-a-session.jsonl'), '{}');
    const adapter = new QoderAdapter(root, { APPDATA: path.join(root, 'no-appdata') });
    assert.equal((await discoverVariants(root)).length, 1);
    assert.equal(await appDataQoder({ APPDATA: path.join(root, 'none') }), null);
    assert.equal((await adapter.probe()).installed, true);
    const sessions = await adapter.sessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, id);
    assert.equal(sessions[0].project, 'demo');
    assert.equal(sessions[0].title, '修复失败用例');
    assert.equal((await adapter.sessions({ limit: 0 })).length, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('quota：隔离文件三档读写与脏数据清洗', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-quota-test-'));
  try {
    const file = path.join(root, 'quota.json');
    await setQuota('workbuddy', 'tight', file); await setQuota('qoder', 'plenty', file);
    assert.equal((await readQuota(file)).workbuddy.level, 'tight');
    await fs.writeFile(file, JSON.stringify({ workbuddy: { level: 'sky-high', time: 'x' } }));
    assert.equal((await readQuota(file)).workbuddy, undefined);
    assert.equal(canTake('light', 'tight'), true); assert.equal(canTake('heavy', 'tight'), false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
