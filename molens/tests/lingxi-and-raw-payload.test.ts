// WPS 灵犀（lingxi）事件类型过滤 + 明细原始负载瘦身（2026-12-27）。
//
// 背景（详见 docs/molens/dev/多软件Token统计口径差异-补充取证与方案修正-2026-12-27 20-12-00.md）：
// WPS 灵犀的会话 trace 里 **5 类事件都带 usage**——llm.response（真实调用）/ llm.request（请求侧）/
// turn.end（整轮汇总）/ component.end（子 agent 汇总）/ tool.response（工具返回透传）。
// 旧口径用 findDict(row,'usage') 不看事件类型 ⇒ 汇总行被当成独立调用计入，当天整整多算一倍
// （实测：llm.response 183 次 26.77M + turn.end 7 次 26.67M = 190 次 53.45M，真实 ≈26.77M）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { LINGXI_SPEC } from '../src/core/sources/adapters/session-specs.ts';
import { makeSessionAdapter } from '../src/core/sources/adapters/session-specs.ts';

/** 造一条 lingxi trace 行（usage 放在 response.usage 里，与真实 trace 结构一致）。 */
function traceLine(event: string, ts: string, usage: Record<string, number> | null): string {
  return JSON.stringify({
    schema_version: 'box-agent-session-trace/v1',
    timestamp: ts,
    event,
    session_id: 'sess-1',
    model: 'sn-sensenova-6-9-flash',
    ...(usage ? { response: { usage } } : {}),
  });
}

test('lingxi 只认 llm.response：汇总/请求侧事件不计入调用', () => {
  const ts = '2026-12-27T11:53:22.233Z';
  const responses = [
    traceLine('llm.response', '2026-12-27T11:53:22.233Z', { input_tokens: 265296, output_tokens: 1226, cached_tokens: 261632 }),
    traceLine('llm.response', '2026-12-27T11:52:57.781Z', { input_tokens: 264368, output_tokens: 554, cached_tokens: 260608 }),
  ];
  // 汇总行（turn.end）= 该轮所有 response 之和；请求侧/子 agent/工具事件同样带 usage
  const turnEnd = traceLine('turn.end', '2026-12-27T11:53:26.580Z', { input_tokens: 529664, output_tokens: 1780, cached_tokens: 522240 });
  const llmRequest = traceLine('llm.request', '2026-12-27T11:52:20.124Z', { input_tokens: 264000, output_tokens: 500, cached_tokens: 260000 });
  const componentEnd = traceLine('component.end', '2026-12-27T11:30:11.636Z', { input_tokens: 16410844, output_tokens: 64647, cached_tokens: 15612416 });
  const toolResponse = traceLine('tool.response', '2026-12-27T11:52:30.000Z', { input_tokens: 4212171, output_tokens: 111594, cached_tokens: 0 });

  for (const line of [responses[0], responses[1], turnEnd, llmRequest, componentEnd, toolResponse]) {
    const row = JSON.parse(line) as Record<string, unknown>;
    const event = LINGXI_SPEC.extract(row, 'x.jsonl');
    if (row.event === 'llm.response') {
      assert.ok(event, 'llm.response 应当计入');
      assert.equal(event.tokensIn, (row.response as { usage: { input_tokens: number } }).usage.input_tokens);
    } else {
      assert.equal(event, null, `${row.event} 不该计入（汇总/请求侧事件）`);
    }
  }
});

