// 2026-12-12 核心流程复核后的回归测试：子进程输出解码、同内容知识点不被覆盖。
// 不联网、不碰真实数据目录：数据库开在临时目录里（写前断言）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../src/core/tools.ts';
import { ChannelStore } from '../src/core/store.ts';

test('runProcess：子进程输出里的中文跨块时不会被拆成替换符', async () => {
  // 18 万字节，远大于管道一次给的块——逐块解码时刚好跨块的多字节字符会坏掉。
  // 文本在子进程里生成：60 万字符当参数传会超出 Windows 命令行长度上限。
  const text = '中'.repeat(60_000);
  const out = await runProcess(process.execPath, ['-e', `process.stdout.write('${'中'}'.repeat(60000))`], { timeoutMs: 20_000 });
  assert.equal(out.length, text.length);
  assert.equal(out.includes('\uFFFD'), false, '输出里不应出现替换符');
});

test('知识点：同内容、不同锚点的两条不会被合并成一条', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-points-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'channel.db');
  assert.ok(dbPath.startsWith(os.tmpdir()), '数据库必须开在临时目录里');
  const store = await ChannelStore.open(dbPath);
  t.after(() => store.close());
  await store.createTask({ id: 'p1', sourceType: 'doc', site: 'local', url: 'a.md', title: 'a' });
  await store.saveAnalysis('p1', 'useful', {
    verdict: 'useful', reason: 'r', official: [], model: 'm',
    points: [{ content: '同一条', anchor: '段落#1' }, { content: '别的', anchor: '段落#2' }, { content: '同一条', anchor: '段落#5' }],
  }, 1);
  const points = store.pointsOf('p1');
  assert.equal(points.length, 3, '模型给了 3 条，决策门上就该是 3 条');
  assert.equal(new Set(points.map(point => point.id)).size, 3);
  assert.deepEqual(points.map(point => point.anchor), ['段落#1', '段落#2', '段落#5']);
  await store.decide('p1', 'approved', 'useful', [{ content: '同一条', anchor: '段落#1' }, { content: '同一条', anchor: '段落#5' }]);
  assert.equal(store.pointsOf('p1').length, 2);
});

test('等在决策门的任务不会被后来接入的任务挤出任务清单', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochannel-gating-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'channel.db');
  assert.ok(dbPath.startsWith(os.tmpdir()), '数据库必须开在临时目录里');
  const store = await ChannelStore.open(dbPath);
  t.after(() => store.close());
  await store.createTask({ id: 'g0', sourceType: 'webpage', site: 'generic', url: 'https://example.com/0', title: '等在决策门' });
  await store.saveAnalysis('g0', 'useful', { verdict: 'useful', reason: 'r', points: [], official: [], model: 'm' }, 1);
  // 任务 id 带时间戳、创建时间各不相同：后来又接入 25 条（队列停在决策门，它们都在排队）
  for (let index = 1; index <= 25; index++) {
    await new Promise(resolve => setTimeout(resolve, 2));
    await store.createTask({ id: `q${index}`, sourceType: 'webpage', site: 'generic', url: `https://example.com/${index}`, title: `排队 ${index}` });
  }
  assert.equal(store.recentTasks(20).some(task => task.id === 'g0'), false, '已经被挤出最近 20 条');
  assert.deepEqual(store.gatingTasks().map(task => task.id), ['g0']);
  // 与主进程快照同样的并回规则：并回后它是唯一处于「进行中」状态的任务，界面会选中它。
  const tasks = [...store.recentTasks(20)];
  for (const waiting of store.gatingTasks()) if (!tasks.some(task => task.id === waiting.id)) tasks.push(waiting);
  const activeStatuses = ['extracting', 'analyzing', 'gating', 'verifying', 'refining', 'generating'];
  assert.equal((tasks.find(task => activeStatuses.includes(task.status)) ?? tasks[0])?.id, 'g0');
});
