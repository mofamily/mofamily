// 架构守卫（2026-12-12 用户纠偏）：《墨家族生态扩展蓝图》里墨桥是「模型接入通路」，接出方是各个 agent
// （WorkBuddy、DSH、墨坊、Qoder…）。墨渠对接的是 agent，不是墨桥——墨渠的代码里不许再直接调墨桥的模型口，
// 也不许再出现「墨桥兜底」这类说法。此前 runner.ts 里「墨坊没走通就回落墨桥」就是这样混进来的。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFailure } from '../src/core/failure.ts';
import { SKILLS } from '../src/core/skills/registry.ts';
import { agentReady } from '../src/core/skills/runner.ts';
import { chatOk, healthOk, isPath, registerFakeMofang } from './support/fake-mofang.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function sources(dir: string): Promise<Array<{ file: string; text: string }>> {
  const out: Array<{ file: string; text: string }> = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await sources(full));
    else if (/\.(ts|vue)$/.test(entry.name)) out.push({ file: path.relative(ROOT, full).replace(/\\/g, '/'), text: await fs.readFile(full, 'utf8') });
  }
  return out;
}

test('墨渠不再直接对接墨桥：源码里没有对墨桥模型口的调用，也没有「墨桥兜底」的说法', async () => {
  const files = [
    ...await sources(path.join(ROOT, 'src', 'core')),
    ...await sources(path.join(ROOT, 'src', 'main')),
    ...await sources(path.join(ROOT, 'src', 'preload')),
    ...await sources(path.join(ROOT, 'src', 'renderer')),
  ];
  // 说明：call-log.ts / store.ts 里保留的 'mobridge' 只为旧库里的历史记录服务（旧记录要能照常显示），不在禁止之列。
  const banned = /familyApi\.mobridge|FAMILY_API\.mobridge|mobridge\.chat|id: 'mobridge'|墨桥兜底|墨桥优先|回落墨桥|经墨桥/;
  const offenders = files.flatMap(({ file, text }) => text.split('\n').map((line, index) => ({ where: `${file}:${index + 1}`, line })))
    .filter(({ line }) => banned.test(line));
  assert.deepEqual(offenders, [], '墨渠对接的是 agent（墨坊），不直接调墨桥');
});

test('技能声明的工具只有 agent 通道（mofang.chat）', () => {
  for (const skill of Object.values(SKILLS)) {
    assert.ok(skill.tools.includes('mofang.chat'), `${skill.id} 应声明 mofang.chat`);
    assert.ok(!skill.tools.some(tool => /mobridge/.test(tool)), `${skill.id} 不应再声明墨桥`);
  }
});

test('失败提示说的是墨坊：未运行 / 超时 / 出错三种，都给出「重新甄别」这条路，不提墨桥', () => {
  const offline = describeFailure('墨坊没有回应（registry 中没有 mofang 的活跃端点（对方可能未运行））');
  assert.equal(offline.code, 'E-MOFANG-OFFLINE');
  assert.match(offline.summary, /墨坊未运行/);
  assert.match(offline.advice, /重新甄别/);
  assert.doesNotMatch(`${offline.summary}${offline.advice}`, /墨桥/);
  assert.equal(describeFailure('墨坊没有回应（The operation was aborted due to timeout）').code, 'E-MOFANG-TIMEOUT');
  assert.equal(describeFailure('墨坊没有回应（HTTP 500：模型不可用）').code, 'E-MOFANG-ERROR');
});

test('agent 是否在线看的是墨坊（不是墨桥）：未运行、在线、无回应三种结果', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-agent-docking-'));
  const env = { ...process.env, APPDATA: dir, USERPROFILE: dir, LOCALAPPDATA: dir };
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const offline = await agentReady(env, undefined, (async () => { throw new Error('未登记时不应发出请求'); }) as typeof fetch);
  assert.deepEqual(offline, { ok: false, message: '墨坊未运行' });
  const unregisterMofang = await registerFakeMofang(env, dir);
  t.after(unregisterMofang);
  const seen: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    seen.push(new URL(String(url)).pathname);
    return isPath(String(url), '/family/health') ? healthOk() : chatOk('');
  }) as typeof fetch;
  assert.deepEqual(await agentReady(env, undefined, fetchImpl), { ok: true, message: '墨坊在线' });
  assert.deepEqual(seen, ['/family/health'], '只探健康端点，不碰任何模型口');
  const broken = await agentReady(env, undefined, (async () => new Response('down', { status: 503 })) as typeof fetch);
  assert.equal(broken.ok, false);
  assert.match(broken.message, /墨坊无响应/);
});
