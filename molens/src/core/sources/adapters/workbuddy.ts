// WorkBuddy 专用只读适配器（2026-12-24 修订）：读 ~/.workbuddy/projects/**/*.jsonl。
// 实测：184 个会话 jsonl 中 166 个含 providerData.rawUsage（prompt_tokens/completion_tokens/
// reasoning_tokens/cached_tokens），这是 WorkBuddy 真实用量主体；此前仅读 workbuddy.db
// session_usage（只有 3 行）导致严重漏采。只读、字节游标、dedupeKey 幂等，不与差额重复计数。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterResult } from './types.ts';

interface WorkBuddyState { version: number; files: Record<string, number>; }

export function locateWorkBuddyProjects(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(env.WORKBUDDY_DATA_DIR || home, '.workbuddy', 'projects');
}

async function listFiles(dir: string, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 6) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(full, out, depth + 1);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoOf(v: unknown): string | null {
  if (typeof v === 'number' && v > 1e11 && Number.isFinite(new Date(v).getTime())) return new Date(v).toISOString();
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

function parseLine(line: string): CallEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch { return null; }
  const provider = raw.providerData && typeof raw.providerData === 'object'
    ? raw.providerData as Record<string, unknown> : null;
  const message = raw.message && typeof raw.message === 'object' ? raw.message as Record<string, unknown> : null;
  const u = (provider?.rawUsage ?? message?.usage) as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') return null;
  const input = num(u.prompt_tokens) ?? num(u.input_tokens);
  const output = num(u.completion_tokens) ?? num(u.output_tokens);
  if (input === null && output === null) return null;
  const time = isoOf(raw.timestamp) ?? isoOf(provider?.timestamp) ?? isoOf(message?.timestamp);
  if (!time) return null;
  const detailsIn = u.prompt_tokens_details as Record<string, unknown> | undefined;
  const detailsOut = u.completion_tokens_details as Record<string, unknown> | undefined;
  const model = String(provider?.model ?? provider?.modelId ?? message?.model ?? 'unknown');
  const id = String(raw.id ?? raw.callId ?? `${time}:${model}:${input}:${output}`);
  return {
    software: 'workbuddy', model, upstream: 'workbuddy', source: 'workbuddy',
    tokensIn: input, tokensOut: output,
    tokensCacheRead: num(detailsIn?.cached_tokens) ?? num(u.prompt_cache_hit_tokens) ?? num(u.cached_tokens),
    tokensReasoning: num(u.reasoning_tokens) ?? num(detailsOut?.reasoning_tokens),
    latencyMs: null, ok: true, time, category: null,
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    dedupeKey: `wb:${String(raw.sessionId ?? '')}:${id}`,
    rawPayload: line.slice(0, 16_000),
    schema_version: 1,
  };
}

export const workbuddyAdapter: SourceAdapter = {
  id: 'workbuddy', label: 'WorkBuddy', granularity: 'single',
  capabilities: ['reasoningTokens', 'cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateWorkBuddyProjects(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  async collect({ ledger, stateFile, env = process.env }): Promise<AdapterResult> {
    const files = await listFiles(locateWorkBuddyProjects(env));
    if (!files.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
    let state: WorkBuddyState = { version: 1, files: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Partial<WorkBuddyState>;
      if (parsed?.files) state = { version: 1, files: parsed.files };
    } catch { /* 无状态：靠 dedupeKey 幂等 */ }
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
