// AutoClaw 官方版（neutral-session-entry-v2）适配器回归（2026-12-28）
// 背景：AutoClaw 官方版把会话落到 %APPDATA%\AutoClaw-official\accounts\<id>\runtime\traces\<session>\transcript-<run>.jsonl，
// 用量在 entryType=assistant 行的 payload.data.usage 里；input 与 cacheRead 都是**本 run 内累计值**、output 是当次。
// 旧适配器只读 ~/.openclaw-autoclaw/agents（旧版 message.usage），官方版的会话一条都没采到。
// 这里锁定：① 官方版 transcript 能采到、增量换算正确；② trace-*.jsonl / answer 汇总行不取；
//           ③ 游标切在中间时回扫基线；④ 每个 run 文件各自从 0 累计；⑤ 旧版格式照读（向后兼容）；
//           ⑥ 多文件：多账号 / 多会话 / 多 run 一起读、增量读只发新行、追加后只发新增、截断后重读；
//           ⑦ 目录名不再写死（runtime 改名、账号目录换位置仍能找到）；
//           ⑧ 以后格式再变：带 usage 但认不出 ⇒ 不静默跳过（报错 + 不推进该文件游标）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { autoclawAdapter } from '../src/core/sources/adapters/autoclaw.ts';

const at = (sec: number) => `2026-12-28T12:${String(sec).padStart(2, '0')}:00.000Z`;

function assistant(entryId: string, seq: number, input: number, output: number, cacheRead: number, model = 'zai_glm-5.3-flash'): string {
  return JSON.stringify({
    committedAt: at(seq), entryId, entryType: 'assistant', sessionId: 'sess-1', runId: 'run-1', sessionSeq: seq,
    payload: {
      data: { model: { model }, usage: { cacheRead, cacheWrite: 0, input, output } },
      producer: 'zwork:worker:zcode@0.1.0', schemaVersion: 'neutral-session-entry-v2',
    },
  });
}

const requestLine = JSON.stringify({
  committedAt: at(0), entryId: 'run-1:request', entryType: 'request', sessionId: 'sess-1', runId: 'run-1',
  payload: { data: { model: { model: 'zai_glm-5.3-flash' }, text: '继续' }, schemaVersion: 'neutral-session-entry-v2' },
});

const answerLine = JSON.stringify({
  committedAt: at(9), entryId: 'run-1:answer', entryType: 'answer', sessionId: 'sess-1', runId: 'run-1',
  payload: { data: { model: { model: 'zai_glm-5.3-flash' }, usage: { inputTokens: 13340, outputTokens: 4572, totalTokens: 676572 } } },
});

const traceNoise = JSON.stringify({
  entryType: 'assistant', committedAt: at(1), entryId: 'trace-evil',
  payload: { data: { usage: { input: 999, output: 999, cacheRead: 999 } } },
});

async function fixture(files: Record<string, string[]>, opts?: { layout?: string }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-autoclaw-official-'));
  const appData = path.join(dir, 'AppData', 'Roaming');
  const traces = path.join(appData, 'AutoClaw-official', opts?.layout ?? path.join('accounts', 'acct-1', 'runtime', 'traces'), 'sess-1');
  await fs.mkdir(traces, { recursive: true });
  const paths: string[] = [];
  for (const [name, lines] of Object.entries(files)) {
    const file = path.join(traces, name);
    await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');
    paths.push(file);
  }
  // MOLENS_APPDATA / LOCALAPPDATA 都隔离到临时目录：不隔离会把本机真实的 AutoClaw 数据读进来
  const env = { ...process.env, MOLENS_HOME: dir, MOLENS_APPDATA: appData, LOCALAPPDATA: path.join(dir, 'no-local') };
  return { dir, env, appData, traces, paths, stateFile: path.join(dir, 'autoclaw-state.json') };
}

test('AutoClaw 官方版：transcript 里 assistant 用量按「累计 → 当次增量」入账；trace/answer 不取', async t => {
  const fx = await fixture({
    'transcript-run-1.jsonl': [
      requestLine,
      assistant('e1', 1, 8670, 281, 214400),
      assistant('e2', 2, 11481, 1662, 437440),
      answerLine,
      assistant('e3', 3, 13340, 2629, 663232),
    ],
    'trace-run-1.jsonl': [traceNoise],
  });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));

  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 3, '只有 3 条 assistant 用量行（request / answer / trace 都不算）');
  assert.deepEqual(res.events.map(e => e.dedupeKey), ['autoclaw:e1', 'autoclaw:e2', 'autoclaw:e3']);
  assert.deepEqual(res.events.map(e => e.tokensIn), [8670, 11481 - 8670, 13340 - 11481], 'input 是累计值 ⇒ 取相邻差');
  assert.deepEqual(res.events.map(e => e.tokensOut), [281, 1662, 2629], 'output 是当次值，原样');
  assert.deepEqual(res.events.map(e => e.tokensCacheRead), [214400, 437440 - 214400, 663232 - 437440], 'cacheRead 是累计值 ⇒ 取相邻差');
  assert.deepEqual(res.events.map(e => e.tokensCacheWrite), [0, 0, 0]);
  assert.ok(res.events.every(e => e.source === 'autoclaw' && e.software === 'autoclaw' && e.model === 'zai_glm-5.3-flash'));
  assert.ok(res.events.every(e => e.sessionId === 'sess-1'));
  assert.deepEqual(res.events.map(e => e.time), [at(1), at(2), at(3)]);
  // 每行当次合计 = Δinput + ΔcacheRead = contextTokens（实测 299/299 行吻合）
  assert.equal(res.events[0].tokensIn + res.events[0].tokensCacheRead, 223070);
});

