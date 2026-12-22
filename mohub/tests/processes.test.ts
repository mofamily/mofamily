// V17 离线误判修复测试：tasklist 解析 + 进程探测（execFn stub，不依赖真进程表）。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTasklist, detectRunningProcesses } from '../src/service/processes.ts';

test('parseTasklist：CSV 输出提取关注进程（大小写不敏感）', () => {
  const stdout = [
    '"WorkBuddy.exe","19332","Console","1","159,624 K"',
    '"Qoder.exe","4312","Console","1","90,000 K"',
    '"electron.exe","999","Console","1","50,000 K"',
    '"chrome.exe","111","Console","1","100,000 K"',
    '',
  ].join('\n');
  const running = parseTasklist(stdout);
  assert.ok(running.has('workbuddy.exe'), 'WorkBuddy 在跑');
  assert.ok(running.has('qoder.exe'), 'Qoder 在跑');
  assert.equal(running.size, 2, '无关进程不进集合');
});

test('parseTasklist：空输出/无关注进程 → 空集合', () => {
  assert.equal(parseTasklist('').size, 0);
  assert.equal(parseTasklist('"notepad.exe","1","Console","1","1 K"\n').size, 0);
});

test('detectRunningProcesses：execFn 注入（假进程表）+ 失败静默空集', async () => {
  const fake: { stdout: string } = { stdout: '"MoForge.exe","7","Console","1","10 K"\n' };
  const running = await detectRunningProcesses(async () => fake);
  assert.ok(running.has('moforge.exe'), '墨坊候选进程名命中');
  const failed = await detectRunningProcesses(async () => { throw new Error('tasklist 挂了'); });
  assert.equal(failed.size, 0, '探测失败返回空集不误导判');
});
