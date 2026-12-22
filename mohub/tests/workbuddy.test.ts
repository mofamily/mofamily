import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { WorkBuddyAdapter, workbuddyPaths, readHeartbeats, readDisplayNames, readRecentSessions, HEARTBEAT_FRESH_MS, parseRawJsonBlock } from '../src/adapters/workbuddy.ts';
import type { DispatchHost } from '../src/service/dispatch-engine.ts';

async function fixture(): Promise<{ root: string; paths: ReturnType<typeof workbuddyPaths>; data: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mohub-wb-test-'));
  const paths = workbuddyPaths(path.join(root, '.workbuddy'));
  const data = path.join(root, 'data');
  await fs.mkdir(paths.sessionsDir, { recursive: true });
  return { root, paths, data };
}

function host(): DispatchHost & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async openExternal(url) { calls.push(`open:${url}`); },
    async launchExe(exe) { calls.push(`launch:${exe}`); },
    writeClipboard(text) { calls.push(`clip:${text}`); },
    notify(title, body) { calls.push(`notify:${title}/${body}`); },
  };
}

test('WorkBuddy 心跳、映射和 fixture SQLite 会话', async () => {
  const { root, paths } = await fixture();
  try {
    const now = Date.now();
    await fs.writeFile(path.join(paths.sessionsDir, '1.json'), JSON.stringify({ pid: 1, lastHeartbeat: now - 1000, sessionId: 's', cwd: 'G:/proj/a' }));
    await fs.writeFile(path.join(paths.sessionsDir, '2.json'), JSON.stringify({ pid: 2, lastHeartbeat: now - HEARTBEAT_FRESH_MS - 1000, cwd: 'G:/proj/b' }));
    await fs.writeFile(paths.displayNames, JSON.stringify({ workspaces: { 'g:/proj/a': { displayName: '项目甲' } } }));
    assert.equal((await readHeartbeats(paths))[0].fresh, true);
    assert.equal((await readDisplayNames(paths)).get('g:/proj/a'), '项目甲');
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.exec(`CREATE TABLE sessions (id TEXT, cwd TEXT, title TEXT, custom_title TEXT, status TEXT, last_activity_at INTEGER, updated_at INTEGER, created_at INTEGER, deleted_at INTEGER, model TEXT)`);
    db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?)', ['s1', 'G:/proj/a', 'title', null, 'done', now, now, now, null, 'm']);
    await fs.writeFile(paths.dbFile, Buffer.from(db.export())); db.close();
    const rows = await readRecentSessions(paths, 5);
    assert.equal(rows[0].id, 's1');
    const adapter = new WorkBuddyAdapter(paths, null, { resolveExe: async () => 'C:/fake/WorkBuddy.exe' });
    assert.equal((await adapter.sessions())[0].project, '项目甲');
    assert.equal((await adapter.probe()).installed, true);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('WorkBuddy memory：RAW_JSON 读取、owner 写回、备份与越界拒绝', async () => {
  const { root, paths, data } = await fixture();
  try {
    await fs.mkdir(paths.memoryDir, { recursive: true });
    const raw = '正文\n<!-- RAW_JSON_START\n{"uid":"u1","memoryBlock":"偏好 TypeScript","version":2,"updatedAt":"2026-01-01T00:00:00Z"}\nRAW_JSON_END -->';
    await fs.writeFile(path.join(paths.memoryDir, 'abcdef12-memory.md'), raw);
    await fs.writeFile(paths.globalMemory, '外部原文');
    assert.equal(parseRawJsonBlock(raw)?.memoryBlock, '偏好 TypeScript');
    const adapter = new WorkBuddyAdapter(paths, null, { resolveExe: async () => null, dataDir: data });
    const entries = await adapter.memory().read();
    assert.equal(entries.length, 2);
    const result = await adapter.memory().write([{ ...entries[0], content: '新增偏好', source_path: paths.globalMemory }]);
    assert.equal(result.ok, true);
    const text = await fs.readFile(paths.globalMemory, 'utf8');
    assert.ok(text.startsWith('外部原文'));
    assert.ok(text.includes('mokernel:owner=mohub'));
    assert.equal(await fs.readFile(`${paths.globalMemory}.bak`, 'utf8'), '外部原文');
    const unsafe = await adapter.memory().write([{ ...entries[0], source_path: path.join(root, 'outside.md') }]);
    assert.equal(unsafe.ok, false);
    const input = { ...entries[0], content: '新增偏好', source_path: paths.globalMemory };
    assert.equal((await adapter.memory().write([input])).ok, true);
    assert.equal((await adapter.memory().write([{ ...input, content: '更新后的偏好' }])).ok, true);
    const updated = await fs.readFile(paths.globalMemory, 'utf8');
    assert.equal(updated.includes('新增偏好'), false);
    assert.equal(updated.match(/mohub:entry=/g)?.length, 1);
    assert.ok(updated.includes('更新后的偏好'));
    assert.equal(await fs.readFile(`${paths.globalMemory}.bak`, 'utf8'), '外部原文');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('WorkBuddy skills：安装、外部覆盖保护、账本卸载与备份', async () => {
  const { root, paths, data } = await fixture();
  try {
    const source = path.join(root, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: 审查\ndescription: 审查代码\n---\n先跑测试');
    const adapter = new WorkBuddyAdapter(paths, null, { dataDir: data });
    const pack = { id: 'review', name: '审查', description: '', version: '1', targets: ['workbuddy'], sourceDir: source, checksum: '', owner: 'mohub', updated_at: '', schema_version: 1 };
    assert.equal((await adapter.skills().install(pack, 'global')).ok, true);
    assert.equal((await adapter.skills().list())[0].owner, 'mohub');
    const other = path.join(root, 'other'); await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'SKILL.md'), 'external');
    const external = { ...pack, id: 'external', sourceDir: other };
    await fs.mkdir(path.join(paths.skillsDir, 'external'), { recursive: true });
    await fs.writeFile(path.join(paths.skillsDir, 'external', 'SKILL.md'), 'keep');
    assert.equal((await adapter.skills().install(external, 'global')).ok, false);
    assert.equal((await adapter.skills().uninstall({ ...external, id: 'external' }, 'global')).ok, false);
    assert.equal((await adapter.skills().uninstall(pack, 'global')).ok, true);
    assert.ok(await fs.stat(path.join(paths.skillsDir, 'review', 'SKILL.md.mohub.bak')).then(() => true));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('WorkBuddy dispatch：无宿主、剪贴板降级与记忆包都如实返回', async () => {
  const { root, paths } = await fixture();
  try {
    await fs.writeFile(paths.dbFile, 'fixture');
    const missing = new WorkBuddyAdapter(paths, null, { resolveExe: async () => null });
    assert.equal((await missing.dispatch({ project: 'p', instruction: 'i' })).ok, false);
    const h = host();
    const adapter = new WorkBuddyAdapter(paths, h, { resolveExe: async () => null });
    const result = await adapter.dispatch({ project: 'p', instruction: 'i', memoryPack: '背景' });
    assert.equal(result.ok, true);
    assert.equal(result.channel, 'clipboard');
    assert.ok(h.calls.some(call => call.includes('背景') && call.includes('i')));
    assert.ok(h.calls.some(call => call.startsWith('notify:')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