test('AutoClaw 官方版：游标切在两条用量之间时，回扫找回上一条累计值当基线（不把累计值当新用量）', async t => {
  const fx = await fixture({
    'transcript-run-1.jsonl': [
      requestLine,
      assistant('e1', 1, 8670, 281, 214400),
      assistant('e2', 2, 11481, 1662, 437440),
      assistant('e3', 3, 13340, 2629, 663232),
    ],
  });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const raw = await fs.readFile(fx.paths[0], 'utf8');
  const firstTwo = raw.split('\n').slice(0, 3).join('\n') + '\n';   // request + e1 + e2
  await fs.writeFile(fx.stateFile, JSON.stringify({ version: 2, files: { [fx.paths[0]]: Buffer.byteLength(firstTwo, 'utf8') } }), 'utf8');

  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1, '只读游标之后的 e3');
  const e3 = res.events[0];
  assert.equal(e3.dedupeKey, 'autoclaw:e3');
  assert.equal(e3.tokensIn, 13340 - 11481, 'input 增量以 e2 的累计 input 为基线');
  assert.equal(e3.tokensCacheRead, 663232 - 437440, 'cacheRead 增量以 e2 的累计值为基线');
});

test('AutoClaw 官方版：每个 run 文件各自从 0 累计（run 之间 cacheRead 会重置）', async t => {
  const fx = await fixture({
    'transcript-run-1.jsonl': [assistant('r1-e1', 1, 100, 10, 5000)],
    'transcript-run-2.jsonl': [assistant('r2-e1', 2, 200, 20, 300)],
  });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 2);
  const byKey = new Map(res.events.map(e => [e.dedupeKey, e]));
  assert.equal(byKey.get('autoclaw:r1-e1')?.tokensCacheRead, 5000);
  assert.equal(byKey.get('autoclaw:r2-e1')?.tokensCacheRead, 300, '新 run 的累计从 0 起算，不能被上一个 run 的累计值带偏');
  assert.equal(byKey.get('autoclaw:r2-e1')?.tokensIn, 200);
});

test('AutoClaw 旧版（~/.openclaw-autoclaw/agents）照读，不被官方版改动影响', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-autoclaw-legacy-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessions = path.join(dir, '.openclaw-autoclaw', 'agents', 'a1', 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const line = (input: number, output: number, cacheRead: number, id: string) => JSON.stringify({
    id, sessionId: 's-1', timestamp: 1798447722595,
    message: { role: 'assistant', model: 'glm-5', usage: { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead } },
  });
  await fs.writeFile(path.join(sessions, 'a.jsonl'), [line(5288, 26, 12032, 'r1'), line(4879, 107, 12511, 'r2')].join('\n') + '\n', 'utf8');
  const env = { ...process.env, MOLENS_HOME: dir, MOLENS_APPDATA: path.join(dir, 'no-appdata'), LOCALAPPDATA: path.join(dir, 'no-local') };
  const res = await autoclawAdapter.read({ stateFile: path.join(dir, 'autoclaw-state.json'), env });
  assert.equal(res.emitted, 2);
  assert.deepEqual(res.events.map(e => e.tokensIn), [5288, 4879], '旧版 input 是当次值，不取差');
  assert.deepEqual(res.events.map(e => e.tokensCacheRead), [12032, 12511 - 12032]);
});

