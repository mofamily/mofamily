// Codex 专用只读适配器（P2 实测后接入）：读 ~/.codex/sessions/**/*.jsonl。
// 实测结构：{ timestamp, type, payload: { session_id, turn_id, response_id,
//   usage: { input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, reasoning_output_tokens } } }
// 精确单次 usage，含缓存读/写与推理 token；只读、字节游标、dedupeKey 幂等。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf, appDataOf } from '../env-paths.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';

/** 定位 Codex 会话目录（CODEX_DATA_DIR 覆盖优先，否则 ~/.codex/sessions）。 */
export function locateCodexSessions(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.CODEX_DATA_DIR ? path.join(env.CODEX_DATA_DIR, 'sessions') : path.join(home, '.codex', 'sessions');
}

async function listJsonl(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    else if (e.isDirectory()) out.push(...await listJsonl(full));
  }
  return out.sort();
}

/** 单行解析：`payload.usage`（input/output/cached/cache_write/reasoning）→ 事件。 */
function parseLine(raw: Record<string, unknown>, line: string): CallEvent | null {
  const payload = raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
    ? raw.payload as Record<string, unknown> : null;
  if (!payload) return null;
  const usage = (payload.usage ?? payload.turn_token_usage) as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== 'object') return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  if (input === null && output === null) return null;
  const time = typeof raw.timestamp === 'string' && !Number.isNaN(new Date(raw.timestamp).getTime())
    ? new Date(raw.timestamp).toISOString() : new Date().toISOString();
  const sessionId = String(payload.session_id ?? payload.thread_id ?? '');
  const key = String(payload.response_id ?? payload.turn_id ?? '');
  return {
    software: 'codex', model: String(payload.model ?? 'unknown'), upstream: 'codex', source: 'codex',
    tokensIn: input, tokensOut: output,
    tokensCacheRead: num(usage.cached_input_tokens),
    tokensCacheWrite: num(usage.cache_write_input_tokens),
    tokensReasoning: num(usage.reasoning_output_tokens),
    latencyMs: null, ok: true, time, category: null,
    sessionId: sessionId || null,
    dedupeKey: `codex:${sessionId}:${key}:${input}:${output}`,
    rawPayload: line.slice(0, 32_000),
    schema_version: 1,
  };
}

export const codexAdapter: SourceAdapter = {
  id: 'codex',
  label: 'Codex',
  granularity: 'single',
  capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateCodexSessions(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：会话文件集合的 mtime+size 哈希。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    return fingerprintOfFiles(await listJsonl(locateCodexSessions(env)));
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const files = await listJsonl(locateCodexSessions(env));
    const read = await readJsonlIncremental({
      files,
      stateFile,
      parse: (row, line) => parseLine(row, line),
      isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
    });
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
    };
  },
};
