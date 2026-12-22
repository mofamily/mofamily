// M1 测试：分节算法 / 增量扫描四类变更 / kb-store 回环 / zg 输出解析（fixture 文本）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { splitMarkdownIntoChunks, splitTextIntoChunks, splitDocumentIntoChunks } from '../src/core/chunks.ts';
import { listFiles, diffScan, contentHash } from '../src/core/scanner.ts';
import { KbStore } from '../src/core/kb-store.ts';
import { parseZgOutput } from '../src/core/zg.ts';

// ── 分节算法 ──────────────────────────────────────────────────────

const SAMPLE = `---
title: 测试文档
---

引言段落。

# 一级标题

一级正文。

## 二级标题

二级正文。

## 二级标题

第二个同名 H2 正文。

\`\`\`bash
# 这不是标题（围栏内）
\`\`\`

# 另一个一级
`;

test('分节：标题层级切分 + 围栏内 # 不切 + frontmatter 剥离', () => {
  const chunks = splitMarkdownIntoChunks('docs/x/测试文档.md', SAMPLE);
  const sections = chunks.map(c => c.section);
  assert.ok(sections.includes('(intro)'), '引言独立分片');
  assert.ok(sections.some(s => s.startsWith('一级标题@')), '一级标题分片');
  const h2 = sections.filter(s => s.includes('二级标题'));
  assert.equal(h2.length, 2, '同名 H2 因同级序号成两个分片');
  const fenced = chunks.find(c => c.content.includes('# 这不是标题'));
  assert.ok(fenced, '围栏内容归属所在标题分片');
  assert.ok(!chunks.some(c => c.content.includes('title: 测试文档')), 'frontmatter 不入分片');
});

test('分节：同名 H2 的 id 不同（同级序号防撞）', () => {
  const chunks = splitMarkdownIntoChunks('docs/x/测试文档.md', SAMPLE);
  const h2 = chunks.filter(c => c.section.includes('二级标题'));
  assert.notEqual(h2[0].id, h2[1].id);
});

test('分节：无标题文件 = 单分片', () => {
  const chunks = splitMarkdownIntoChunks('docs/x/无标题.md', '只有一段正文内容。');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].section, '(top)');
});

// ── V19 专业化分片：字符片长/重叠/最小片长 + 按格式切分器矩阵 ──────────

test('分节：无标题长文按空行段落组片（字符预算 + 行号回溯）', () => {
  const paragraphs = Array.from({ length: 12 }, (_, i) => `第${i}段${'正文内容'.repeat(6)}`).join('\n\n');
  const chunks = splitMarkdownIntoChunks('docs/x/长文.md', paragraphs, { maxChunkChars: 200 });
  assert.ok(chunks.length > 1, `段落组片生效，实际 ${chunks.length} 片`);
  assert.ok(chunks.every(c => c.section.startsWith('(body)@')), 'section = (body)@序号');
  assert.equal(chunks[0].line_start, 1, '行号回溯原文');
  const lines = paragraphs.split('\n');
  assert.ok(lines.slice(chunks[0].line_start - 1, chunks[0].line_end).join('\n').includes('第0段'), '行区间覆盖首段');
});

test('分节：单段超限 → 固定字符+重叠降级切（相邻片重叠）', () => {
  const oneBlock = Array.from({ length: 30 }, (_, i) => `行${i + 1}内容xx`).join('\n'); // 无空行 ~250 字符
  const chunks = splitTextIntoChunks('data/a.txt', oneBlock, { maxChunkChars: 100, overlapChars: 20, minChunkChars: 0 });
  assert.ok(chunks.length >= 2, '超长块按字符切多片');
  assert.equal(chunks[0].line_start, 1);
  assert.ok(chunks[1].line_start <= chunks[0].line_end, '相邻片有重叠（边界语义不丢）');
  const again = splitTextIntoChunks('data/a.txt', oneBlock, { maxChunkChars: 100, overlapChars: 20, minChunkChars: 0 });
  assert.deepEqual(chunks.map(c => c.id), again.map(c => c.id), '确定性切分（同输入同 id，零幻觉）');
});

test('分节：最小片长并入（孤立短段并入前片）', () => {
  const p1 = `第一段${'甲'.repeat(192)}`;   // 195 字符：+短段超预算 → 独立成组
  const p3 = `第三段${'乙'.repeat(197)}`;   // 200 字符：短段+它也超预算 → 短段独立成组后被并入
  const txt = [p1, 'short', p3].join('\n\n');
  const chunks = splitTextIntoChunks('notes/a.txt', txt, { maxChunkChars: 200, overlapChars: 0, minChunkChars: 10 });
  assert.equal(chunks.length, 2, `三段切成两片（短段并入前片），实际 ${chunks.length}`);
  assert.ok(!chunks.some(c => c.content.trim() === 'short'), '孤立短段不再是独立分片');
});

