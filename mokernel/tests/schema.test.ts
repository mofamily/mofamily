// schema 四类的归一化测试：每类覆盖 合法/缺失/非法/边界。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMemoryEntry } from '../src/schema/memory.ts';
import { normalizeMemoryPack, memoryPackToText } from '../src/schema/memory-pack.ts';
import { normalizeSkillPack } from '../src/schema/skill.ts';
import { normalizeCallEvent } from '../src/schema/event.ts';
import { normalizeGraphNode, normalizeGraphEdge } from '../src/schema/graph.ts';
import { SOFTWARE, OWNER, SCHEMA_VERSION } from '../src/schema/constants.ts';

test('constants：家族约定取值完备', () => {
  assert.ok(SOFTWARE.includes('workbuddy') && SOFTWARE.includes('mobridge-self'));
  assert.equal(OWNER.momemo, 'momemo');
  assert.ok(SCHEMA_VERSION.memory >= 1);
});

// ── MemoryEntry ────────────────────────────────────────────────

test('memory：完整输入原样保留（规范化时间）', () => {
  const entry = normalizeMemoryEntry({
    id: 'm1', software: 'workbuddy', project: 'MoBridge',
    content: '授权模式配置在 settings.json', time: '2026-11-19T00:00:00Z',
    confidence: 'high', tags: ['atomcode', 'settings'],
    source_path: 'C:\\Users\\jz\\.workbuddy\\MEMORY.md', owner: 'momemo',
  });
  assert.equal(entry.id, 'm1');
  assert.equal(entry.software, 'workbuddy');
  assert.equal(entry.confidence, 'high');
  assert.deepEqual(entry.tags, ['atomcode', 'settings']);
  assert.equal(entry.schema_version, SCHEMA_VERSION.memory);
});

test('memory：全部缺失回落默认', () => {
  const entry = normalizeMemoryEntry(null);
  assert.ok(entry.id.length >= 32, '自动生成 id');
  assert.equal(entry.software, 'unknown');
  assert.equal(entry.project, 'default');
  assert.equal(entry.content, '');
  assert.equal(entry.confidence, 'medium');
  assert.deepEqual(entry.tags, []);
  assert.equal(entry.owner, OWNER.manual);
  assert.ok(!Number.isNaN(new Date(entry.time).getTime()));
});

test('memory：非法 confidence 回落 medium', () => {
  const entry = normalizeMemoryEntry({ confidence: 'sky-high' });
  assert.equal(entry.confidence, 'medium');
});

test('memory：非法 tags 过滤为空', () => {
  const entry = normalizeMemoryEntry({ tags: ['ok', 42, '', null] });
  assert.deepEqual(entry.tags, ['ok']);
});

test('memory：数字时间戳转 ISO', () => {
  const entry = normalizeMemoryEntry({ time: 1700000000000 });
  assert.equal(entry.time, new Date(1700000000000).toISOString());
});

test('memory：非对象输入（数组/字符串/null）按空处理', () => {
  assert.equal(normalizeMemoryEntry([1, 2]).software, 'unknown');
  assert.equal(normalizeMemoryEntry('x').project, 'default');
  assert.equal(normalizeMemoryEntry(undefined).confidence, 'medium');
});

test('memory：坏 id 回落自动生成', () => {
  const entry = normalizeMemoryEntry({ id: '' });
  assert.ok(entry.id.length >= 32);
});

test('memory：content 非字符串置空（绝不抛错）', () => {
  const entry = normalizeMemoryEntry({ content: { nested: true } });
  assert.equal(entry.content, '');
});

// ── MemoryPack（墨忆导出/墨枢随附的交换容器）────────────────────

test('pack：完整输入原样保留（条目逐条归一化）', () => {
  const pack = normalizeMemoryPack({
    version: SCHEMA_VERSION.memory,
    exportedAt: '2026-11-20T08:00:00Z',
    project: 'MoBridge',
    entries: [{ id: 'm1', software: 'workbuddy', project: 'MoBridge', content: '深链已注册', confidence: 'high' }],
  });
  assert.equal(pack.version, SCHEMA_VERSION.memory);
  assert.equal(pack.project, 'MoBridge');
  assert.equal(pack.entries.length, 1);
  assert.equal(pack.entries[0].id, 'm1');
  assert.equal(pack.entries[0].schema_version, SCHEMA_VERSION.memory);
});

test('pack：脏输入全回落（version/exportedAt/project/entries）', () => {
  const pack = normalizeMemoryPack({ version: -1, exportedAt: 'not-a-date', project: '  ', entries: 'nope' });
  assert.equal(pack.version, SCHEMA_VERSION.memory);
  assert.equal(pack.project, 'default');
  assert.deepEqual(pack.entries, []);
  assert.ok(!Number.isNaN(new Date(pack.exportedAt).getTime()));
});

test('pack：非对象输入按空处理', () => {
  const pack = normalizeMemoryPack('garbage');
  assert.equal(pack.project, 'default');
  assert.deepEqual(pack.entries, []);
});

