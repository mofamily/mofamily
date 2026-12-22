// 派发引擎测试（stub host——Electron API 注入模式）：通道矩阵/剪贴板投放/看板落账。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  dispatchToWorkbuddy, appendBoard, readBoard, type DispatchHost,
} from '../src/service/dispatch-engine.ts';

/** 可编程 stub 宿主：记录全部调用。 */
function stubHost(opts: { deeplinkFail?: boolean } = {}): DispatchHost & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async openExternal(url) { if (opts.deeplinkFail) throw new Error('openExternal failed'); calls.push(`openExternal:${url}`); },
    async launchExe(exe) { calls.push(`launchExe:${exe}`); },
    writeClipboard(text) { calls.push(`clipboard:${text.length}chars`); },
    notify(title, body) { calls.push(`notify:${title}/${body}`); },
  };
}

const BASE = {
  instruction: '实现 approval_mode 设置页下拉',
  project: 'MoBridge',
  exePath: 'D:\\app\\AI\\WorkBuddy\\WorkBuddy.exe',
  deeplinkAvailable: true,
};

test('派发：深链可用 → 深链调起 + 剪贴板投放（delivered）', async () => {
  const host = stubHost();
  const result = await dispatchToWorkbuddy(BASE, host);
  assert.equal(result.channel, 'deeplink');
  assert.ok(host.calls.some(c => c.startsWith('openExternal:workbuddy://open')), '深链调起');
  assert.ok(host.calls.some(c => c.startsWith('clipboard:')), '剪贴板投放');
  assert.equal(host.calls.filter(c => c.startsWith('notify:')).length, 0, '深链成功无需通知');
});

test('派发：深链失败 → exe 兜底调起', async () => {
  const host = stubHost({ deeplinkFail: true });
  const result = await dispatchToWorkbuddy(BASE, host);
  assert.equal(result.channel, 'exe', '深链失败降级 exe');
  assert.ok(host.calls.some(c => c.startsWith('launchExe:')));
  assert.ok(host.calls.some(c => c.startsWith('clipboard:')));
});

test('派发：深链与 exe 均无 → 纯剪贴板 + 通知引导', async () => {
  const host = stubHost();
  const result = await dispatchToWorkbuddy({ ...BASE, exePath: null, deeplinkAvailable: false }, host);
  assert.equal(result.channel, 'clipboard');
  assert.ok(host.calls.some(c => c.startsWith('notify:')), '通知引导用户手动打开');
  assert.ok(host.calls.some(c => c.startsWith('clipboard:')));
});

test('派发：记忆包前缀注入指令', async () => {
  const host = stubHost();
  const result = await dispatchToWorkbuddy({ ...BASE, memoryPack: 'X 项目的背景' }, host);
  const clip = host.calls.find(c => c.startsWith('clipboard:'));
  assert.ok(clip, '剪贴板被写入');
  assert.ok(result.instruction.includes('【项目背景（来自墨忆）】'), '记忆包带标题前缀');
  assert.ok(result.instruction.includes('X 项目的背景'), '记忆包内容注入');
  assert.ok(result.instruction.includes('【任务】'), '原指令在任务区');
});

test('看板：落账 + 读取（倒序）', async () => {
  const file = path.join(os.tmpdir(), `mohub-board-${process.pid}.jsonl`);
  await appendBoard(file, { time: 't1', software: 'workbuddy', project: 'p', instruction: 'i1', channel: 'deeplink', state: 'delivered' });
  await appendBoard(file, { time: 't2', software: 'workbuddy', project: 'p', instruction: 'i2', channel: 'deeplink', state: 'delivered' });
  const board = await readBoard(file);
  assert.equal(board.length, 2);
  assert.equal(board[0].instruction, 'i2', '最新在前');
  assert.equal(board[1].instruction, 'i1');
});

test('看板：损坏行跳过 + 空文件返回空', async () => {
  const file = path.join(os.tmpdir(), `mohub-board-bad-${process.pid}.jsonl`);
  await fs.writeFile(file, 'not json\n{"ok":true}\n');
  const board = await readBoard(file);
  assert.equal(board.length, 1, '损坏行被跳过');
  assert.deepEqual(await readBoard(path.join(os.tmpdir(), `mohub-board-none-${process.pid}.jsonl`)), []);
});
