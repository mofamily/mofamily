// 千问客户端（qwen-agent thread-events.jsonl）用量适配器测试（2026-12-30 新增）
// 覆盖：usage 项字段映射（input 不含缓存读的 EXCLUSIVE 口径）、非用量/零用量行跳过、游标增量、
// 跨机器路径发现（按 LOCALAPPDATA / MOLENS_QIANWEN_DIR）、与千问 CLI 拆分后的注册表与缓存口径。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { qianwenAdapter, qianwenEventFromRow, discoverQianwenAgentRoots } from '../src/core/sources/adapters/qianwen.ts';
import { writeCursorState } from '../src/core/sources/adapters/state.ts';
import { cachePolicyOf, inputWithCacheOf, billableInputOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';
import { sourceLabel } from '../src/core/source-labels.ts';

const THREAD = 'e9d38299-c9f8-4552-a8d5-eab692fd8830';

function usageEvent(seq: number, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const ts = `2026-08-10T07:3${seq}:00.000Z`;
  return JSON.stringify({
    schemaVersion: 1, eventId: `evt-${seq}`, timestamp: ts, threadId: THREAD, seq,
    type: 'canonical_item', turnId: 'turn-1',
    payload: {
      item: {
        kind: 'usage', id: `p2:t${seq}::usage-0`, createdAt: ts, finishedAt: ts,
        usageSource: 'provider', model: 'qwen3.8-max', usage,
        stopReason: 'tool_use', reqId: `req-${seq}`, llmId: `llm-${seq}`,
      },
    },
    ...extra,
  });
}

function nonUsageEvent(seq: number, kind: string) {
  return JSON.stringify({
    schemaVersion: 1, eventId: `evt-${seq}`, timestamp: '2026-08-10T07:30:00.000Z', threadId: THREAD, seq,
    type: 'canonical_item', turnId: 'turn-1', payload: { item: { kind, id: `p2:t${seq}::${kind}-0` } },
  });
}

test('千问客户端：usage 项精确映射（input 不含缓存读，EXCLUSIVE 口径）', () => {
  const row = JSON.parse(usageEvent(0, {
    input_tokens: 1024, output_tokens: 1483, cache_read_input_tokens: 33792,
    context_usage_percent: 0, raw_context_usage_percent: 4,
  })) as Record<string, unknown>;
  const e = qianwenEventFromRow(row);
  assert.ok(e, 'usage 项应产出事件');
  assert.equal(e.software, 'qianwen');
  assert.equal(e.source, 'qianwen');
  assert.equal(e.upstream, 'qianwen');
  assert.equal(e.model, 'qwen3.8-max');
  assert.equal(e.tokensIn, 1024, 'input_tokens 原样记（不含 cache_read）');
  assert.equal(e.tokensOut, 1483);
  assert.equal(e.tokensCacheRead, 33792);
  assert.equal(e.tokensCacheWrite, null);
  assert.equal(e.tokensReasoning, null);
  assert.equal(e.sessionId, THREAD);
  assert.equal(e.time, '2026-08-10T07:30:00.000Z');
  assert.equal(e.dedupeKey, `qianwen:${THREAD}:p2:t0::usage-0`);
  assert.equal(e.stableKey, `qianwen:${THREAD}:p2:t0::usage-0`);

  // 非用量事件 / 零 token usage 项不造事件
  assert.equal(qianwenEventFromRow(JSON.parse(nonUsageEvent(1, 'message')) as Record<string, unknown>), null);
  assert.equal(qianwenEventFromRow({ type: 'turn_started', payload: {} } as Record<string, unknown>), null);
  assert.equal(qianwenEventFromRow(JSON.parse(usageEvent(2, {
    input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0,
  })) as Record<string, unknown>), null, '全 0 usage 项不造事件');
});

test('千问客户端：新模型缓存写字段 cache_creation_input_tokens 映射为 tokensCacheWrite（EXCLUSIVE 口径）', () => {
  // 2026-12-30 真实形状（kimi-k3.2-flash）：无 cache_read 键、带 cache_creation_input_tokens
  const t0 = JSON.parse(usageEvent(0, {
    input_tokens: 6662, output_tokens: 965, cache_creation_input_tokens: 38656,
  })) as Record<string, unknown>;
  const e0 = qianwenEventFromRow(t0);
  assert.ok(e0);
  assert.equal(e0.tokensIn, 6662);
  assert.equal(e0.tokensCacheRead, null, '没写 cache_read 键记 null 不猜');
  assert.equal(e0.tokensCacheWrite, 38656, 'cache_creation_input_tokens 必须映射到 tokensCacheWrite');
  assert.equal(inputWithCacheOf('qianwen', 6662, 0, 38656), 45318, '含缓存输入 = input + cache_read + cache_write');
  assert.equal(billableInputOf('qianwen', 6662, 0, 38656), 6662, '可计费输入 = input（不含缓存写）');

  // 同时带 cache_read + cache_creation（如 t1：445 / 220 / read 45056 / write 256）
  const t1 = JSON.parse(usageEvent(1, {
    input_tokens: 445, output_tokens: 220, cache_read_input_tokens: 45056, cache_creation_input_tokens: 256,
  })) as Record<string, unknown>;
  const e1 = qianwenEventFromRow(t1);
  assert.ok(e1);
  assert.equal(e1.tokensCacheRead, 45056);
  assert.equal(e1.tokensCacheWrite, 256);
  assert.equal(inputWithCacheOf('qianwen', 445, 45056, 256), 45757);
  assert.equal(billableInputOf('qianwen', 445, 45056, 256), 445);

  // 只有缓存写的项也不能因为 input/output 为 0 被误过滤
  const t2 = JSON.parse(usageEvent(2, {
    input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100,
  })) as Record<string, unknown>;
  assert.ok(qianwenEventFromRow(t2), '仅缓存写 > 0 也是有效用量');
});

test('千问客户端：整轮读取 + 游标增量（只入账 usage 项，其他事件跳过）', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-qianwen-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const localAppData = path.join(base, 'local');
  const agentRoot = path.join(localAppData, 'Qianwen', 'User Data', 'qwen-agent');
  const threadDir = path.join(agentRoot, 'acct-1', 'projects', 'proj-1', 'sessions', THREAD);
  await fs.mkdir(threadDir, { recursive: true });
  const file = path.join(threadDir, 'thread-events.jsonl');
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, MOLENS_HOME: home, LOCALAPPDATA: localAppData,
  };
  delete env.MOLENS_QIANWEN_DIR;

  await fs.writeFile(file, [
    JSON.stringify({ schemaVersion: 1, eventId: 'e0', timestamp: '2026-08-10T07:30:00.000Z', threadId: THREAD, seq: 0, type: 'turn_started', payload: {} }),
    nonUsageEvent(1, 'message'),
    usageEvent(0, { input_tokens: 1024, output_tokens: 1483, cache_read_input_tokens: 33792 }),
    usageEvent(1, { input_tokens: 2329, output_tokens: 857, cache_read_input_tokens: 33792 }),
    usageEvent(2, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }),
  ].join('\n') + '\n', 'utf8');

  const stateFile = path.join(base, 'qianwen-state.json');
  const first = await qianwenAdapter.read({ stateFile, env });
  assert.equal(first.ok, true);
  assert.equal(first.emitted, 2, '两条有效 usage 项（零用量跳过）');
  assert.equal(first.events[0].tokensIn, 1024);
  assert.equal(first.events[0].tokensCacheRead, 33792);
  assert.equal(first.events[1].dedupeKey, `qianwen:${THREAD}:p2:t1::usage-0`);
  await writeCursorState(stateFile, first.state!);

  const again = await qianwenAdapter.read({ stateFile, env });
  assert.equal(again.emitted, 0, '游标推进后不重复读');

  await fs.appendFile(file, usageEvent(3, { input_tokens: 787, output_tokens: 2225, cache_read_input_tokens: 35840 }) + '\n', 'utf8');
  const next = await qianwenAdapter.read({ stateFile, env });
  assert.equal(next.emitted, 1, '追加的新 usage 项被增量读取');
  assert.equal(next.events[0].tokensIn, 787);
  assert.equal(next.events[0].tokensCacheRead, 35840);
});

