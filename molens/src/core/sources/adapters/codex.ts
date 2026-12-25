// Codex 专用只读适配器（P2 实测后接入）：读 ~/.codex/sessions/**/*.jsonl。
// 实测结构：{ timestamp, type, payload: { session_id, turn_id, response_id,
//   usage: { input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens, reasoning_output_tokens } } }
// 精确单次 usage，含缓存读/写与推理 token；只读、字节游标、dedupeKey 幂等。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterResult } from './types.ts';

interface CodexState { version: number; files: Record<string, number>; }

export function locateCodexSessions(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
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

function parseLine(line: string): CallEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch { return null; }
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
  async collect({ ledger, stateFile, env = process.env }): Promise<AdapterResult> {
    const files = await listJsonl(locateCodexSessions(env));
    if (!files.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
    let state: CodexState = { version: 1, files: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Partial<CodexState>;
      if (parsed && typeof parsed === 'object' && parsed.files) state = { version: 1, files: parsed.files };
    } catch { /* 无状态：从 0 开始，靠 dedupeKey 防重复 */ }

    const events: CallEvent[] = [];
    for (const file of files) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      let offset = state.files[file] ?? 0;
      if (offset > bytes.length) offset = 0;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue;
      for (const line of chunk.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
        const event = parseLine(line.trim());
        if (event) events.push(event);
      }
      state.files[file] = offset + lastNewline + 1;
    }
    const written = await ledger.insertEvents(events);
    await atomicWrite(stateFile, JSON.stringify(state, null, 2));
    return { ok: true, emitted: events.length, inserted: written.inserted, duplicates: written.duplicates, rows: files.length };
  },
};
