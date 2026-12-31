// WPS 灵犀 适配器（2026-12-28 按**真实落盘格式**重写）
//
// 真实格式（实测 %APPDATA%\WPS 灵犀\app-server-data\state\accounts\*\sessions\*\rollout.jsonl，3,263 行）：
//   {"id":776729114689145100,"session_id":"12136392227750120","group_id":...,"type":"component.end",
//    "content":{"full_content":{"request_kind":"chat","status":"completed",
//                "usage":{"input_tokens":21277,"output_tokens":74,"total_tokens":21351},
//                "usage_available":true,
//                "context":{"tokens":21351,"limit":1048576,...}},
//                "type":"c_token_usage",...},
//    "status":0,"create_time":1794645851871}
//
// ⇒ 用量行 = `type:"component.end"` 且 `content.full_content.usage_available` 为真的行（实测 383 行里有 usage 的那些）；
//    `create_time` 是 epoch 毫秒；`id` 是这一行的稳定身份（⇒ 用作 stableKey，重采不会重复）。
//
// ⚠️ **落盘里没有模型名**（实测 3,263 行 0 处 model 字段），也**没有缓存 token**
//    ⇒ model 如实记 'unknown'、缓存如实留 null（不猜、不编）。
//    （文档里曾写的「WPS 灵犀 5 类事件都带 usage / 有模型名 / 有缓存读」其实是
//      **商汤小浣熊的旧格式** box-agent-session-trace/v1 被错记成 WPS —— 已更正。）

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { readCursorState, safeAdvanceOffset } from './state.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { appDataOf } from '../env-paths.ts';

export function locateLingxiAccounts(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(appDataOf(env), 'WPS 灵犀', 'app-server-data', 'state', 'accounts');
}

async function listRolloutFiles(env: NodeJS.ProcessEnv): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.name.endsWith('rollout.jsonl')) out.push(full);
    }
  };
  await walk(locateLingxiAccounts(env), 0);
  return out.sort();
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 用量行 → 事件；不是用量行返回 null。
 *  opts.rawId：从原始行文本无损提取的 id（P2-8）。WPS 的 id 是 18 位大整数，JSON.parse 会按双精度舍入
 *  （776729114689145136 → 776729114689145100）⇒ stableKey/dedupeKey 每行都变、重采重复入账；
 *  传入原始文本里的数字串即可保持稳定身份。 */
export function lingxiEventFromRow(row: Record<string, unknown>, opts?: { rawId?: string | null }): CallEvent | null {
  if (row.type !== 'component.end') return null;
  const content = row.content && typeof row.content === 'object' ? row.content as Record<string, unknown> : null;
  const full = content?.full_content && typeof content.full_content === 'object'
    ? content.full_content as Record<string, unknown> : null;
  if (!full || full.usage_available !== true) return null;
  const usage = full.usage && typeof full.usage === 'object' ? full.usage as Record<string, unknown> : null;
  if (!usage) return null;
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  if (input === null && output === null) return null;
  const time = typeof row.create_time === 'number' ? new Date(row.create_time).toISOString() : null;
  if (!time) return null;
  const rawId = opts?.rawId && /^\d+$/.test(opts.rawId) ? opts.rawId : null;
  const rowId = rawId ?? (row.id === undefined || row.id === null ? null : String(row.id));
  const sessionId = row.session_id === undefined || row.session_id === null ? null : String(row.session_id);
  return {
    software: 'lingxi', model: 'unknown', upstream: 'lingxi', source: 'lingxi',
    tokensIn: input ?? 0, tokensOut: output ?? 0,
    tokensCacheRead: null,      // 落盘没有缓存字段 ⇒ 如实留 null
    tokensCacheWrite: null,
    latencyMs: null, ok: true, time, category: null,
    sessionId,
    // 稳定行键：这一行的 id（重采/内容补齐都不会新插一行）
    stableKey: rowId ? `lingxi:${rowId}` : `lingxi:${time}:${input ?? 0}:${output ?? 0}`,
    dedupeKey: `lingxi:${rowId ?? `${time}:${input ?? 0}:${output ?? 0}`}`,
    rawPayload: JSON.stringify(row).slice(0, 16_000),
    schema_version: 1,
  };
}

export const lingxiAdapter: SourceAdapter = {
  id: 'lingxi', label: 'WPS 灵犀', granularity: 'single',
  capabilities: ['sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateLingxiAccounts(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：rollout 文件集合的 mtime+size 哈希（文件没变就没有新数据）。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    return fingerprintOfFiles(await listRolloutFiles(env));
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const files = await listRolloutFiles(env);
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const state = await readCursorState(stateFile);
    const knownFiles = Object.keys(state.files).length;
    const hits = knownFiles > 0 ? files.filter(file => file in state.files).length : 0;
    const pathsChanged = knownFiles > 0 && hits === 0;
    const events: CallEvent[] = [];
    let stalled = false;
    for (const file of files) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      let offset = state.files[file] ?? 0;
      if (offset > bytes.length) offset = 0;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue;
      const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
      let suspicious = 0;
      let emittedFromFile = 0;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row: Record<string, unknown>;
        try { row = JSON.parse(trimmed) as Record<string, unknown>; }
        catch { continue; }
        if (!row || typeof row !== 'object') continue;
        if (row.type !== 'component.end') continue;      // 不是用量行
        // 顶层 id 是 15 位以上大整数时 JSON.parse 已舍入 ⇒ 从原始行文本正则提取无损 id（P2-8）
        const rawId = /"id"\s*:\s*(\d{15,})/.exec(trimmed)?.[1] ?? null;
        const event = lingxiEventFromRow(row, { rawId });
        if (!event) {
          // component.end 是 UI 组件结束事件（c_custom 等类型），不带 usage 属正常；
          // 只有「带 usage 字段却取不出用量」才疑似协议变化（否则纯组件事件的文件游标会卡在 0）。
          const full = row.content && typeof row.content === 'object'
            ? (row.content as Record<string, unknown>).full_content as Record<string, unknown> | undefined : undefined;
          const hasUsage = full?.usage_available === true || full?.usage !== undefined;
          if (hasUsage) suspicious++;
          continue;
        }
        events.push(event);
        emittedFromFile++;
      }
      const nextOffset = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
      if (nextOffset === offset && suspicious > 0 && emittedFromFile === 0) stalled = true;
      state.files[file] = nextOffset;
    }
    return { ok: true, emitted: events.length, rows: files.length, events, state, pathsChanged, stalled };
  },
};