test('千问客户端：按当前用户 LOCALAPPDATA 发现数据根，MOLENS_QIANWEN_DIR 可覆盖（换机不写死路径）', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-qianwen-path-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const otherUserLocal = path.join(base, 'users', 'lisi', 'AppData', 'Local');
  const agentRoot = path.join(otherUserLocal, 'Qianwen', 'User Data', 'qwen-agent');
  await fs.mkdir(path.join(agentRoot, 'acct-x', 'projects'), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: path.join(base, 'users', 'lisi'), USERPROFILE: path.join(base, 'users', 'lisi'),
    MOLENS_HOME: path.join(base, 'users', 'lisi'), LOCALAPPDATA: otherUserLocal,
  };
  delete env.MOLENS_QIANWEN_DIR;
  assert.deepEqual(await discoverQianwenAgentRoots(env), [agentRoot]);
  assert.equal(await qianwenAdapter.locate(env), agentRoot);

  const custom = path.join(base, 'custom-qianwen-agent');
  await fs.mkdir(custom, { recursive: true });
  const envCustom = { ...env, MOLENS_QIANWEN_DIR: custom };
  assert.deepEqual(await discoverQianwenAgentRoots(envCustom), [custom]);
  assert.equal(await qianwenAdapter.locate(envCustom), custom);
});

test('千问拆分口径：qwen=千问 CLI（INCLUSIVE），qianwen=千问客户端（EXCLUSIVE）', () => {
  const list = listSources(emptySourceDoc());
  const cli = list.find(s => s.id === 'qwen');
  const app = list.find(s => s.id === 'qianwen');
  assert.ok(cli && app, '两个来源都已注册');
  assert.equal(cli.label, '千问 CLI');
  assert.equal(cli.agentType, 'cli');
  assert.equal(cli.usageKind, 'exact');
  assert.equal(cli.adapterImplemented, true);
  assert.equal(app.label, '千问客户端');
  assert.equal(app.agentType, 'desktop');
  assert.equal(app.usageKind, 'exact');
  assert.equal(app.adapterImplemented, true);
  assert.equal(sourceLabel('qwen'), '千问 CLI');
  assert.equal(sourceLabel('qianwen'), '千问客户端');

  assert.equal(cachePolicyOf('qwen').inputIncludesCacheRead, true, 'CLI input 已含缓存读');
  assert.equal(cachePolicyOf('qianwen').inputIncludesCacheRead, false, '客户端 input 不含缓存读');
  assert.equal(inputWithCacheOf('qianwen', 1024, 33792, 0), 34816);
  assert.equal(billableInputOf('qianwen', 1024, 33792, 0), 1024);
});
