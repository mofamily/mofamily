// Trae 适配器测试（2026-12-29 新增）
// 数据源：~/.trae-cn/hub_event_cache/TraeCode/<用户id>/<taskId>.jsonl 的 token_usage 事件
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { traeAdapter, traeEventFromRow } from '../src/core/sources/adapters/trae.ts';
import { cachePolicyOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';

const TASK = '6b3364ba3ce91c294bc53e4f';
const SESSION = '6b12ce63e7d686ee0e3dcb0d';

function metaRow(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    task_id: TASK, seq: 1, type: 'metadata',
    data: JSON.stringify({ session_id: SESSION, created_at: 1798518130043, ...overrides }),
  });
}

function modelConfigRow(modelName: string, seq = 4) {
  return JSON.stringify({
    task_id: TASK, seq, type: 'model_config',
    data: JSON.stringify({ model_name: modelName, config_name: modelName.replace(/__\w+$/, ''), multimodal: true }),
  });
}

function usageRow(overrides: Record<string, unknown> = {}, seq = 71) {
  return JSON.stringify({
    task_id: TASK, seq, type: 'token_usage',
    data: JSON.stringify({
      prompt_tokens: 451624, completion_tokens: 1024, reasoning_tokens: 715,
      total_tokens: 452648, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      max_tokens: 1000000, reply_to_message_id: TASK,
      ...overrides,
    }),
  });
}

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-trae-test-'));
  // locateTraeHubCache 找的是 <home>/.trae-cn/hub_event_cache
  const cache = path.join(dir, '.trae-cn', 'hub_event_cache', 'TraeCode', 'user-1');
  await fs.mkdir(cache, { recursive: true });
  const file = path.join(cache, TASK + '.jsonl');
  // MOLENS_DATA_DIR 必须隔离：否则 traeDataDirOf 会解析到真实数据目录 ⇒ 读到真实归档文件（测试变脏）
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, MOLENS_DATA_DIR: dir };
  return { dir, cache, file, env, stateFile: path.join(dir, 'trae-state.json') };
}

test('Trae：token_usage 精确映射（含 reasoning / cache 字段）', () => {
  const row = JSON.parse(usageRow()) as Record<string, unknown>;
  const e = traeEventFromRow(row, '2026-12-29T08:00:00.000Z', SESSION, TASK, 'deepseek-v4.1-flash-1214__max');
  assert.ok(e);
  assert.equal(e.software, 'trae');
  assert.equal(e.source, 'trae');
  assert.equal(e.upstream, 'trae', 'upstream 固定为来源 id');
  assert.equal(e.model, 'deepseek-v4.1-flash-1214__max', '模型名来自 model_config 事件');
  assert.equal(e.tokensIn, 451624);
  assert.equal(e.tokensOut, 1024);
  assert.equal(e.tokensReasoning, 715);
  assert.equal(e.tokensCacheRead, 0);
  assert.equal(e.tokensCacheWrite, 0);
  assert.equal(e.sessionId, SESSION);
  assert.equal(e.time, '2026-12-29T08:00:00.000Z');
  // 幂等键：task_id:seq（reply_to_message_id 多个 token_usage 共用，不唯一）
  assert.equal(e.dedupeKey, `trae:${TASK}:71`);
  assert.equal(e.stableKey, `trae:${TASK}:71`);
});

test('Trae：零 token 行不造事件；非 token_usage 行返回 null', () => {
  const zero = JSON.parse(usageRow({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })) as Record<string, unknown>;
  assert.equal(traeEventFromRow(zero, '2026-12-29T08:00:00.000Z', SESSION, TASK), null);
  assert.equal(traeEventFromRow({ type: 'plan_item' } as Record<string, unknown>, '2026-12-29T08:00:00.000Z', SESSION, TASK), null);
  assert.equal(traeEventFromRow({ type: 'metadata' } as Record<string, unknown>, '2026-12-29T08:00:00.000Z', SESSION, TASK), null);
});

test('Trae：整轮采集 —— 只入账 token_usage，时间取 metadata 的 created_at', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fs.writeFile(fx.file, [
    metaRow(),
    modelConfigRow('deepseek-v4.1-flash-1214__max', 4),
    usageRow({}, 71),
    JSON.stringify({ task_id: TASK, seq: 72, type: 'plan_item', data: '{}' }),
    modelConfigRow('deepseek-v4.1-flash-1214__max', 90),
    usageRow({ prompt_tokens: 1000, completion_tokens: 20, reasoning_tokens: 0, total_tokens: 1020 }, 101),
  ].join('\n') + '\n', 'utf8');

  const res = await traeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 2, '两条 token_usage');
  const [a, b] = res.events;
  assert.equal(a.time, new Date(1798518130043).toISOString(), '时间来自 metadata.created_at');
  assert.equal(a.model, 'deepseek-v4.1-flash-1214__max', '模型名来自 model_config');
  assert.equal(a.tokensIn, 451624);
  assert.equal(a.sessionId, SESSION, 'sessionId 取 metadata 的 session_id，不是 taskId');
  assert.notEqual(a.sessionId, TASK);
  assert.equal(b.tokensIn, 1000);
  assert.equal(b.dedupeKey, `trae:${TASK}:101`);
  assert.equal(b.model, 'deepseek-v4.1-flash-1214__max', '第二条也继承 model_config');
  assert.equal(b.sessionId, SESSION, '第二条也继承 metadata 的 sessionId');
});

test('Trae：metadata 没有 session_id 时用 taskId 兜底（不猜）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fs.writeFile(fx.file, [
    metaRow({ session_id: undefined }),  // 缺 session_id
    usageRow({}, 71),
  ].join('\n') + '\n', 'utf8');

  const res = await traeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1);
  assert.equal(res.events[0].sessionId, TASK, '缺 session_id 时回退 taskId');
});

test('Trae：游标推进（不因非用量行卡在 0）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fs.writeFile(fx.file, [
    metaRow(),
    JSON.stringify({ task_id: TASK, seq: 2, type: 'plan_item', data: '{}' }),
  ].join('\n') + '\n', 'utf8');

  const res = await traeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 0);
  const state = res.state as { files: Record<string, number> };
  assert.ok(state.files[fx.file] > 0, '游标必须推进');
});

test('Trae：注册表口径为 desktop + exact + INCLUSIVE', () => {
  const src = listSources(emptySourceDoc()).find(s => s.id === 'trae');
  assert.ok(src, 'trae 已注册');
  assert.equal(src.usageKind, 'exact');
  assert.equal(src.agentType, 'desktop');
  assert.equal(src.adapterImplemented, true);
  assert.equal(cachePolicyOf('trae').inputIncludesCacheRead, true, 'prompt_tokens 含缓存');
});