test('lingxi 适配器整轮采集：只入账 llm.response，汇总行不再重复计量', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-lingxi-'));
  const sessionsDir = path.join(dir, 'sessions');
  await fs.mkdir(sessionsDir, { recursive: true });
  // 2026-12-28：lingxi 只管 WPS 灵犀自己（文件是 rollout.jsonl）；小浣熊已拆成独立适配器。
  const file = path.join(sessionsDir, 'sess-1.rollout.jsonl');
  const lines = [
    traceLine('llm.response', '2026-12-27T11:53:22.233Z', { input_tokens: 265296, output_tokens: 1226, cached_tokens: 261632 }),
    traceLine('llm.response', '2026-12-27T11:52:57.781Z', { input_tokens: 264368, output_tokens: 554, cached_tokens: 260608 }),
    traceLine('turn.end', '2026-12-27T11:53:26.580Z', { input_tokens: 529664, output_tokens: 1780, cached_tokens: 522240 }),
    traceLine('llm.request', '2026-12-27T11:52:20.124Z', { input_tokens: 264000, output_tokens: 500, cached_tokens: 260000 }),
  ];
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');

  const adapter = makeSessionAdapter({ ...LINGXI_SPEC, roots: () => [sessionsDir] });
  const ledger = await Ledger.open();
  const read = await adapter.read({ stateFile: path.join(dir, 'state.json'), file });
  assert.equal(read.events.length, 2, '只应有 2 条 llm.response');
  const sumIn = read.events.reduce((s, e) => s + (e.tokensIn ?? 0), 0);
  assert.equal(sumIn, 265296 + 264368, '入账输入应等于两次真实调用之和（不含 turn.end 的 529664）');
  assert.ok(sumIn < (265296 + 264368) * 2, '汇总行不得再被计入（否则会整整翻倍）');

  const written = await ledger.insertEvents(read.events);
  assert.equal(written.inserted, 2);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('账本一次性迁移：剔除 lingxi 汇总行，保留真实调用', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-lingxi-purge-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const keep = {
    software: 'lingxi', model: 'm', upstream: 'lingxi', source: 'lingxi',
    tokensIn: 100, tokensOut: 10, latencyMs: null, ok: true, category: null,
    time: '2026-12-27T11:53:22.233Z', schema_version: 1,
    rawPayload: traceLine('llm.response', '2026-12-27T11:53:22.233Z', { input_tokens: 100, output_tokens: 10 }),
  };
  const drop = {
    ...keep,
    tokensIn: 529664,
    time: '2026-12-27T11:53:26.580Z',
    rawPayload: traceLine('turn.end', '2026-12-27T11:53:26.580Z', { input_tokens: 529664, output_tokens: 1780 }),
  };
  const other = { ...keep, software: 'codearts', source: 'codearts', rawPayload: null };
  // 老账本里的行是**带原始负载**入库的（那时还没默认剔除）⇒ 迁移要能据此认出汇总行
  ledger.setKeepRawPayload(true);
  await ledger.insertEvents([keep, drop, other]);
  assert.equal(ledger.events({ days: 0, limit: 100 }).length, 3);
  const removed = await ledger.purgeLingxiAggregates();
  assert.equal(removed, 1, '只应删掉 turn.end 那一行');
  const left = ledger.events({ days: 0, limit: 100 });
  assert.equal(left.length, 2);
  assert.ok(left.some(r => r.source === 'lingxi' && r.tokens_in === 100), '真实调用要留着');
  assert.ok(left.some(r => r.source === 'codearts'), '别的来源不受影响');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('稳定行键 + upsert：上游把同一行更新了（token 补齐）⇒ 更新那一行，不新插一条', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-upsert-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const base = {
    software: 'zcode', model: 'glm-5.3', upstream: 'zcode', source: 'zcode',
    latencyMs: null, ok: true, category: null, schema_version: 1,
    stableKey: 'zcode:row-1',
  };
  // 第一次：请求在途（token 还是 0）
  const first = await ledger.insertEvents([{ ...base, tokensIn: 0, tokensOut: 0, time: '2026-12-27T10:00:00.000Z' }]);
  assert.equal(first.inserted, 1);
  // 第二次：上游把这一行补齐了（内容变了，但**行身份没变**）
  const second = await ledger.insertEvents([{ ...base, tokensIn: 1200, tokensOut: 300, time: '2026-12-27T10:00:05.000Z' }]);
  assert.equal(second.inserted, 0, '不是新增');
  assert.equal(second.updated, 1, '是更新');
  const rows = ledger.events({ days: 0, limit: 10 });
  assert.equal(rows.length, 1, '账本里仍是一行（一次请求不能被算两次）');
  assert.equal(rows[0].tokens_in, 1200, '内容已刷新为补齐后的值');
  assert.equal(rows[0].tokens_out, 300);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('没有稳定行键时：内容 hash 主键 + upsert ⇒ 重放不新增、内容更新才更新', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-upsert2-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const ev1 = {
    software: 'bridge', model: 'm', upstream: 'u', source: 'bridge',
    tokensIn: 10, tokensOut: 2, latencyMs: null, ok: true, category: null,
    time: '2026-12-27T10:00:00.000Z', schema_version: 1,
  };
  const first = await ledger.insertEvents([ev1]);
  assert.equal(first.inserted, 1);
  const replay = await ledger.insertEvents([ev1]);
  assert.equal(replay.inserted, 0, '重放不新增');
  assert.equal(replay.updated, 1, '重放是同内容的更新');
  assert.equal(ledger.events({ days: 0, limit: 10 }).length, 1, '行数不变');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('明细原始负载：默认不保留（与设置默认值一致）；可开启、可一次性瘦身', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-raw-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  const event = {
    software: 'workbuddy', model: 'm', upstream: 'workbuddy', source: 'workbuddy',
    tokensIn: 10, tokensOut: 2, latencyMs: 5, ok: true, category: null,
    time: '2026-12-27T11:53:22.233Z', schema_version: 1,
    rawPayload: '{"prompt":"这段原始负载可能有提示词片段"}',
  };
  // 默认不保留（原始负载占账本大头且可能含提示词；权威在源文件）
  await ledger.insertEvents([event]);
  const rows = ledger.events({ days: 0, limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].raw_payload, null, '默认不保留原始负载');
  assert.equal(ledger.rawPayloadBytes(), 0);

  // 开启 ⇒ 新采集写原始行
  ledger.setKeepRawPayload(true);
  await ledger.insertEvents([{ ...event, time: '2026-12-27T11:53:23.233Z' }]);
  const newer = ledger.events({ days: 0, limit: 10 }).find(r => r.time === '2026-12-27T11:53:23.233Z');
  assert.ok(newer?.raw_payload?.includes('提示词片段'), '开启后保留原始负载');
  assert.ok(ledger.rawPayloadBytes() > 0);

  // 一次性瘦身 ⇒ 清空已有原始行
  const changed = await ledger.stripRawPayload();
  assert.equal(changed, 1);
  assert.equal(ledger.rawPayloadBytes(), 0);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});