test('分节：txt 纯文本走段落降级（多格式入口）', () => {
  const txt = '第一段。\n\n第二段。\n\n第三段。';
  const chunks = splitTextIntoChunks('notes/笔记.txt', txt, {});
  assert.equal(chunks.length, 1, '三段合并到一（未超最大片长）');
  assert.equal(chunks[0].section, '(top)');
  assert.ok(chunks[0].content.includes('第一段') && chunks[0].content.includes('第三段'));
});

test('分节：headingLevel 限制切分级别（更深级标题并入上级）', () => {
  const md = '# 一级\n\n上正文。\n\n### 三级标题\n\n三级正文。';
  const full = splitMarkdownIntoChunks('docs/x.md', md, { headingLevel: 6 });
  const limited = splitMarkdownIntoChunks('docs/x.md', md, { headingLevel: 1 });
  assert.ok(full.length >= 2, '默认全级别：一级+三级都切');
  assert.equal(limited.length, 1, 'headingLevel=1：三级标题并入一级分片');
  assert.ok(limited[0].content.includes('三级正文'), '三级内容保留');
});

test('分节：统一入口按格式分发——代码文件按顶层定义块切', () => {
  const code = [
    'import fs from "node:fs";',
    '', '',
    'function alpha() {', '', '  return 1;', '', '}', '', '',
    'class Beta {', '', '  run() {}', '}', '', '',
    'function gamma() {', '', '  return 3;', '}',
  ].join('\n');
  const chunks = splitDocumentIntoChunks('src/a.ts', code, '.ts', { minChunkChars: 0 });
  assert.equal(chunks.length, 4, '头部/alpha/Beta/gamma 各一片');
  assert.ok(chunks[1].content.includes('alpha'));
  assert.ok(chunks[2].content.includes('Beta'));
  assert.ok(chunks[3].content.includes('gamma'));
});

test('分节：统一入口按格式分发——json 按顶层 key 结构切', () => {
  const json = JSON.stringify({ name: 'a', config: { x: 1 }, list: [1, 2] }, null, 2);
  const chunks = splitDocumentIntoChunks('cfg/a.json', json, '.json', { minChunkChars: 0 });
  assert.ok(chunks.length >= 3, '顶层 key 各一片');
  assert.ok(chunks.some(c => c.content.includes('"name"')));
  assert.ok(chunks.some(c => c.content.includes('"config"')));
});

// ── 增量扫描（四类变更）────────────────────────────────────────────

async function fixtureRoot(): Promise<string> {
  const root = path.join(os.tmpdir(), `mokb-m1-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(path.join(root, 'workbuddy'), { recursive: true });
  await fs.mkdir(path.join(root, '.zvec-grep'), { recursive: true });
  await fs.writeFile(path.join(root, 'workbuddy', 'a.md'), 'A 内容 v1');
  await fs.writeFile(path.join(root, 'workbuddy', 'b.md'), 'B 内容');
  await fs.writeFile(path.join(root, '.zvec-grep', 'index.bin'), '应被忽略');
  return root;
}

test('扫描：忽略规则生效（.zvec-grep/node_modules 不进清单）', async () => {
  const root = await fixtureRoot();
  const files = await listFiles(root);
  assert.deepEqual(files.map(f => f.path).sort(), ['workbuddy/a.md', 'workbuddy/b.md']);
});

test('扫描：增/改/未变/删 四类变更', async () => {
  const root = await fixtureRoot();
  const first = await listFiles(root);
  const prev = new Map(first.map(f => [f.path, f.hash]));

  // 第二次：a.md 修改、新增 c.md、删除 b.md
  await fs.writeFile(path.join(root, 'workbuddy', 'a.md'), 'A 内容 v2');
  await fs.writeFile(path.join(root, 'workbuddy', 'c.md'), 'C 内容');
  await fs.rm(path.join(root, 'workbuddy', 'b.md'));
  const second = await listFiles(root);
  const result = diffScan(second, prev);

  assert.deepEqual(result.added.map(f => f.path), ['workbuddy/c.md']);
  assert.deepEqual(result.modified.map(f => f.path), ['workbuddy/a.md']);
  assert.deepEqual(result.removed.map(f => f.path), ['workbuddy/b.md']);
  assert.equal(result.unchangedCount, 0);
  assert.equal(result.modified[0].hash, contentHash('A 内容 v2'));
});

test('扫描：二次扫描 0 变更（unchanged 不重算）', async () => {
  const root = await fixtureRoot();
  const first = await listFiles(root);
  const prev = new Map(first.map(f => [f.path, f.hash]));
  const second = await listFiles(root);
  const result = diffScan(second, prev);
  assert.equal(result.unchangedCount, 2);
  assert.equal(result.added.length + result.modified.length + result.removed.length, 0);
});

// ── kb-store ──────────────────────────────────────────────────────

test('kb-store：分片落库 + 按文档取回 + 项目推导', async () => {
  const base = path.join(os.tmpdir(), `mokb-m1-store-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const store = await KbStore.open(path.join(base, 'kb.db'));
  const drafts = splitMarkdownIntoChunks('momemo/dev/开发文档.md', SAMPLE);
  await store.replaceDocChunks('momemo/dev/开发文档.md', drafts, contentHash(SAMPLE));
  const rows = store.chunksOfDoc('momemo/dev/开发文档.md');
  assert.equal(rows.length, drafts.length);
  assert.ok(rows.every(r => r.project === 'momemo'), '项目 = 第一级目录');
  assert.ok(rows.every(r => r.hash === contentHash(SAMPLE) && r.updated_at), 'hash/时间落库');
  // 持久化回环
  await store.close();
  const reopened = await KbStore.open(path.join(base, 'kb.db'));
  assert.equal(reopened.chunksOfDoc('momemo/dev/开发文档.md').length, drafts.length, '重启恢复');
  reopened.close();
});

