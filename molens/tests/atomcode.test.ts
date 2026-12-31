// AtomCode 适配器测试（2026-12-28 精确 usage 改版）
// 全部在临时目录造样本，不读本机真实数据、不写生产目录。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomcodeAdapter } from '../src/core/sources/adapters/atomcode.ts';
import { writeCursorState } from '../src/core/sources/adapters/state.ts';
import { cachePolicyOf, billableInputOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';

const SESSION_ID = 'fd0134b6-c1af-46f8-9a83-e462965f81f3';

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-atomcode-test-'));
  const env: NodeJS.ProcessEnv = { ATOMCODE_DATA_DIR: dir };
  const stateFile = path.join(dir, 'atomcode-state.json');
  const sessionDir = path.join(dir, 'sessions', 'proj-hash');
  await fs.mkdir(sessionDir, { recursive: true });
  const writeEvents = async (lines: unknown[], id = SESSION_ID) => {
    const file = path.join(sessionDir, id + '.events');
    await fs.writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    return file;
  };
  const appendLines = async (file: string, lines: unknown[]) => {
    await fs.appendFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  };
  return { dir, env, stateFile, sessionDir, writeEvents, appendLines };
}

const ts = 1798468889121;

test('AtomCode：.events usage 事件精确入账（模型/耗时/缓存口径）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const file = await fx.writeEvents([
    { seq: 1, at: ts - 8000, event: { kind: 'turn_start', turn: 1 } },
    { seq: 4, at: ts - 7900, event: { kind: 'request_header', turn: 1, round: 1, model: 'glm5.3-flash' } },
    { seq: 11, at: ts, event: { kind: 'usage', turn: 1, round: 1, usage: { prompt: 24437, completion: 13, cached: 128 } } },
    { seq: 12, at: ts + 1, event: { kind: 'assistant_message', turn: 1, round: 1, meta: { elapsed_ms: 7942, finish_reason: 'stop', provider_model: 'glm5.3-flash' } } },
    { seq: 15, at: ts + 20, event: { kind: 'turn_end', turn: 1, stop: 'Stopped' } },
    { seq: 16, at: ts + 100, event: { kind: 'turn_start', turn: 2 } },
    { seq: 17, at: ts + 110, event: { kind: 'request_header', turn: 2, round: 1, model: 'Qwen4-35B-A3B' } },
    { seq: 18, at: ts + 500, event: { kind: 'usage', turn: 2, round: 1, usage: { prompt: 1000, completion: 50, cached: 0 } } },
    { seq: 19, at: ts + 501, event: { kind: 'assistant_message', turn: 2, round: 1, meta: { elapsed_ms: 400, finish_reason: 'stop' } } },
  ]);

  const res = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 2);
  const [a, b] = res.events;
  assert.equal(a.software, 'atomcode');
  assert.equal(a.source, 'atomcode');
  assert.equal(a.upstream, 'atomcode');
  assert.equal(a.model, 'glm5.3-flash');
  assert.equal(a.tokensIn, 24437, 'prompt 含缓存');
  assert.equal(a.tokensOut, 13);
  assert.equal(a.tokensCacheRead, 128);
  assert.equal(a.latencyMs, 7942, '取 assistant_message.meta.elapsed_ms');
  assert.equal(a.ok, true);
  assert.equal(a.sessionId, SESSION_ID);
  assert.equal(a.time, new Date(ts).toISOString());
  assert.equal(b.model, 'Qwen4-35B-A3B');
  assert.equal(b.tokensIn, 1000);
  assert.equal(b.tokensOut, 50);
  assert.equal(b.tokensCacheRead, 0);
  assert.equal(b.latencyMs, 400);

  // 缓存口径：prompt 含 cached（OpenAI 系）⇒ 可计费输入 = tokensIn - cached
  assert.equal(cachePolicyOf('atomcode').inputIncludesCacheRead, true);
  assert.equal(billableInputOf('atomcode', a.tokensIn as number, a.tokensCacheRead as number, 0), 24309);

  // 游标推进到文件末尾；重复读幂等 0 条
  const size = (await fs.stat(file)).size;
  const state = res.state as { files: Record<string, number> };
  assert.equal(state.files[file], size);
  await writeCursorState(fx.stateFile, state as never);
  const again = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(again.events.length, 0, '游标推进后重复读幂等 0 条');
});

