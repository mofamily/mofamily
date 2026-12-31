// 商汤小浣熊 适配器测试（2026-12-28）：真实落盘格式的解析与口径
// 全部在临时目录里造样本，不读本机真实数据、不写生产目录。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { xiaohuanxiongAdapter, modelFromHeaderBefore } from '../src/core/sources/adapters/xiaohuanxiong.ts';

interface Fixture {
  dir: string;
  env: NodeJS.ProcessEnv;
  stateFile: string;
  write: (sessionId: string, lines: unknown[]) => Promise<string>;
}

async function fixture(): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-xhx-test-'));
  const env: NodeJS.ProcessEnv = { ...process.env, MOLENS_HOME: dir };
  const write = async (sessionId: string, lines: unknown[]) => {
    const folder = path.join(dir, '.office-raccoon', 'agent', 'sessions', sessionId);
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, 'session.jsonl');
    await fs.writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    return file;
  };
  return { dir, env, stateFile: path.join(dir, 'xiaohuanxiong-state.json'), write };
}

/** 小浣熊现役格式的一行请求头（模型名在这里，不在用量行上）。 */
function headerRow(model: string, seq = 1) {
  return {
    type: 'request/header', seq, time: 1798356077257,
    data: { turn: 1, step: 1, header: { config: { provider: 'openai', model, maxOutputTokens: 100000 }, system: 'x' } },
  };
}

/** 小浣熊现役格式的一行用量（真实一次模型调用）。 */
function assistantRow(opts: { seq: number; time: number; prompt: number; completion: number }) {
  return {
    type: 'assistant/message', seq: opts.seq, time: opts.time,
    data: {
      turn: 1, step: 1,
      message: {
        role: 'assistant', content: '回复',
        usage: { prompt_tokens: opts.prompt, completion_tokens: opts.completion, total_tokens: opts.prompt + opts.completion },
      },
    },
    modelRound: 1,
  };
}

test('小浣熊：用量行取 prompt/completion，模型名取自 request/header 行', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fx.write('sess-1', [
    { type: 'session', version: 1, id: '01a2b660-0852-72e7-b41a-8778d1bf3ce6', createdAt: 1798356076695, cwd: 'g:\\work' },
    headerRow('sn-sensenova-6-9-flash'),
    assistantRow({ seq: 17, time: 1798356081282, prompt: 15862, completion: 147 }),
  ]);

  const res = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.emitted, 1);
  const event = res.events[0];
  assert.equal(event.software, 'xiaohuanxiong');
  assert.equal(event.source, 'xiaohuanxiong');
  assert.equal(event.model, 'sn-sensenova-6-9-flash');
  assert.equal(event.tokensIn, 15862);
  assert.equal(event.tokensOut, 147);
  assert.equal(event.sessionId, '01a2b660-0852-72e7-b41a-8778d1bf3ce6');
  assert.equal(event.time, new Date(1798356081282).toISOString());
  assert.equal(event.stableKey, '01a2b660-0852-72e7-b41a-8778d1bf3ce6:17');
});

test('小浣熊：非用量行不造事件，也不算「疑似协议变化」（游标照常推进）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  await fx.write('sess-2', [
    { type: 'session', version: 1, id: 'sess-2', createdAt: 1 },
    { type: 'tool/call', seq: 3, time: 2, data: { message: { role: 'assistant', tool_calls: [{ id: 'c1' }] } } },
    { type: 'tool/result', seq: 4, time: 3, data: { message: { role: 'tool', content: '输出' } } },
    { type: 'request/context', seq: 5, time: 4, data: { provider: 'openai', model: 'sn-sensenova-6-9-flash', tokenLimit: 393600 } },
    headerRow('sn-sensenova-6-9-flash', 6),
    assistantRow({ seq: 7, time: 1798356081282, prompt: 10, completion: 2 }),
  ]);

  const res = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1, '只有 assistant/message 是一次真实调用');
  assert.equal(res.events[0].model, 'sn-sensenova-6-9-flash');
  // 游标必须推进到文件末尾（否则每轮都重读 28MB 的会话文件）
  const state = res.state as { files: Record<string, number> };
  const offset = Object.values(state.files)[0];
  const file = path.join(fx.dir, '.office-raccoon', 'agent', 'sessions', 'sess-2', 'session.jsonl');
  const size = (await fs.stat(file)).size;
  assert.equal(offset, size, '游标应推进到文件末尾');
});

