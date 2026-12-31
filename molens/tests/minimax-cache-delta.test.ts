// MiniMax / AutoClaw 缓存口径回归（2026-12-28 初版，2026-12-30 校正）
// 背景：两者 usage 结构同构但 cacheRead 语义**不同**（2026-12-30 实测）：
//   · MiniMax：per-call（每行就是本次调用的真实缓存读）⇒ 必须**原始求和**；
//   · AutoClaw：run 内累计值 ⇒ 必须**差分**（累计值变小按新一轮从 0 起算）。
// 这里锁定两套口径各自的行为，以及「增量读（游标切在中间）」的基线处理。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { minimaxAdapter } from '../src/core/sources/adapters/minimax.ts';
import { autoclawAdapter } from '../src/core/sources/adapters/autoclaw.ts';
import { lastCumulativeCacheReadBefore } from '../src/core/sources/adapters/cumulative-cache.ts';
import { billableInputOf, inputWithCacheOf } from '../src/core/cache-policy.ts';

function usageLine(input: number, output: number, cacheRead: number, ts: number, id: string): string {
  return JSON.stringify({
    type: 'messages', provider: 'minimax', model: 'MiniMax-M3.1-Flash',
    message: { role: 'assistant', content: 'x', usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output } },
    message_id: id, timestamp: ts,
  });
}

async function fixture(lines: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-minimax-test-'));
  const sessions = path.join(dir, '.minimax', 'v2', 'sessions', '2026', '12', '28', 'sess-1');
  await fs.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, 'messages.jsonl');
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');
  const env = { ...process.env, MOLENS_HOME: dir };
  return { dir, env, file, stateFile: path.join(dir, 'minimax-state.json') };
}

test('MiniMax：cacheRead 是 per-call（每行真实值）⇒ 原样求和，不做差分', async t => {
  const lines = [
    usageLine(14334, 160, 128, 1798447722595, 'm1'),
    usageLine(249, 155, 14592, 1798447725645, 'm2'),
    usageLine(1821, 180, 14976, 1798447729363, 'm3'),
  ];
  const fx = await fixture(lines);
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));

  const res = await minimaxAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 3);
  const cacheReads = res.events.map(e => e.tokensCacheRead ?? 0);
  // per-call：每行原样入账（不是相邻累计值之差）
  assert.deepEqual(cacheReads, [128, 14592, 14976], '缓存读必须是每行的原始值');
  const sumCache = cacheReads.reduce((s, v) => s + v, 0);
  assert.equal(sumCache, 128 + 14592 + 14976, '整段会话的缓存读合计 = 各行原始值之和');
  // input 是每次调用的新鲜输入（不含缓存）⇒ 可计费输入不应被缓存吃掉
  const billable = billableInputOf('minimax', 249, 14592, 0);
  assert.equal(billable, 249, 'MiniMax 的可计费输入 = tokens_in（缓存另计），不能被缓存扣成 0');
  assert.equal(inputWithCacheOf('minimax', 249, 14592, 0), 249 + 14592, '含缓存输入 = 输入 + 缓存读');
});

test('MiniMax：游标切在两条用量之间时，第二条按原始值入账（不需要回扫基线）', async t => {
  const lines = [
    usageLine(100, 10, 1000, 1798447722595, 'm1'),
    usageLine(200, 20, 5000, 1798447725645, 'm2'),
  ];
  const fx = await fixture(lines);
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));

  // 先读一次（两条都产出）
  const first = await minimaxAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(first.emitted, 2);
  // 把游标退回到第一条之后 ⇒ 只读第二条
  const raw = await fs.readFile(fx.file, 'utf8');
  const firstLineBytes = Buffer.byteLength(raw.split('\n')[0] + '\n', 'utf8');
  await fs.writeFile(fx.stateFile, JSON.stringify({ version: 2, files: { [fx.file]: firstLineBytes } }), 'utf8');

  const second = await minimaxAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(second.emitted, 1);
  assert.equal(second.events[0].tokensCacheRead, 5000, 'per-call 口径下直接取原始值（不做差分）');
});

test('MiniMax：回扫工具能读出最后一条累计 cacheRead', () => {
  const bytes = Buffer.from(
    usageLine(1, 1, 777, 1798447722595, 'x') + '\n' + usageLine(2, 2, 999, 1798447725645, 'y') + '\n', 'utf8');
  assert.equal(lastCumulativeCacheReadBefore(bytes, bytes.length), 999);
  assert.equal(lastCumulativeCacheReadBefore(bytes, 10), null);
});

test('AutoClaw：同样是累计 cacheRead ⇒ 同样换算成增量，且口径为「输入不含缓存」', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-autoclaw-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessions = path.join(dir, '.openclaw-autoclaw', 'agents', 'a1', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const line = (input: number, output: number, cacheRead: number, id: string) => JSON.stringify({
    id, sessionId: 's-1', timestamp: 1798447722595,
    message: { role: 'assistant', model: 'glm-5', usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead } },
  });
  await fs.writeFile(path.join(sessions, 'a.jsonl'),
    [line(5288, 26, 12032, 'r1'), line(4879, 107, 12511, 'r2')].join('\n') + '\n', 'utf8');

  // MOLENS_APPDATA / LOCALAPPDATA 也指到临时目录：官方版 AutoClaw 的落盘在 AppData 下，不隔离会把本机真实数据读进来
  const env = { ...process.env, MOLENS_HOME: dir, MOLENS_APPDATA: path.join(dir, 'no-appdata'), LOCALAPPDATA: path.join(dir, 'no-local') };
  const res = await autoclawAdapter.read({ stateFile: path.join(dir, 'autoclaw-state.json'), env });
  assert.equal(res.emitted, 2);
  assert.deepEqual(res.events.map(e => e.tokensCacheRead ?? 0), [12032, 12511 - 12032], '缓存读必须是相邻累计值之差');
  // 实测算术：total = input + output + cacheRead ⇒ input 不含缓存 ⇒ 可计费输入 = input
  assert.equal(billableInputOf('autoclaw', 4879, 479, 0), 4879, 'AutoClaw 的可计费输入 = tokens_in（缓存另计）');
  assert.equal(inputWithCacheOf('autoclaw', 4879, 479, 0), 4879 + 479, '含缓存输入 = 输入 + 缓存读');
});
