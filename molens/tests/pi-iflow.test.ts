// Pi / iFlow 适配器测试（2026-12-29 复核后新增）
// 覆盖：usage 解析 / 零 token 过滤 / sessionId（含增量预扫）/ 游标推进 / 缓存口径 / 注册表口径
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { piAdapter } from '../src/core/sources/adapters/pi.ts';
import { iflowAdapter } from '../src/core/sources/adapters/iflow.ts';
import { looksLikeUsageLine } from '../src/core/sources/adapters/jsonl-cursor.ts';
import { makeSessionAdapter, CODEARTS_SPEC } from '../src/core/sources/adapters/session-specs.ts';
import { cachePolicyOf, billableInputOf } from '../src/core/cache-policy.ts';
import { emptySourceDoc, listSources } from '../src/core/sources/registry.ts';

const codeartsAdapter = makeSessionAdapter(CODEARTS_SPEC);

function piLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'message', id: 'm-' + Math.random(), timestamp: '2026-09-09T07:20:15.378Z',
    message: {
      role: 'assistant', model: 'claude-opus-4-8', provider: 'anthropic',
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 },
      ...overrides,
    },
  });
}

async function piFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-pi-test-'));
  const sessions = path.join(dir, 'agent', 'sessions', 'proj');
  await fs.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, 's.jsonl');
  const env = { ...process.env, PI_DATA_DIR: dir };
  return { dir, sessions, file, env, stateFile: path.join(dir, 'pi-state.json') };
}

test('Pi：usage 精确映射（input 不含缓存 ⇒ EXCLUSIVE；cacheRead/cacheWrite 单列）', async t => {
  const fx = await piFixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fs.writeFile(fx.file, [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-pi-1', timestamp: '2026-09-09T06:24:46.723Z' }),
    piLine(),
  ].join('\n') + '\n', 'utf8');

  const res = await piAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 1);
  const e = res.events[0];
  assert.equal(e.software, 'pi');
  assert.equal(e.source, 'pi');
  assert.equal(e.upstream, 'pi', 'upstream 固定为来源 id');
  assert.equal(e.model, 'claude-opus-4-8');
  assert.equal(e.tokensIn, 100, 'input 是新鲜输入，不含缓存');
  assert.equal(e.tokensOut, 20);
  assert.equal(e.tokensCacheRead, 30);
  assert.equal(e.tokensCacheWrite, 5);
  assert.equal(e.sessionId, 'sess-pi-1');
  assert.equal(e.time, '2026-09-09T07:20:15.378Z');

  // 缓存口径：实测 pi 源码 totalTokens = input + output + cacheRead + cacheWrite ⇒ input 不含缓存
  assert.equal(cachePolicyOf('pi').inputIncludesCacheRead, false);
  assert.equal(cachePolicyOf('pi').inputIncludesCacheWrite, false);
  assert.equal(billableInputOf('pi', 100, 30, 5), 100, '可计费输入 = tokens_in（缓存另计）');
});

test('Pi：增量读取时游标已越过 session 行，仍能从文件头补齐 sessionId', async t => {
  const fx = await piFixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-pi-2', timestamp: '2026-09-09T06:24:46.723Z' }),
    piLine({ usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } }),
  ];
  await fs.writeFile(fx.file, lines.join('\n') + '\n', 'utf8');
  // 模拟游标停在 session 行之后（增量读取只拿到 message 行）
  const cut = Buffer.byteLength(lines[0] + '\n', 'utf8');
  await fs.writeFile(fx.stateFile, JSON.stringify({ version: 2, files: { [fx.file]: cut } }), 'utf8');

  const res = await piAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1);
  assert.equal(res.events[0].sessionId, 'sess-pi-2', '从文件头预扫补齐 sessionId');
});

