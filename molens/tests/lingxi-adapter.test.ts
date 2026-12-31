// WPS 灵犀 适配器（2026-12-28 按真实落盘格式）
// 真实格式：type:"component.end"，用量在 content.full_content.usage，**没有 model、没有缓存字段**。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lingxiAdapter, lingxiEventFromRow } from '../src/core/sources/adapters/lingxi.ts';

/** 造一条真实结构的 WPS rollout 行。 */
function wpsRow(opts: { id: number; input: number; output: number; time: number; session?: string }): Record<string, unknown> {
  return {
    id: opts.id, session_id: opts.session ?? '12136392227750120', group_id: 12136392268447960,
    type: 'component.end',
    content: {
      full_content: {
        request_kind: 'chat', status: 'completed',
        usage: { input_tokens: opts.input, output_tokens: opts.output, total_tokens: opts.input + opts.output },
        usage_available: true,
        context: { tokens: opts.input + opts.output, limit: 1048576, compaction_limit: 350000 },
      },
      group_id: 12136392268447960, id: String(opts.id - 1000), parent_id: '12136392268447960',
      run_id: '12136392268447960', type: 'c_token_usage',
    },
    status: 0, create_time: opts.time,
  };
}

test('WPS 灵犀：按真实格式取用量；没有模型名就如实记 unknown，没有缓存就留 null', () => {
  const row = wpsRow({ id: 776729114689145100, input: 21277, output: 74, time: 1794645851871 });
  const event = lingxiEventFromRow(row);
  assert.ok(event);
  assert.equal(event.tokensIn, 21277);
  assert.equal(event.tokensOut, 74);
  assert.equal(event.time, '2026-11-14T08:44:11.871Z');
  assert.equal(event.model, 'unknown', '落盘没有模型名 ⇒ 如实记 unknown，不猜');
  assert.equal(event.tokensCacheRead, null, '落盘没有缓存字段 ⇒ 如实留 null');
  assert.equal(event.stableKey, 'lingxi:776729114689145100', '稳定行键 = 这一行的 id');
  assert.equal(event.sessionId, '12136392227750120');
});

test('WPS 灵犀：不是用量行的行不产出事件（component.start / user.input / run.end）', () => {
  for (const type of ['component.start', 'user.input', 'run.end', 'turn.end']) {
    assert.equal(lingxiEventFromRow({ ...wpsRow({ id: 1, input: 10, output: 1, time: 1 }), type }), null, `${type} 不该计入`);
  }
  // component.end 但没有 usage_available ⇒ 也不是用量行
  const noUsage = wpsRow({ id: 2, input: 10, output: 1, time: 1 });
  (noUsage.content as Record<string, unknown>).full_content = { request_kind: 'chat', status: 'completed' };
  assert.equal(lingxiEventFromRow(noUsage), null, '没有 usage_available ⇒ 不算用量行');
});

test('WPS 灵犀：整轮采集 —— 只入账 component.end 的用量行，游标推进到文件末尾', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-wps-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const accounts = path.join(dir, 'WPS 灵犀', 'app-server-data', 'state', 'accounts', 'acc-1', 'sessions', 's1');
  await fs.mkdir(accounts, { recursive: true });
  const file = path.join(accounts, 'rollout.jsonl');
  const lines = [
    JSON.stringify({ ...wpsRow({ id: 1, input: 100, output: 10, time: 1794645851871 }), type: 'component.start' }),
    JSON.stringify(wpsRow({ id: 2, input: 21277, output: 74, time: 1794645851872 })),
    JSON.stringify(wpsRow({ id: 3, input: 300, output: 30, time: 1794645851873 })),
    'not-json',
  ];
  await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');

  const env = { ...process.env, MOLENS_APPDATA: dir };
  const res = await lingxiAdapter.read({ stateFile: path.join(dir, 'lingxi-state.json'), env });
  assert.equal(res.emitted, 2, '只有两条 component.end 用量行');
  assert.equal(res.events.reduce((s, e) => s + (e.tokensIn ?? 0), 0), 21277 + 300);
  const state = res.state as { files: Record<string, number> };
  assert.equal(state.files[file], (await fs.stat(file)).size, '游标应推进到文件末尾');
});
