// 图片文字识别的接入：识别结果的解析、重复图片的判断、网页正文附上图片文字（不调用真实的识别工具）。

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { extractWebPage } from '../src/core/extract.ts';
import { acceptedText, imageTextCovered, parseOcrOutput, type OcrPageResult } from '../src/core/ocr.ts';

const FULL = ['AI Agent', '的完整架构', '用户目标（User Goal）', '1. Planner（规划）', '2. Reasoning（推理）', 'Agent 核心循环', '6. Reflection（反思）', 'Final Answer'].join('\n');
const PAGE = `<html><head><title>架构图说明</title></head><body><article><p>这是一幅很完整的 AI Agent 的架构图，适合 AI 应用开发人员，比如 Agent 的开发、MCP 程序的开发。下面列出图里的几个部分，方便对照。</p>
<img data-src="https://img.example.com/crop.png" /><img data-src="https://img.example.com/full.png" /><img src="https://img.example.com/full-copy.png" /><img src="https://img.example.com/emoji.gif" /><img src="https://img.example.com/other.png" />
<p>这里最容易混淆的是 Tool 工具和 Function 调用，Tool 是暴露在外部供 Agent 调用的，Function 是真正执行的一段代码函数。</p></article></body></html>`;

function fetchImpl(): typeof fetch {
  return (async (url: string | URL) => {
    const target = String(url);
    if (/^https:\/\/img\.example\.com\//.test(target)) return new Response(new Uint8Array([137, 80]), { headers: { 'content-type': 'image/png' } });
    return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
}

test('图片文字：解析识别工具的输出（含重复标记与单张失败）', () => {
  const parsed = parseOcrOutput('日志一行\n[{"file":"a.png","lines":[{"text":"第一行","score":0.99},{"text":"  ","score":0.9}],"error":null,"duplicate_of":null},{"file":"b.png","lines":[],"error":null,"duplicate_of":"a.png"},{"file":"c.png","lines":[],"error":"超出本次识别的时间预算，这张图没有识别"}]\n');
  assert.ok(parsed);
  assert.deepEqual(parsed.map(item => [item.file, item.lines.length, item.duplicateOf, item.error]), [
    ['a.png', 1, null, null],
    ['b.png', 0, 'a.png', null],
    ['c.png', 0, null, '超出本次识别的时间预算，这张图没有识别'],
  ]);
  assert.equal(parseOcrOutput('没有 JSON 的输出'), null);
  assert.equal(acceptedText({ file: 'a.png', lines: [{ text: '可信', score: 0.9 }, { text: '不可信', score: 0.5 }], error: null, duplicateOf: null }), '可信');
});

test('图片文字：一张图的文字已被另一张包含时判定为重复（允许识别错字），内容不同的不算', () => {
  const crop = FULL.split('\n').slice(0, 4).join('\n').replace('AI Agent', 'Al Agent');
  assert.equal(imageTextCovered(crop, FULL), true, '局部切图：文字都在完整图里，个别字识别得不一样也算');
  assert.equal(imageTextCovered(FULL, FULL), true, '缩小版：文字与完整图相同');
  assert.equal(imageTextCovered(crop, FULL.split('\n').slice(4).join('\n')), false, '另一张图里没有这些文字');
  assert.equal(imageTextCovered('用户目标\nPlanner', '用户目标\nPlanner\nReasoning\nMemory'), true, '短行也能对应');
  assert.equal(imageTextCovered('短期记忆\n工作记忆\n调用反馈\n交互展示', FULL), false, '内容不同：不能因为个别字相同就当成重复');
  assert.equal(imageTextCovered('', FULL), false);
});

test('网页：正文后附上图片里的文字；重复的图不重复附上，并按页面顺序排列，说明里如实写明', async () => {
  const seen: string[] = [];
  const ocr = async (files: string[]): Promise<OcrPageResult[]> => files.map(file => {
    seen.push(path.basename(file));
    const name = path.basename(file);
    if (name === 'image-1.png') return { file, lines: FULL.split('\n').slice(0, 4).map(text => ({ text: text.replace('AI Agent', 'Al Agent'), score: 0.98 })), error: null, duplicateOf: null };
    if (name === 'image-4.png') return { file, lines: [], error: '超出本次识别的时间预算，这张图没有识别', duplicateOf: null };
    // 表情动图不算正文图片；image-3 与 image-2 是同一张图，识别工具只识别一次。
    const lines = name === 'image-3.png' ? [] : FULL.split('\n').map(text => ({ text, score: 0.98 }));
    return { file, lines, error: null, duplicateOf: name === 'image-3.png' ? 'image-2.png' : null };
  });
  const result = await extractWebPage('https://example.com/post', undefined, fetchImpl(), ocr);
  assert.deepEqual(seen, ['image-1.png', 'image-2.png', 'image-3.png', 'image-4.png'], '表情动图被跳过，其余图片都交给识别');
  assert.deepEqual(result.segments.slice(0, 1).map(segment => segment.anchor), ['段落#1']);
  assert.deepEqual(result.segments.slice(1).map(segment => segment.anchor), ['图片#2'], '局部切图（图片#1）的文字已包含在完整图里，同一张图的副本（图片#3）没有重复识别，都只留完整图');
  assert.equal(result.segments[1].text, FULL, '保留的是完整图上识别出的文字，原样给出');
  assert.match(result.note ?? '', /其中 1 张识别出文字/);
  assert.match(result.note ?? '', /另有 1 张的文字已包含在这些图里，不重复附上/);
  assert.match(result.note ?? '', /1 张没有识别完（超出本次识别的时间预算，这张图没有识别）/);
  assert.match(result.note ?? '', /来自|文字识别/);
});

test('网页：没有识别工具时文字部分照常返回，并如实说明图片里的文字没有读到', async () => {
  const result = await extractWebPage('https://example.com/post', undefined, fetchImpl());
  assert.ok(result.segments.length >= 1, '文字部分照常返回');
  assert.match(result.note ?? '', /墨渠读不到图片里的文字/);
});