test('kb-store：文档重写整批替换（旧分片不残留）', async () => {
  const store = await KbStore.open();
  await store.replaceDocChunks('docs/x.md', splitMarkdownIntoChunks('docs/x.md', '# 旧\n\n旧内容'), 'h1');
  await store.replaceDocChunks('docs/x.md', splitMarkdownIntoChunks('docs/x.md', '# 新标题\n\n新内容'), 'h2');
  const rows = store.chunksOfDoc('docs/x.md');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].content.includes('新标题'));
  assert.ok(!rows.some(r => r.content.includes('旧内容')));
  const stats = store.stats();
  assert.equal(stats.docs, 1);
});

// ── zg 输出解析（V1 锁定的文本结构）────────────────────────────────

const ZG_SAMPLE = `#1 momemo\\dev\\开发文档.md:41-44
heading: M3 导出与墨枢联调
heading_level: 3
scope: 墨忆 MoMemo 开发文档::二、任务拆解（WBS）
  41: ### M3 导出与墨枢联调
  42: 
  43: - [x] T3.1 记忆包导出：勾选条目

#2 family\\design\\蓝图.md:36-38
heading: 构想 2：墨忆 MoMemo
heading_level: 3
scope: 蓝图::二、构想
  36: ### 构想 2：墨忆 MoMemo —— 记忆总线
  37: 
  38: **形态：按重量形态设计**
`;

test('zg 解析：命中块 → 结构化数据（路径/行号/标题/scope/预览）', () => {
  const hits = parseZgOutput(ZG_SAMPLE);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].doc_path, 'momemo/dev/开发文档.md');
  assert.equal(hits[0].line_start, 41);
  assert.equal(hits[0].line_end, 44);
  assert.equal(hits[0].heading, 'M3 导出与墨枢联调');
  assert.equal(hits[0].heading_level, 3);
  assert.ok(hits[0].scope.includes('任务拆解'));
  assert.ok(hits[0].preview.includes('T3.1 记忆包导出'), '预览 = 最后一条非空内容行');
});

test('zg 解析：空输出/坏块容错（返回空数组不抛错）', () => {
  assert.deepEqual(parseZgOutput(''), []);
  assert.deepEqual(parseZgOutput('乱七八糟没有块头'), []);
});

test('分片标识稳定：前面插入不同标题的章节，后面分片 id 不变；插入同名章节只让同路径重复项顺延', () => {
  const doc = (extra: string[]) => ['# 指南', '正文一', '', ...extra, '## 安装', '安装步骤', '', '## 配置', '配置说明', '', '## 配置', '配置说明二'].join('\n');
  const before = splitMarkdownIntoChunks('docs/x/稳定.md', doc([]));
  const idOf = (chunks: ReturnType<typeof splitMarkdownIntoChunks>, section: string) => chunks.find(c => c.section === section)?.id;
  assert.ok(idOf(before, '指南::安装@1') && idOf(before, '指南::配置@1') && idOf(before, '指南::配置@2'), 'section 是完整标题链');

  // 在前面插入一个"不同标题"的章节：后面所有分片的 id 必须原样保留（旧实现含全局标题下标，会全部漂移）
  const afterOther = splitMarkdownIntoChunks('docs/x/稳定.md', doc(['## 新章节', '新内容', '']));
  for (const section of ['指南::安装@1', '指南::配置@1', '指南::配置@2']) {
    assert.equal(idOf(afterOther, section), idOf(before, section), `${section} 的 id 不随前面插入其它章节而变`);
  }

  // 在前面插入一个"同名"章节：同路径重复项顺延（@1/@2 → @2/@3），这是内容本身的歧义，可接受
  const afterSame = splitMarkdownIntoChunks('docs/x/稳定.md', doc(['## 配置', '更早的配置', '']));
  assert.equal(afterSame.filter(c => c.section.startsWith('指南::配置@')).length, 3, '同名章节各自成片');
  assert.equal(idOf(afterSame, '指南::安装@1'), idOf(before, '指南::安装@1'), '不同路径的分片仍不受影响');
  assert.notEqual(idOf(afterSame, '指南::配置@2'), idOf(before, '指南::配置@1'), '顺延后的同名项是新的身份');
});