test('小浣熊：游标切在 header 与用量行之间时，回扫文件找回模型名', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const file = await fx.write('sess-3', [
    { type: 'session', version: 1, id: 'sess-3', createdAt: 1 },
    headerRow('sn-minimax-m4'),
    assistantRow({ seq: 9, time: 1798356081282, prompt: 100, completion: 20 }),
  ]);
  // 先读一次把 header 消费掉，再模拟「只读用量行」的增量场景
  const first = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(first.emitted, 1);
  const state = first.state as { files: Record<string, number> };
  const headerEnd = state.files[file];
  // 把游标退回到 header 行之后、用量行之前 ⇒ 这一行读不到 header
  const raw = await fs.readFile(file, 'utf8');
  const lines = raw.split('\n');
  const cut = Buffer.byteLength(lines.slice(0, 2).join('\n') + '\n', 'utf8');
  state.files[file] = cut;
  await fs.writeFile(fx.stateFile, JSON.stringify({ version: 2, files: state.files }), 'utf8');

  const second = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(second.emitted, 1);
  assert.equal(second.events[0].model, 'sn-minimax-m4', '模型名应当靠回扫找回');
  assert.ok(headerEnd > cut);
});

test('小浣熊：含中文的多字节文件增量读时，按 UTF-8 字节定位行首（回扫模型名不丢）', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  const header = {
    type: 'request/header', seq: 1, time: 1798356077257,
    data: { turn: 1, step: 1, header: { config: { provider: 'openai', model: 'sn-sensenova-6-9-flash' }, system: '这是很长的中文系统提示词，用来制造多字节偏移。'.repeat(20) } },
  };
  const file = await fx.write('sess-cn', [
    { type: 'session', version: 1, id: 'sess-cn', createdAt: 1 },
    header,
    assistantRow({ seq: 9, time: 1798356081282, prompt: 100, completion: 20 }),
  ]);
  // 游标切在 header 之后、用量行之前：本块只有用量行，模型名必须靠回扫找 header
  const raw = await fs.readFile(file, 'utf8');
  const cut = Buffer.byteLength(raw.split('\n').slice(0, 2).join('\n') + '\n', 'utf8');
  await fs.writeFile(fx.stateFile, JSON.stringify({ version: 2, files: { [file]: cut } }), 'utf8');
  const res = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 1);
  assert.equal(res.events[0].model, 'sn-sensenova-6-9-flash', '行首必须按字节推进（字符偏移会让回扫切错字节）');
});

test('小浣熊：回扫找不到 header 时如实记 unknown（不猜模型）', () => {
  const bytes = Buffer.from(JSON.stringify({ type: 'tool/call', seq: 1 }) + '\n', 'utf8');
  assert.equal(modelFromHeaderBefore(bytes, bytes.length), null);
});

test('小浣熊：旧格式副本目录（agent/log/sessions）不读——同一批会话会重复计算', async t => {
  const fx = await fixture();
  t.after(() => fs.rm(fx.dir, { recursive: true, force: true }));
  // 造一个旧格式副本目录
  const oldDir = path.join(fx.dir, '.office-raccoon', 'agent', 'log', 'sessions');
  await fs.mkdir(oldDir, { recursive: true });
  await fs.writeFile(path.join(oldDir, '01a2b660.jsonl'), JSON.stringify({
    schema_version: 'box-agent-session-trace/v1', event: 'llm.response', session_id: '01a2b660',
    llm_call_id: 'call-1', timestamp: '2026-12-19T10:22:15.237Z',
    data: { provider: 'openai', model: 'sn-sensenova-6-9-flash', usage: { prompt_tokens: 182, completion_tokens: 13, total_tokens: 195, cached_tokens: 0 } },
  }) + '\n', 'utf8');

  const res = await xiaohuanxiongAdapter.read({ stateFile: fx.stateFile, env: fx.env });
  assert.equal(res.emitted, 0, '旧副本不读');
  assert.equal(res.rows, 0);
});