test('Pi：零 token 行不造事件；非用量文件游标仍能推进（不被 isSuspicious 卡死）', async t => {
  const fx = await piFixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fs.writeFile(fx.file, [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-pi-3', timestamp: '2026-09-09T06:24:46.723Z' }),
    piLine({ usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
  ].join('\n') + '\n', 'utf8');

  const res = await piAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 0, '零 token 不造事件');
  const state = res.state as { files: Record<string, number> };
  assert.ok(state.files[fx.file] > 0, '游标必须推进（否则每轮重读整个文件）');
});

test('iFlow：usage 映射（input_tokens/output_tokens）、零 token 过滤、sessionId 提取', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-iflow-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'projects', 'p1');
  await fs.mkdir(proj, { recursive: true });
  const file = path.join(proj, 'session-1.jsonl');
  const env = { ...process.env, IFLOW_DATA_DIR: dir };
  await fs.writeFile(file, [
    JSON.stringify({ uuid: 'u1', sessionId: 'sess-iflow-1', timestamp: '2026-03-19T13:57:50.285Z', type: 'user', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ uuid: 'u2', sessionId: 'sess-iflow-1', timestamp: '2026-03-19T14:02:55.680Z', type: 'assistant', message: { role: 'assistant', model: 'qwen3-coder-plus', usage: { input_tokens: 0, output_tokens: 0 } } }),
    JSON.stringify({ uuid: 'u3', sessionId: 'sess-iflow-1', timestamp: '2026-03-19T14:03:00.000Z', type: 'assistant', message: { role: 'assistant', model: 'qwen3-coder-plus', usage: { input_tokens: 500, output_tokens: 40 } } }),
  ].join('\n') + '\n', 'utf8');

  const res = await iflowAdapter.read({ stateFile: path.join(dir, 'iflow-state.json'), env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 1, '零 token 行过滤');
  const e = res.events[0];
  assert.equal(e.software, 'iflow');
  assert.equal(e.upstream, 'iflow');
  assert.equal(e.model, 'qwen3-coder-plus');
  assert.equal(e.tokensIn, 500);
  assert.equal(e.tokensOut, 40);
  assert.equal(e.sessionId, 'sess-iflow-1');
});

test('注册表口径：pi / iflow 为 cli + exact，atomcode / qwen 标注为 cli', () => {
  const list = listSources(emptySourceDoc());
  for (const id of ['pi', 'iflow', 'atomcode', 'qwen']) {
    const src = list.find(s => s.id === id);
    assert.ok(src, `${id} 已注册`);
    assert.equal(src.usageKind, 'exact', `${id} 用量口径为 exact`);
    assert.equal(src.agentType, 'cli', `${id} 形态为 CLI`);
  }
});

// ── 游标「可疑行」判定的回归（2026-12-29 二次复核发现）──────────────────────
// 上一版 looksLikeUsageLine 用纯文本正则：`token_usage: null`（CodeArts 的 User/Tool 行）
// 与 `"usage": {}`（ZCode 的 error 行）会被误判为「疑似协议不匹配」⇒ 纯此类行的文件游标停在 0。
// 现在优先用解析后的对象结构判定：字段存在但值为空 ⇒ 合法非用量行，不算可疑。
test('looksLikeUsageLine：字段在但值为空（null / {}）不算可疑；非空对象却无数值 token 才算', () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ['codearts User token_usage:null', { role: 'User', token_usage: null }, false],
    ['zcode error usage:{}', { error: {}, usage: {} }, false],
    ['codearts Assistant usage', { role: 'Assistant', token_usage: { prompt_tokens: 100 } }, false],
    ['正常 usage', { usage: { input_tokens: 100 } }, false],
    ['改名后的 usage 对象', { usage: { in: 100, out: 20 } }, true],
    ['usage 非空却只有无关字段', { usage: { foo: 1 } }, true],
  ];
  for (const [name, obj, expected] of cases) {
    assert.equal(looksLikeUsageLine(JSON.stringify(obj), obj), expected, name);
  }
});

test('游标：只含「字段在、值为空」行的文件仍能推进（不被误判卡在 0）', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-null-usage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessions = path.join(dir, '.codearts', 'kernel', 'sessions', 's1');
  await fs.mkdir(sessions, { recursive: true });
  const file = path.join(sessions, 'history.jsonl');
  await fs.writeFile(file, [
    JSON.stringify({ id: 'u1', role: 'User', token_usage: null, timestamp: '2026-11-23T14:29:23.378Z' }),
    JSON.stringify({ id: 't1', role: 'Tool', token_usage: null, timestamp: '2026-11-23T14:29:24.000Z' }),
  ].join('\n') + '\n', 'utf8');
  const stateFile = path.join(dir, 'codearts-state.json');
  const res = await codeartsAdapter.read({ stateFile, env: { MOLENS_HOME: dir } });
  assert.equal(res.emitted, 0);
  const state = res.state as { files: Record<string, number> };
  assert.ok(state.files[file] > 0, '字段在值为空的文件游标必须推进');
});