test('pack：坏条目不拖垮整包（逐条回落不抛错）', () => {
  const pack = normalizeMemoryPack({ entries: [null, { content: '只有正文' }, 42] });
  assert.equal(pack.entries.length, 3);
  assert.ok(pack.entries[0].id.length >= 32);
  assert.equal(pack.entries[1].content, '只有正文');
});

test('pack：memoryPackToText 紧凑渲染（含正文/置信度/软件/日期）', () => {
  const pack = normalizeMemoryPack({
    project: 'MoBridge',
    exportedAt: '2026-11-20T08:30:00Z',
    entries: [{ id: 'm1', software: 'workbuddy', project: 'MoBridge', content: '授权模式在 settings.json', time: '2026-11-19T00:00:00Z', confidence: 'high' }],
  });
  const text = memoryPackToText(pack);
  assert.ok(text.includes('项目: MoBridge'));
  assert.ok(text.includes('1 条'));
  assert.ok(text.includes('[high] (workbuddy · 2026-11-19)'));
  assert.ok(text.includes('授权模式在 settings.json'));
  assert.ok(!text.includes('\n\n\n'), '无连续空行（紧凑）');
});

// ── SkillPack ──────────────────────────────────────────────────

test('skill：完整输入保留', () => {
  const pack = normalizeSkillPack({
    id: 'code-review', name: '代码审查', version: '1.2.0',
    description: 'Git 提交前的变更文件审核流程',
    targets: ['workbuddy', 'mofang'], sourceDir: 'G:\\14_skills\\code-review',
    checksum: 'abc123', owner: 'momemo', updated_at: '2026-11-19T00:00:00Z',
  });
  assert.equal(pack.name, '代码审查');
  assert.equal(pack.description, 'Git 提交前的变更文件审核流程');
  assert.deepEqual(pack.targets, ['workbuddy', 'mofang']);
  assert.equal(pack.checksum, 'abc123');
});

test('skill：缺失回落默认名与版本', () => {
  const pack = normalizeSkillPack({});
  assert.equal(pack.name, '未命名技能');
  assert.equal(pack.description, '');
  assert.equal(pack.version, '0.0.0');
  assert.deepEqual(pack.targets, []);
});

test('skill：非法 targets 过滤', () => {
  const pack = normalizeSkillPack({ targets: ['workbuddy', 7, ''] });
  assert.deepEqual(pack.targets, ['workbuddy']);
});

// ── CallEvent ──────────────────────────────────────────────────

test('event：完整成功事件', () => {
  const event = normalizeCallEvent({
    software: 'workbuddy', model: 'glm5.3-flash', upstream: 'atomcode',
    tokensIn: 120, tokensOut: 380, latencyMs: 2140, ok: true, time: '2026-11-19T00:00:00Z', source: 'bridge',
  });
  assert.equal(event.ok, true);
  assert.equal(event.category, null, '成功事件无失败分类');
  assert.equal(event.tokensIn, 120);
});

test('event：tokens 缺失记 null 不猜数', () => {
  const event = normalizeCallEvent({ software: 'workbuddy', ok: false });
  assert.equal(event.tokensIn, null);
  assert.equal(event.tokensOut, null);
  assert.equal(event.category, 'other', '失败事件无合法分类时落 other');
});

test('event：非法分类非法值过滤', () => {
  const event = normalizeCallEvent({ ok: false, category: 'destroyed', tokensIn: 'abc', latencyMs: Infinity });
  assert.equal(event.category, 'other');
  assert.equal(event.tokensIn, null);
  assert.equal(event.latencyMs, null);
});

test('event：snake_case 字段兼容', () => {
  const event = normalizeCallEvent({ tokens_in: 5, tokens_out: 6, latency_ms: 7, ok: true });
  assert.equal(event.tokensIn, 5);
  assert.equal(event.tokensOut, 6);
  assert.equal(event.latencyMs, 7);
});

// ── Graph ──────────────────────────────────────────────────────

test('graph：节点完整输入', () => {
  const node = normalizeGraphNode({ id: 'd1', kind: 'req', path: 'a.md', title: '需求', time: '2026-11-19T00:00:00Z' });
  assert.equal(node.kind, 'req');
});

test('graph：非法 kind 回落 doc', () => {
  const node = normalizeGraphNode({ kind: 'vapor' });
  assert.equal(node.kind, 'doc');
});

test('graph：边完整输入含 evidence', () => {
  const edge = normalizeGraphEdge({ from: 'd1', to: 'd2', kind: 'references', time: '2026-11-19T00:00:00Z', evidence: 'git:a1b2c3' });
  assert.equal(edge.kind, 'references');
  assert.equal(edge.evidence, 'git:a1b2c3');
});

test('graph：边非法 kind 回落 references', () => {
  const edge = normalizeGraphEdge({ from: 'x', to: 'y', kind: 'hates' });
  assert.equal(edge.kind, 'references');
  assert.equal(edge.evidence, null);
});