test('AutoClaw 多文件：多账号 + 多会话 + 多 run 一次读全；再读只发新增；追加后只发追加行', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-autoclaw-multi-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const appData = path.join(dir, 'AppData', 'Roaming');
  const put = async (rel: string, lines: string[]) => {
    const file = path.join(appData, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');
    return file;
  };
  const a1 = 'AutoClaw-official/accounts/acct-A/runtime/traces';
  const a2 = 'AutoClaw-official/accounts/acct-B/runtime/traces';
  const f1 = await put(`${a1}/sess-1/transcript-run-1.jsonl`, [assistant('A1-s1-r1-e1', 1, 100, 10, 1000)]);
  const f2 = await put(`${a1}/sess-1/transcript-run-2.jsonl`, [assistant('A1-s1-r2-e1', 2, 200, 20, 500)]);
  const f3 = await put(`${a1}/sess-2/transcript-run-3.jsonl`, [assistant('A1-s2-r3-e1', 3, 300, 30, 800)]);
  const f4 = await put(`${a2}/sess-9/transcript-run-4.jsonl`, [assistant('A2-s9-r4-e1', 4, 400, 40, 1200)]);
  const env = { ...process.env, MOLENS_HOME: dir, MOLENS_APPDATA: appData, LOCALAPPDATA: path.join(dir, 'no-local') };
  const stateFile = path.join(dir, 'autoclaw-state.json');

  const first = await autoclawAdapter.read({ stateFile, env });
  assert.equal(first.ok, true);
  assert.equal(first.emitted, 4, '4 个文件各 1 条，一次读全（多账号、多会话、多 run）');
  assert.deepEqual(first.events.map(e => e.dedupeKey).sort(), ['autoclaw:A1-s1-r1-e1', 'autoclaw:A1-s1-r2-e1', 'autoclaw:A1-s2-r3-e1', 'autoclaw:A2-s9-r4-e1'].sort());
  assert.equal(Object.keys(first.state.files).length, 4, '游标逐文件记录');
  await fs.writeFile(stateFile, JSON.stringify(first.state), 'utf8');

  const second = await autoclawAdapter.read({ stateFile, env });
  assert.equal(second.emitted, 0, '文件没变 ⇒ 不重复发');
  await fs.writeFile(stateFile, JSON.stringify(second.state), 'utf8');

  // 往其中一个文件追加一条（模拟同一次 run 里又调了一次模型）
  await fs.appendFile(f1, assistant('A1-s1-r1-e2', 5, 150, 15, 1600) + '\n', 'utf8');
  const third = await autoclawAdapter.read({ stateFile, env });
  assert.equal(third.emitted, 1, '只有被追加的那个文件出新行');
  assert.equal(third.events[0].dedupeKey, 'autoclaw:A1-s1-r1-e2');
  assert.equal(third.events[0].tokensIn, 150 - 100);
  assert.equal(third.events[0].tokensCacheRead, 1600 - 1000);
  await fs.writeFile(stateFile, JSON.stringify(third.state), 'utf8');

  // 文件被截断/重写（比游标短）⇒ 从 0 重读
  await fs.writeFile(f3, [assistant('A1-s2-r3-e1', 3, 30, 3, 80)].join('\n') + '\n', 'utf8');
  const fourth = await autoclawAdapter.read({ stateFile, env });
  assert.equal(fourth.emitted, 1, '截断后按新文件从 0 重读');
  assert.equal(fourth.events[0].dedupeKey, 'autoclaw:A1-s2-r3-e1');
});

test('AutoClaw 发现式定位：目录不再写死（runtime 改名 / 账号目录换位置仍能找到）', async t => {
  const fx = await fixture({ 'transcript-run-1.jsonl': [assistant('e1', 1, 100, 10, 500)] }, { layout: path.join('accounts', 'acct-9', 'data', 'traces') });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1, 'accounts/<id>/data/traces 下也能发现（不依赖 runtime 这个目录名）');
  assert.equal(res.events[0].tokensCacheRead, 500);
});

test('AutoClaw 格式再变：带 usage 但认不出形状 ⇒ 报错且不推进该文件游标（不静默丢数）', async t => {
  const changed = JSON.stringify({
    committedAt: at(1), entryId: 'e1', entryType: 'assistant', sessionId: 'sess-1',
    payload: { data: { model: { model: 'm' }, usage: { promptTokens: 100, completionTokens: 10, cachedTokens: 500 } } },
  });
  const fx = await fixture({ 'transcript-run-1.jsonl': [changed] });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, false, '认不出用量行必须报错（来源表显示采集失败），不能当「0 条」静默过去');
  assert.match(String(res.error), /格式无法识别/);
  assert.equal(res.state.files[fx.paths[0]], undefined, '该文件游标不推进 ⇒ 适配器更新后会重采，不丢数据');
});

test('AutoClaw：同一个文件里累计值回退（一个文件装了两轮 run）⇒ 按新一轮从 0 起算', async t => {
  const fx = await fixture({
    'transcript-run-1.jsonl': [
      assistant('e1', 1, 100, 10, 1000),
      assistant('e2', 2, 150, 20, 1600),
      assistant('e3', 3, 40, 5, 300),      // 新一轮：累计重置
      assistant('e4', 4, 90, 8, 700),
    ],
  });
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const res = await autoclawAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 4);
  assert.deepEqual(res.events.map(e => e.tokensCacheRead), [1000, 600, 300, 400], '回退后的第一条按本轮首个值计，而不是 0');
  assert.deepEqual(res.events.map(e => e.tokensIn), [100, 50, 40, 50]);
});