test('AtomCode：游标切在 request_header 与 usage 之间时从已读前缀恢复模型名', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  // 第一轮只写 header（模拟流式请求中，先落请求头、尚未返回 usage）
  const file = await fx.writeEvents([
    { seq: 1, at: ts - 1000, event: { kind: 'turn_start', turn: 1 } },
    { seq: 2, at: ts - 900, event: { kind: 'request_header', turn: 1, round: 1, model: 'qwen3.8-27b' } },
  ]);
  const first = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(first.events.length, 0);
  const state = first.state as { files: Record<string, number> };
  assert.equal(state.files[file], (await fs.stat(file)).size, '只有 header 时游标照常推进');
  await fs.writeFile(fx.stateFile, JSON.stringify(state), 'utf8');

  // 响应完成后追加 usage + assistant_message（本块里没有 request_header）
  await fx.appendLines(file, [
    { seq: 3, at: ts, event: { kind: 'usage', turn: 1, round: 1, usage: { prompt: 5000, completion: 80, cached: 1000 } } },
    { seq: 4, at: ts + 1, event: { kind: 'assistant_message', turn: 1, round: 1, meta: { elapsed_ms: 1234, finish_reason: 'stop', provider_model: 'qwen3.8-27b' } } },
  ]);
  const second = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].model, 'qwen3.8-27b', '从已读前缀的 request_header 恢复模型');
  assert.equal(second.events[0].latencyMs, 1234);
  assert.equal(second.events[0].tokensIn, 5000);
  assert.equal(second.events[0].tokensCacheRead, 1000);
});

test('AtomCode：旧会话 .meta turn_stats（按 turn 聚合全部轮次）+ .jsonl 时间戳；无 model_usage 回退 .jsonl usage', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const legacyId = 'ded52bac-a963-46b9-b6bd-1e51e879c8e0';
  const iso1 = '2026-09-04T06:16:26.239+00:00';
  const iso2 = '2026-09-04T07:00:00.000+00:00';
  const iso3 = '2026-09-04T08:00:00.000+00:00';
  await fs.writeFile(path.join(fx.sessionDir, legacyId + '.jsonl'), [
    JSON.stringify({ v: 1, session_id: legacyId, turn_id: 1, iso: iso1, undone: false, usage: { prompt: 18941, completion: 1100, cached: 17920 } }),
    JSON.stringify({ v: 1, session_id: legacyId, turn_id: 2, iso: iso2, undone: false, usage: { prompt: 1000, completion: 50, cached: 200 } }),
    JSON.stringify({ v: 1, session_id: legacyId, turn_id: 3, iso: iso3, undone: true, usage: { prompt: 999, completion: 99, cached: 0 } }),
  ].join('\n') + '\n', 'utf8');
  await fs.writeFile(path.join(fx.sessionDir, legacyId + '.meta'), JSON.stringify({
    v: 1, id: legacyId,
    turn_stats: [
      {
        turn_id: 1, duration_ms: 20558, errored: false,
        model_usage: [{ provider_id: 'AtomGit-deepseek-v4-flash', model_id: 'deepseek-v4-flash', tokens: { input: 18736, output: 1100, cached_input: 34176 } }],
      },
      { turn_id: 2, duration_ms: 500, errored: false },
      { turn_id: 3, duration_ms: 100, errored: false },
    ],
  }), 'utf8');

  const res = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 2, 'undone 行跳过；turn1 用 meta 聚合，turn2 回退 jsonl usage');
  const turn1 = res.events.find(e => e.dedupeKey?.includes(':turn:1:'))!;
  assert.equal(turn1.model, 'deepseek-v4-flash');
  assert.equal(turn1.tokensIn, 18736 + 34176, 'meta input 不含缓存 ⇒ 换算成含缓存 prompt');
  assert.equal(turn1.tokensOut, 1100);
  assert.equal(turn1.tokensCacheRead, 34176);
  assert.equal(turn1.latencyMs, 20558);
  assert.equal(turn1.time, new Date(iso1).toISOString());
  assert.equal(turn1.sessionId, legacyId);

  const turn2 = res.events.find(e => e.dedupeKey?.includes(':legacy:2:'))!;
  assert.equal(turn2.model, 'unknown');
  assert.equal(turn2.tokensIn, 1000);
  assert.equal(turn2.tokensOut, 50);
  assert.equal(turn2.tokensCacheRead, 200);
  assert.equal(turn2.latencyMs, null);
  assert.equal(turn2.time, new Date(iso2).toISOString());
});

