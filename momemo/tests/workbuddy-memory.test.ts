// WorkBuddy 记忆采集测试：RAW_JSON 解析、双区格式、fixture 采集、真实数据（skip 保护）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseRawJsonBlock, memoryTextToEntries, collectWorkbuddyMemory, workbuddyMemoryPaths,
} from '../src/adapters/workbuddy.ts';

const realPaths = workbuddyMemoryPaths();
const realMemoryDirExists = await fs.stat(realPaths.memoryDir).then(() => true).catch(() => false);
const realGlobalExists = await fs.stat(realPaths.globalMemory).then(() => true).catch(() => false);

const SAMPLE_RAW_JSON = `# User Memory Profile
> Last updated: 2026-11-16T18:33:57+08:00
> Version: 35

## Memory Block

**工作背景**
用户是架构师，主导墨家族开发。

**近期动态**
- mokernel M1+M2 完成。

---

<!-- RAW_JSON_START
{
  "uid": "6c76534e-cff8-4147-be18-c74f390565bc",
  "memoryBlock": "**工作背景**\\n用户是架构师，主导墨家族开发。\\n\\n**近期动态**\\n- mokernel M1+M2 完成。",
  "version": 35,
  "updatedAt": "2026-11-16T18:33:57+08:00"
}
RAW_JSON_END -->`;

test('parseRawJsonBlock：合法双区解析出结构化数据', () => {
  const raw = parseRawJsonBlock(SAMPLE_RAW_JSON);
  assert.ok(raw);
  assert.equal(raw.uid, '6c76534e-cff8-4147-be18-c74f390565bc');
  assert.equal(raw.version, 35);
  assert.ok(raw.memoryBlock.includes('架构师'));
});

test('parseRawJsonBlock：缺失块返回 null', () => {
  assert.equal(parseRawJsonBlock('# 纯 Markdown，没有机器块'), null);
});

test('parseRawJsonBlock：损坏 JSON 返回 null（宁可少读不读脏）', () => {
  const broken = `<!-- RAW_JSON_START { broken!! RAW_JSON_END -->`;
  assert.equal(parseRawJsonBlock(broken), null);
});

test('parseRawJsonBlock：缺关键字段的块返回 null', () => {
  const noUid = `<!-- RAW_JSON_START {"memoryBlock":"x"} RAW_JSON_END -->`;
  assert.equal(parseRawJsonBlock(noUid), null);
});

test('memoryTextToEntries：RAW_JSON 优先，id 含版本号（幂等键）', () => {
  const entries = memoryTextToEntries(SAMPLE_RAW_JSON, 'C:\\m\\x.md', '6c76534e', '6c76534e-cff8');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, '6c76534e-cff8-4147-be18-c74f390565bc#v35');
  assert.equal(entries[0].software, 'workbuddy');
  assert.equal(entries[0].confidence, 'high');
  assert.equal(entries[0].source_path, 'C:\\m\\x.md');
  assert.ok(entries[0].tags.includes('v35'));
});

test('memoryTextToEntries：无 RAW_JSON 时 Markdown 兜底（low 置信度）', () => {
  const entries = memoryTextToEntries('# 纯手写记忆\n内容', 'C:\\m\\y.md', 'proj', null);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].confidence, 'low');
  assert.equal(entries[0].id, 'md:C:\\m\\y.md');
});

test('memoryTextToEntries：空文本返回空数组', () => {
  assert.deepEqual(memoryTextToEntries('', 'x.md', 'p', null), []);
});

test('collectWorkbuddyMemory：fixture 目录全链路（工作空间记忆 + 全局记忆）', async () => {
  const home = path.join(os.tmpdir(), `momemo-wb-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const paths = workbuddyMemoryPaths(home);
  await fs.mkdir(paths.memoryDir, { recursive: true });
  await fs.writeFile(path.join(paths.memoryDir, 'aaaaaaaa-1111-2222-3333-444444444444_memory.md'), SAMPLE_RAW_JSON);
  await fs.writeFile(path.join(paths.memoryDir, 'bbbbbbbb-1111-2222-3333-444444444444_memory.md.bak'), '备份不算'); // .bak 跳过
  await fs.writeFile(paths.globalMemory, '全局记忆内容');
  const entries = await collectWorkbuddyMemory(paths);
  assert.equal(entries.length, 2, '工作空间 1 + 全局 1（.bak 不采）');
  const byProject = Object.fromEntries(entries.map(e => [e.project, e]));
  assert.equal(byProject['aaaaaaaa'].confidence, 'high');
  assert.equal(byProject['global']?.content, '全局记忆内容');
  assert.ok(entries.every(e => e.software === 'workbuddy'));
  assert.ok(entries.every(e => e.owner === 'momemo'));
});

test('collectWorkbuddyMemory：无 memory 目录返回空（未安装场景）', async () => {
  const home = path.join(os.tmpdir(), `momemo-wb-empty-${process.pid}`);
  const entries = await collectWorkbuddyMemory(workbuddyMemoryPaths(home));
  assert.deepEqual(entries, []);
});

test('collectWorkbuddyMemory：真实 WorkBuddy 数据（skip 保护）', { skip: !realMemoryDirExists || !realGlobalExists }, async () => {
  const entries = await collectWorkbuddyMemory(realPaths);
  assert.ok(entries.length >= 2, `真实数据应有工作空间记忆 + 全局记忆，实际 ${entries.length}`);
  const global = entries.find(e => e.project === 'global');
  assert.ok(global, '全局记忆在列');
  assert.ok(entries.every(e => e.source_path), '每条带溯源路径');
});
