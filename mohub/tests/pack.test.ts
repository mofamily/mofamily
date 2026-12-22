// T4.1 记忆包随附测试：列包 / 读包渲染 / 边界（越界/空包）+ 场景 S3 端到端（包 → 派发指令）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listMomemoPacks, loadPackText, momemoExportsDir } from '../src/service/pack.ts';
import { dispatchToWorkbuddy, type DispatchHost } from '../src/service/dispatch-engine.ts';

async function fixtureExports(): Promise<string> {
  const dir = path.join(os.tmpdir(), `mohub-pack-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(dir, { recursive: true });
  const pack = {
    version: 1,
    exportedAt: '2026-11-20T08:30:00.000Z',
    project: 'MoBridge',
    entries: [
      {
        id: 'e1', software: 'workbuddy', project: 'MoBridge',
        content: '授权模式配置在 settings.json（approval_mode 默认值）',
        time: '2026-11-19T10:00:00Z', collected_at: '2026-11-20T02:00:00Z',
        confidence: 'high', tags: ['atomcode'], source_path: 'C:\\fake\\MEMORY.md', owner: 'momemo', schema_version: 1,
      },
    ],
  };
  await fs.writeFile(path.join(dir, '20261120-08-30-00-MoBridge.json'), JSON.stringify(pack), 'utf8');
  await fs.writeFile(path.join(dir, 'broken.json'), '{not json', 'utf8');
  await fs.writeFile(path.join(dir, 'empty.json'), JSON.stringify({ version: 1, project: 'X', entries: [] }), 'utf8');
  await fs.writeFile(path.join(dir, 'readme.txt'), 'skip me', 'utf8');
  return dir;
}

const stubHost: DispatchHost = {
  async openExternal() { /* 假深链 */ },
  async launchExe() { /* 假调起 */ },
  writeClipboard() { /* 假剪贴板 */ },
  notify() { /* 假通知 */ },
};

test('listMomemoPacks：损坏包跳过，空包如实入列（count=0，使用时才拒绝）', async () => {
  const dir = await fixtureExports();
  const packs = await listMomemoPacks(dir);
  // broken.json 损坏跳过；readme.txt 非 json 忽略；empty.json 结构合法入列（count=0）
  assert.equal(packs.length, 2);
  const pack = packs.find(p => p.project === 'MoBridge');
  assert.ok(pack, 'MoBridge 包被发现');
  assert.equal(pack.count, 1);
  assert.ok(pack.file.endsWith('.json'));
  const empty = packs.find(p => p.project === 'X');
  assert.ok(empty, '空包结构合法，如实入列');
  assert.equal(empty.count, 0);
});

test('listMomemoPacks：目录不存在返回空（墨忆未导出过 = 正常态）', async () => {
  const packs = await listMomemoPacks(path.join(os.tmpdir(), `mohub-pack-none-${process.pid}`));
  assert.deepEqual(packs, []);
});

test('listMomemoPacks：默认目录 = 墨忆 exports（家族统一布局）', async () => {
  const dir = momemoExportsDir();
  assert.ok(dir.includes('momemo') && dir.endsWith('exports'));
});

test('loadPackText：读包渲染文本（项目/条目正文/置信度都在）', async () => {
  const dir = await fixtureExports();
  const packs = await listMomemoPacks(dir);
  const text = await loadPackText(packs.find(p => p.project === 'MoBridge')!.file, dir);
  assert.ok(text.includes('项目: MoBridge'));
  assert.ok(text.includes('授权模式配置在 settings.json'));
  assert.ok(text.includes('[high]'));
});

test('loadPackText：越界路径抛明确错误（IPC 边界纪律）', async () => {
  const dir = await fixtureExports();
  const outside = path.join(os.tmpdir(), `mohub-pack-outside-${process.pid}.json`);
  await fs.writeFile(outside, JSON.stringify({ version: 1, project: 'X', entries: [{ content: 'x' }] }), 'utf8');
  await assert.rejects(() => loadPackText(outside, dir), /越界/);
});

test('loadPackText：空包抛明确错误（随附空包没有意义）', async () => {
  const dir = await fixtureExports();
  await assert.rejects(() => loadPackText(path.join(dir, 'empty.json'), dir), /空/);
});

test('loadPackText：损坏 JSON 抛明确错误（不静默渲染脏文本）', async () => {
  const dir = await fixtureExports();
  await assert.rejects(() => loadPackText(path.join(dir, 'broken.json'), dir));
});

// ── 场景 S3 端到端：墨忆包文件 → 墨枢读包 → 派发指令组装 ─────────────

test('S3：记忆包随附后，派发指令 = 【项目背景】+ 包内容 + 【任务】+ 原指令', async () => {
  const dir = await fixtureExports();
  const packs = await listMomemoPacks(dir);
  const memoryPack = await loadPackText(packs.find(p => p.project === 'MoBridge')!.file, dir);
  const result = await dispatchToWorkbuddy({
    instruction: '继续开发 approval_mode 的回退逻辑',
    project: 'MoBridge',
    memoryPack,
    exePath: null,
    deeplinkAvailable: true,
  }, stubHost);
  assert.equal(result.channel, 'deeplink');
  assert.ok(result.instruction.startsWith('【项目背景（来自墨忆）】'));
  assert.ok(result.instruction.includes('授权模式配置在 settings.json'), '包内条目正文随指令携带');
  assert.ok(result.instruction.includes('【任务】'));
  assert.ok(result.instruction.includes('继续开发 approval_mode 的回退逻辑'));
});