test('AtomCode：usage 行结构损坏时暂停推进游标（疑似协议变化不静默丢数据）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const file = await fx.writeEvents([
    { seq: 1, at: ts, event: { kind: 'usage', turn: 1, round: 1, usage: {} } },
  ]);
  const res = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.events.length, 0);
  const state = res.state as { files: Record<string, number> };
  assert.equal(state.files[file], 0, '疑似协议不匹配且零产出 ⇒ 不推进游标');
  assert.ok((await fs.stat(file)).size > 0);
});

test('AtomCode：注册表口径为 exact / single / 含延迟与缓存能力', () => {
  const src = listSources(emptySourceDoc()).find(s => s.id === 'atomcode');
  assert.ok(src);
  assert.equal(src.usageKind, 'exact');
  assert.equal(src.granularity, 'single');
  assert.deepEqual(src.capabilities, ['latency', 'cacheTokens', 'sessionId', 'backfill']);
  assert.ok(src.paths.some(p => p.includes('sessions')));
});
test('AtomCode：旧会话 .meta 无 model_usage 时用 .snapshot 的 messages[].meta.tokens 逐轮入账（模型取自 System prompt）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const legacyId = '7fedbcc4-903f-4712-9b06-429945c94aa0';
  const iso1 = '2026-06-24T11:11:38.750+00:00';
  const updatedIso = '2026-06-24T11:35:19.941Z';
  await fs.writeFile(path.join(fx.sessionDir, legacyId + '.jsonl'), JSON.stringify({
    v: 1, session_id: legacyId, turn_id: 2, iso: iso1, undone: false,
    usage: { prompt: 60874, completion: 29798, cached: 60416 }, // 最后一轮，仅用于时间戳
  }) + '\n', 'utf8');
  await fs.writeFile(path.join(fx.sessionDir, legacyId + '.meta'), JSON.stringify({
    v: 1, id: legacyId, updated_at: Date.parse(updatedIso), message_count: 5,
    turn_stats: [{ turn_id: 0, duration_ms: 100, total_tokens: 60874, used_tokens: 0, errored: false }],
  }), 'utf8');
  const asst = (turn: number, round: number, prompt: number, completion: number, cached: number, elapsed: number) => ({
    role: 'Assistant',
    meta: { tokens: { prompt, completion, cached }, elapsed_ms: elapsed, finish_reason: 'stop', session_id: legacyId, turn_id: turn, round },
  });
  await fs.writeFile(path.join(fx.sessionDir, legacyId + '.snapshot'), JSON.stringify({
    version: 1,
    messages: [
      { role: 'System', text: 'You are AtomCode, an AI coding agent by AtomGit running the deepseek-v4-flash model. When asked who you are, identify as deepseek-v4-flash.' },
      asst(2, 1, 6285, 93, 1920, 2382),
      asst(2, 2, 7522, 1507, 6272, 11445),
      asst(3, 1, 9000, 200, 8000, 500),
    ],
  }), 'utf8');

  const res = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 3, '逐轮 3 条（不是 jsonl 的最后 1 轮）');
  const evs = res.events.sort((a, b) => (a.time + a.dedupeKey!).localeCompare(b.time + b.dedupeKey!));
  assert.ok(evs.every(e => e.model === 'deepseek-v4-flash'), '模型取自 snapshot System prompt');
  assert.equal(evs[0].tokensIn, 6285);
  assert.equal(evs[0].tokensOut, 93);
  assert.equal(evs[0].tokensCacheRead, 1920);
  assert.equal(evs[0].latencyMs, 2382);
  assert.equal(evs[0].time, new Date(iso1).toISOString(), 'turn 2 时间戳用 jsonl 的 turn 时间');
  const turn3 = evs.find(e => e.dedupeKey!.includes(':snapshot:3:1:'))!;
  assert.equal(turn3.time, updatedIso, '无 jsonl 时间戳的 turn 退回 meta.updated_at');
  assert.equal(turn3.tokensIn, 9000);
});

