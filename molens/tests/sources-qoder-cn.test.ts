// Qoder CN 专用适配器测试（2026-12-27）：
// 会话 jsonl message.usage 精确解析 / 零 token 行不造事件 / QoderWork CN 目录排除 /
// 字节游标幂等 / 文件增长增量 / 坏行与缺目录降级。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { qoderCnAdapter, locateQoderCnProjects, parseQoderCnLine } from '../src/core/sources/adapters/qoder-cn.ts';
import { writeCursorState } from '../src/core/sources/adapters/state.ts';

function line(overrides: Record<string, unknown> = {}, message: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 's-1',
    uuid: 'u-1',
    timestamp: '2026-12-27T12:00:00.000Z',
    message: {
      id: 'm-1',
      model: 'sensenova-6.8-flash',
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 },
      ...message,
    },
    ...overrides,
  });
}

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-qoder-cn-'));
  const projects = path.join(dir, '.qoder-cn', 'projects');
  const normalDir = path.join(projects, 'G--x-project');
  const workDir = path.join(projects, 'C--x--qoderworkcn-workspace-abc');
  await fs.mkdir(normalDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  const normalFile = path.join(normalDir, 's1.jsonl');
  const workFile = path.join(workDir, 's2.jsonl');
  await fs.writeFile(normalFile, [
    JSON.stringify({ type: 'user', sessionId: 's-1', timestamp: '2026-12-27T11:59:00.000Z', message: { content: 'ignored' } }),
    line(),
    line({ uuid: 'u-2', timestamp: '2026-12-27T12:01:00.000Z' }, {
      id: 'm-2', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, credits: 1.5 },
    }),
    line({ uuid: 'u-3', timestamp: '2026-12-27T12:02:00.000Z' }, {
      id: 'm-3', usage: { input_tokens: 50, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
  ].join('\n') + '\n', 'utf8');
  // QoderWork CN：只有积分、token 全 0 —— qoder-cn 必须跳过
  await fs.writeFile(workFile, line({ sessionId: 's-2', uuid: 'w-1' }, {
    id: 'w-1', model: 'qfmodel', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, credits: 2.0 },
  }) + '\n', 'utf8');
  const env = { ...process.env, MOLENS_HOME: dir };
  return { dir, projects, normalFile, workFile, env, cleanup: async () => { await fs.rm(dir, { recursive: true, force: true }); } };
}

test('Qoder CN 目录解析：MOLENS_HOME 覆盖优先，缺省 ~/.qoder-cn/projects', () => {
  assert.equal(locateQoderCnProjects({ MOLENS_HOME: 'C:\\data' }), path.join('C:\\data', '.qoder-cn', 'projects'));
  assert.equal(locateQoderCnProjects({}, 'C:\\Users\\jz'), path.join('C:\\Users\\jz', '.qoder-cn', 'projects'));
});

test('parseQoderCnLine：只认 assistant + 非零 usage；零 token/坏行/非 assistant 一律 null', () => {
  const event = parseQoderCnLine(line(), 's1.jsonl');
  assert.ok(event);
  assert.equal(event.software, 'qoder-cn');
  assert.equal(event.source, 'qoder-cn');
  assert.equal(event.tokensIn, 1000);
  assert.equal(event.tokensOut, 200);
  assert.equal(event.tokensCacheRead, 300);
  assert.equal(event.model, 'sensenova-6.8-flash');
  assert.equal(event.sessionId, 's-1');
  assert.equal(event.dedupeKey, 'qoder-cn:m-1');
  assert.equal(parseQoderCnLine(JSON.stringify({ type: 'user', message: { usage: { input_tokens: 1 } } }), 's1.jsonl'), null);
  assert.equal(parseQoderCnLine(line({}, { usage: { input_tokens: 0, output_tokens: 0, credits: 2 } }), 's1.jsonl'), null, '零 token 不造事件');
  assert.equal(parseQoderCnLine('{坏行', 's1.jsonl'), null);
  assert.equal(parseQoderCnLine(line({ timestamp: 'not-a-time' }), 's1.jsonl'), null, '时间不可解析跳过');
});

test('qoderCnAdapter：读正常会话、排除 QoderWork CN、游标幂等、文件增长增量', async () => {
  const f = await fixture();
  try {
    const stateFile = path.join(f.dir, 'qoder-cn-state.json');
    const first = await qoderCnAdapter.read({ stateFile, env: f.env });
    assert.equal(first.ok, true);
    assert.equal(first.emitted, 2, '两条非零 token 的 assistant 行');
    assert.ok(first.events.every(e => e.sessionId === 's-1'), 'QoderWork CN 目录必须排除');
    assert.deepEqual(first.events.map(e => e.tokensIn), [1000, 50]);
    assert.equal(new Set(first.events.map(e => e.dedupeKey)).size, 2, '幂等键唯一');
    assert.ok(first.events[0].rawPayload?.includes('"credits"') === false, '无积分时不写 credits');

    assert.ok(first.state);
    await writeCursorState(stateFile, first.state);
    const second = await qoderCnAdapter.read({ stateFile, env: f.env });
    assert.equal(second.emitted, 0, '游标之后不重复读');

    await fs.appendFile(f.normalFile, line({ uuid: 'u-4', timestamp: '2026-12-27T12:03:00.000Z' }, {
      id: 'm-4', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }) + '\n', 'utf8');
    const third = await qoderCnAdapter.read({ stateFile, env: f.env });
    assert.equal(third.emitted, 1, '只消费新增的完整行');
    assert.equal(third.events[0].tokensIn, 10);
  } finally {
    await f.cleanup();
  }
});

test('qoderCnAdapter：缺目录静默空，locate 如实 null', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-qoder-cn-empty-'));
  try {
    const env = { ...process.env, MOLENS_HOME: dir };
    assert.equal(await qoderCnAdapter.locate(env), null);
    const res = await qoderCnAdapter.read({ stateFile: path.join(dir, 's.json'), env });
    assert.equal(res.emitted, 0);
    assert.equal(res.events.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
