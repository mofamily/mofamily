// 写回适配器测试（T5.1）：区块构造 / 追加与替换 / 幂等 / .bak 一次性 / 越界与过滤。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { buildOwnerBlock, ownerBlockRange, writebackToFile, writebackToWorkbuddy, BLOCK_BEGIN, BLOCK_END } from '../src/core/writeback.ts';

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return normalizeMemoryEntry({
    id: 'uid-1#v1',
    software: 'workbuddy',
    project: 'demo',
    content: '授权模式配置已验证：settings.json 的 approvalMode',
    time: '2026-11-20T10:00:00.000Z',
    collected_at: new Date().toISOString(),
    confidence: 'high',
    tags: ['workbuddy'],
    source_path: 'MEMORY.md',
    owner: 'momemo',
    ...overrides,
  });
}

async function fixture(initial = '# 我的工作记忆\n\n- WorkBuddy 自己写的内容\n'): Promise<{ home: string; file: string }> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-wb-'));
  const file = path.join(home, 'MEMORY.md');
  await fs.writeFile(file, initial);
  return { home, file };
}

test('区块构造与定位：begin/end 标记成对，range 精确', () => {
  const block = buildOwnerBlock([entry()]);
  assert.ok(block.startsWith(BLOCK_BEGIN) && block.endsWith(BLOCK_END));
  assert.match(block, /授权模式配置/);
  const text = `之前的内容\n${block}\n之后的内容\n`;
  const range = ownerBlockRange(text);
  assert.ok(range);
  assert.equal(text.slice(range.start, range.end), block);
  assert.equal(ownerBlockRange('没有区块'), null);
});

test('writebackToFile：首写追加 + 备份一次；二写替换不堆积；三写内容未变不落盘', async () => {
  const { file } = await fixture();
  const modified = entry();

  // 1) 首写：尾部追加 + .bak 备份
  const first = await writebackToFile(file, [modified]);
  assert.equal(first.backedUp, true);
  const afterFirst = await fs.readFile(file, 'utf8');
  assert.match(afterFirst, /WorkBuddy 自己写的内容/);
  assert.match(afterFirst, new RegExp(BLOCK_BEGIN));
  const bak1 = await fs.readFile(`${file}.bak`, 'utf8');
  assert.equal(bak1, '# 我的工作记忆\n\n- WorkBuddy 自己写的内容\n', '.bak 是最初版本');

  // 2) 二写（条目内容变化）：整块替换，外部内容与 .bak 不动
  const updated = entry({ id: 'uid-1#v2', content: '新版本内容' });
  const second = await writebackToFile(file, [updated]);
  assert.equal(second.backedUp, false, '备份只在首次');
  const afterSecond = await fs.readFile(file, 'utf8');
  assert.match(afterSecond, /新版本内容/);
  assert.doesNotMatch(afterSecond, /授权模式配置/);
  assert.equal((afterSecond.match(new RegExp(BLOCK_BEGIN, 'g')) ?? []).length, 1, '区块不堆积');
  assert.match(afterSecond, /WorkBuddy 自己写的内容/);
  assert.equal(await fs.readFile(`${file}.bak`, 'utf8'), bak1);

  // 3) 三写（同内容）：不落盘（mtime 不变）
  const before = (await fs.stat(file)).mtimeMs;
  await new Promise(r => setTimeout(r, 20));
  const third = await writebackToFile(file, [updated]);
  assert.equal(third.backedUp, false);
  assert.equal((await fs.stat(file)).mtimeMs, before, '幂等重跑不写');
});

test('writebackToWorkbuddy：同前缀兄弟目录不算 home 内', async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'momemo-wb-boundary-'));
  const home = path.join(parent, 'home');
  const sibling = path.join(parent, 'home-evil');
  await fs.mkdir(home);
  await fs.mkdir(sibling);
  const outside = path.join(sibling, 'MEMORY.md');
  await fs.writeFile(outside, '不可修改');
  const result = await writebackToWorkbuddy({ entries: [entry({ source_path: outside })], workbuddyHome: home });
  assert.equal(result.entryCount, 0);
  assert.match(result.skipped[0].reason, /越界/);
  assert.equal(await fs.readFile(outside, 'utf8'), '不可修改');
  await fs.rm(parent, { recursive: true, force: true });
});

test('writebackToWorkbuddy：按 source_path 分组；非 workbuddy/越界/缺文件跳过；锁占用如实报错', async () => {
  const { home, file } = await fixture();
  const ok = entry({ source_path: file });
  const other = entry({ id: 'md:x', software: 'mofang', source_path: path.join(home, 'other.md') });
  const outside = entry({ id: 'md:y', source_path: path.join(os.tmpdir(), 'outside.md') });
  const missing = entry({ id: 'md:z', source_path: path.join(home, 'memory', 'nope.md') });

  const result = await writebackToWorkbuddy({ entries: [ok, other, outside, missing], workbuddyHome: home });
  assert.equal(result.ok, true, '跳过不是失败');
  assert.deepEqual(result.files, [path.resolve(file)]);
  assert.equal(result.entryCount, 1);
  assert.equal(result.backedUp.length, 1);
  const reasons = result.skipped.map(s => s.reason);
  assert.ok(reasons.some(r => /只写回 WorkBuddy/.test(r)));
  assert.ok(reasons.some(r => /越界/.test(r)));
  assert.ok(reasons.some(r => /源文件不存在/.test(r)));
  assert.match(await fs.readFile(file, 'utf8'), new RegExp(BLOCK_BEGIN));

  // 目标是目录：干净跳过（不是常规文件），不算失败
  const lockedDir = path.join(home, 'locked.md');
  await fs.mkdir(lockedDir);
  const bad = entry({ id: 'md:bad', source_path: lockedDir });
  const skipped = await writebackToWorkbuddy({ entries: [bad], workbuddyHome: home });
  assert.equal(skipped.ok, true);
  assert.match(skipped.skipped[0].reason, /不是常规文件/);
});