test('AtomCode：.events 被压缩无 usage 事件时回退 .index turn_stats（含 bill 文件名时间戳）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const sid = '001f50bc-826a-4aa3-a100-d38482e80228';
  // 旧版 events：只有 assistant_message 等事件，没有 usage 行
  await fx.writeEvents([
    { seq: 1, at: 1788451970526, event: { kind: 'turn_start', turn: 21 } },
    { seq: 2, at: 1788451970526, event: { kind: 'assistant_message', turn: 21, round: 9, meta: { provider_model: 'qwen3.8-27b', tokens: { prompt: 100, completion: 10, cached: 20 } } } },
  ], sid);
  const updatedIso = '2026-09-04T00:24:28.603Z';
  await fs.writeFile(path.join(fx.sessionDir, sid + '.index'), JSON.stringify({
    v: 1, id: sid, format_version: 15, created_at: 1787808558922, updated_at: Date.parse(updatedIso),
    turn_stats: [
      { turn_id: 1, round_count: 1, duration_ms: 4906, errored: false, model_usage: [{ provider_id: 'AtomGit-qwen3.8-27b', model_id: 'qwen3.8-27b', tokens: { input: 18535, output: 154, cached_input: 0 } }] },
      { turn_id: 2, round_count: 3, duration_ms: 12000, errored: true, model_usage: [{ model_id: 'qwen3.8-27b', tokens: { input: 1595, output: 818, cached_input: 16896 } }] },
    ],
  }), 'utf8');
  // datalog/bill-* 文件名时间戳（本地时间 2026-09-04 00:12:50.530 +08 = 2026-09-03T16:12:50.530Z）
  const billDir = path.join(fx.dir, 'datalog', 'bill-test');
  await fs.mkdir(billDir, { recursive: true });
  await fs.writeFile(path.join(billDir, '2026-09-04_00-12-50_530-' + sid + '-t1-p29240-i2.jsonl'), '', 'utf8');

  const res = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 2, '以 index 的 2 个 turn 为口径，而不是把半截 events 计一遍');
  const e1 = res.events.find(e => e.dedupeKey!.includes(':index:1:'))!;
  const e2 = res.events.find(e => e.dedupeKey!.includes(':index:2:'))!;
  assert.equal(e1.tokensIn, 18535);
  assert.equal(e1.tokensOut, 154);
  assert.equal(e1.tokensCacheRead, 0);
  assert.equal(e1.latencyMs, 4906);
  assert.equal(e1.model, 'qwen3.8-27b');
  assert.equal(e1.time, '2026-09-03T16:12:50.530Z', 'turn1 时间取 bill 文件名');
  assert.equal(e2.tokensIn, 1595 + 16896, 'input 不含缓存 ⇒ 换算含缓存 prompt');
  assert.equal(e2.tokensOut, 818);
  assert.equal(e2.tokensCacheRead, 16896);
  assert.equal(e2.ok, false, 'errored turn 如实标 ok=false');
  assert.equal(e2.time, updatedIso, '无 bill 文件的 turn 退回 index.updated_at');

  // 游标推进后重复读幂等 0 条（index 文件字节数已记录，不重复发）
  await writeCursorState(fx.stateFile, res.state as never);
  const again = await atomcodeAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(again.events.length, 0, 'index 文件未变化时重复读 0 条');
  assert.equal(new Set(res.events.map(e => e.dedupeKey)).size, 2);
});

test('AtomCode：deepseek-v4-flash 经默认价目通配规则有价（不漏成本、不猜价）', async () => {
  const { defaultPricingDoc } = await import('../src/core/default-pricing.ts');
  const { findRule, evaluatePricing } = await import('../src/core/pricing.ts');
  const doc = defaultPricingDoc();
  const row = {
    id: 'atom-ds', software: 'atomcode', model: 'deepseek-v4-flash', upstream: 'atomcode', source: 'atomcode',
    tokens_in: 1000, tokens_out: 500, tokens_cache_read: 200, tokens_cache_write: 0, tokens_reasoning: 0,
    latency_ms: 1000, ok: 1, category: null, time: new Date().toISOString(),
    http_status: null, error_text: null, session_id: null, calls_reported: null,
    cost_amount: null, cost_currency: null, cost_basis: null, raw_payload: null,
    dedupe_key: null, stable_key: null, schema_version: 1,
  };
  const rule = findRule(doc, row as never);
  assert.ok(rule, '默认价目应有通配 deepseek-v4-flash 规则命中');
  const priced = evaluatePricing(row as never, doc);
  assert.equal(priced?.basis, 'priced');
  assert.ok(priced && priced.amount > 0, '成本应被算出而不是缺价目');
});
