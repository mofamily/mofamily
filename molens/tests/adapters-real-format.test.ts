// 2026-12-28 实测 16 款适配器时发现并修复的两处「字段/行过滤」偏差回归：
//   ① 千问：真实用量行是平铺字段（qwen-code.api_response），旧 extract 只从「字典」里取
//      cached_content_token_count / thoughts_token_count ⇒ 恒为 null（账本 367 条 tcr 全 0，
//      而实测 195 行有缓存命中、合计 11,654,457）。这里用真实行形状锁定缓存读 / 推理 token 能被取到。
//   ② 全 0 token 行不造事件（与 session-specs 的 buildEvent 同口径）：
//      Claude Code 的 `model:"<synthetic>"` 合成消息；AutoClaw 的 404 失败行 / delivery-mirror 镜像消息。
//      且跳过全 0 行时累计基线仍要照常更新，否则下一条的增量会算错。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QWEN_SPEC } from '../src/core/sources/adapters/session-specs.ts';
import { claudeAdapter } from '../src/core/sources/adapters/claude.ts';
import { autoclawAdapter } from '../src/core/sources/adapters/autoclaw.ts';

test('千问：真实平铺字段行能取到缓存读 / 推理 token / 耗时 / 模型（旧版只取到 input/output）', () => {
  // 形状取自本机 ~/.qwen/projects/*/chats/*.jsonl 的真实行（qwen-code.api_response）
  const row = {
    uuid: 'c2ef7bb5-a5b8-4567-a1f8-7918ed3ab745',
    sessionId: '11465b2a-a71e-4ca1-ae52-a546e76b2338',
    timestamp: '2026-05-22T09:12:33.221Z',
    type: 'assistant',
    systemPayload: {
      'event.name': 'qwen-code.api_response',
      response_id: 'chatcmpl-294526e0',
      model: 'coder-model',
      status_code: 200,
      duration_ms: 5472,
      input_token_count: 26599,
      output_token_count: 139,
      cached_content_token_count: 18024,
      thoughts_token_count: 22,
      tool_token_count: 0,
      total_token_count: 26738,
      prompt_id: '11465b2a-a71e-4ca1-ae52-a546e76b2338########0',
    },
  };
  const ev = QWEN_SPEC.extract(row, 'chat.jsonl');
  assert.ok(ev, '应产出事件');
  assert.equal(ev.tokensIn, 26599);
  assert.equal(ev.tokensOut, 139);
  assert.equal(ev.tokensCacheRead, 18024, '缓存读必须从平铺字段取到（旧版恒为 null）');
  assert.equal(ev.tokensReasoning, 22, '推理 token 必须从平铺字段取到（旧版恒为 null）');
  assert.equal(ev.latencyMs, 5472);
  assert.equal(ev.model, 'coder-model');
  assert.equal(ev.dedupeKey, 'qwen:c2ef7bb5-a5b8-4567-a1f8-7918ed3ab745', '去重键仍是 qwen:<row.uuid>（与旧账本一致，重采不造重复行）');
  // 缓存读不能超过输入（qwen 口径：input 已含 cached）
  assert.ok((ev.tokensCacheRead ?? 0) <= ev.tokensIn, '缓存读 ≤ 输入');
});

test('Claude Code：`<synthetic>` 全 0 token 行不造事件；真实用量行照常入账', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-claude-zero-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'projects', 'G--demo');
  await fs.mkdir(proj, { recursive: true });
  const lines = [
    // 本机实测形状：model 为 <synthetic>、四类 token 全 0
    JSON.stringify({
      type: 'assistant', uuid: 'syn-1', timestamp: '2026-11-08T05:14:21.941Z', sessionId: 'cs-1',
      message: { model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }),
    JSON.stringify({
      type: 'assistant', uuid: 'real-1', timestamp: '2026-11-08T05:15:00.000Z', sessionId: 'cs-1',
      message: { model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } },
    }),
    // 只有缓存写的行也不算全 0（保留）
    JSON.stringify({
      type: 'assistant', uuid: 'cw-1', timestamp: '2026-11-08T05:16:00.000Z', sessionId: 'cs-1',
      message: { model: 'claude-sonnet-4', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 500 } },
    }),
  ];
  await fs.writeFile(path.join(proj, 's1.jsonl'), lines.join('\n') + '\n', 'utf8');
  const res = await claudeAdapter.read({ stateFile: path.join(dir, 'claude-state.json'), env: { CLAUDE_DATA_DIR: dir } as NodeJS.ProcessEnv });
  assert.equal(res.ok, true);
  assert.deepEqual(res.events.map(e => e.dedupeKey), ['claude:cs-1:real-1', 'claude:cs-1:cw-1'], '全 0 的 <synthetic> 行被跳过');
  const real = res.events[0];
  assert.equal(real.tokensIn, 100);
  assert.equal(real.tokensCacheRead, 30);
  assert.equal(real.tokensCacheWrite, 10);
  assert.equal(res.events[1].tokensCacheWrite, 500, '只有缓存写的行仍然入账');
});

const at = (sec: number) => `2026-12-28T12:${String(sec).padStart(2, '0')}:00.000Z`;

function neutralAssistant(entryId: string, seq: number, input: number, output: number, cacheRead: number, model = 'zai_glm-5.3-flash'): string {
  return JSON.stringify({
    committedAt: at(seq), entryId, entryType: 'assistant', sessionId: 'sess-1', runId: 'run-1', sessionSeq: seq,
    payload: { data: { model: { model }, usage: { cacheRead, cacheWrite: 0, input, output } }, schemaVersion: 'neutral-session-entry-v2' },
  });
}

test('AutoClaw：全 0 token 的失败/镜像行不造事件，但累计基线照常重置（下一条增量仍正确）', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-autoclaw-zero-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const appData = path.join(dir, 'AppData', 'Roaming');
  const traces = path.join(appData, 'AutoClaw-official', 'accounts', 'acct-1', 'runtime', 'traces', 'sess-1');
  await fs.mkdir(traces, { recursive: true });
  const lines = [
    neutralAssistant('e1', 1, 1000, 50, 200),
    neutralAssistant('e2-zero', 2, 0, 0, 0),          // 失败 / 镜像行：四类 token 全 0 ⇒ 不造事件
    neutralAssistant('e3', 3, 1500, 60, 900),          // 新 run 的累计值（从 0 重新累计）
  ];
  await fs.writeFile(path.join(traces, 'transcript-run-1.jsonl'), lines.join('\n') + '\n', 'utf8');
  const env = { ...process.env, MOLENS_HOME: dir, MOLENS_APPDATA: appData, LOCALAPPDATA: path.join(dir, 'no-local') };
  const res = await autoclawAdapter.read({ stateFile: path.join(dir, 'autoclaw-state.json'), env });
  assert.equal(res.emitted, 2, '全 0 行被跳过');
  assert.deepEqual(res.events.map(e => e.dedupeKey), ['autoclaw:e1', 'autoclaw:e3']);
  assert.equal(res.events[0].tokensIn, 1000);
  assert.equal(res.events[0].tokensCacheRead, 200);
  assert.equal(res.events[1].tokensIn, 1500, '全 0 行已把累计基线重置为 0 ⇒ e3 的输入增量是 1500（不是 1500−1000）');
  assert.equal(res.events[1].tokensCacheRead, 900, 'e3 的缓存读增量是 900（不是 900−200）');
});
