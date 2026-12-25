// 参数化 JSONL 会话用量适配器引擎（2026-12-24）：每款软件一份提取规则，
// 统一只读、字节游标、dedupeKey 幂等、只入账非零 token 的真实用量行。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterResult } from './types.ts';

export interface SessionSpec {
  id: string;
  label: string;
  roots(env?: NodeJS.ProcessEnv): string[];
  /** 递归匹配文件后缀与路径片段。 */
  match(file: string): boolean;
  extract(row: Record<string, unknown>, file: string): CallEvent | null;
  capabilities: SourceAdapter['capabilities'];
  stateKey?: string;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function iso(v: unknown): string | null {
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  if (typeof v === 'number' && v > 1e11 && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

function findDict(root: Record<string, unknown>, keyTest: (k: string) => boolean, depth = 0): Record<string, unknown> | null {
  if (depth > 5) return null;
  for (const [k, v] of Object.entries(root)) {
    if (keyTest(k) && v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const found = findDict(v as Record<string, unknown>, keyTest, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findScalar(root: Record<string, unknown>, keyTest: (k: string) => boolean, depth = 0): unknown {
  if (depth > 5) return undefined;
  for (const [k, v] of Object.entries(root)) {
    if (keyTest(k) && (typeof v === 'string' || typeof v === 'number')) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const found = findScalar(v as Record<string, unknown>, keyTest, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function buildEvent(opts: {
  spec: SessionSpec; model: string; time: string; input: number | null; output: number | null;
  cacheRead?: number | null; cacheWrite?: number | null; reasoning?: number | null;
  latencyMs?: number | null; costAmount?: number | null; ok?: boolean; category?: string | null;
  sessionId?: string | null; dedupe: string; raw: Record<string, unknown>;
}): CallEvent | null {
  const input = opts.input ?? 0;
  const output = opts.output ?? 0;
  if (input + output + (opts.cacheRead ?? 0) + (opts.cacheWrite ?? 0) <= 0) return null; // 不造 0 token 噪音
  return {
    software: opts.spec.id, model: opts.model || 'unknown', upstream: opts.spec.id, source: opts.spec.id,
    tokensIn: input, tokensOut: output,
    tokensCacheRead: opts.cacheRead ?? null, tokensCacheWrite: opts.cacheWrite ?? null,
    tokensReasoning: opts.reasoning ?? null,
    latencyMs: opts.latencyMs ?? null, ok: opts.ok ?? true, time: opts.time, category: opts.category ?? null,
    sessionId: opts.sessionId ?? null, dedupeKey: `${opts.spec.id}:${opts.dedupe}`,
    rawPayload: JSON.stringify(opts.raw).slice(0, 16_000), schema_version: 1,
  };
}

async function listFiles(dir: string, match: (f: string) => boolean, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 7) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await listFiles(full, match, out, depth + 1);
    else if (e.isFile() && match(full)) out.push(full);
  }
  return out;
}

export function makeSessionAdapter(spec: SessionSpec): SourceAdapter {
  return {
    id: spec.id, label: spec.label, granularity: 'single', capabilities: spec.capabilities,
    async locate(env = process.env) {
      for (const root of spec.roots(env)) {
        if ((await fs.stat(root).catch(() => null))?.isDirectory()) return root;
      }
      return null;
    },
    async collect({ ledger, stateFile, env = process.env }): Promise<AdapterResult> {
      const files: string[] = [];
      for (const root of spec.roots(env)) {
        await listFiles(root, spec.match, files);
      }
      if (!files.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
      let state: { version: number; files: Record<string, number> } = { version: 1, files: {} };
      try {
        const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { files?: Record<string, number> };
        if (parsed?.files) state = { version: 1, files: parsed.files };
      } catch { /* 无状态：靠 dedupeKey 防重复 */ }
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
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            const event = spec.extract(parsed as Record<string, unknown>, file);
            if (event) events.push(event);
          } catch { /* 坏行跳过 */ }
        }
        state.files[file] = offset + lastNewline + 1;
      }
      const written = await ledger.insertEvents(events);
      await atomicWrite(stateFile, JSON.stringify(state, null, 2));
      return { ok: true, emitted: events.length, inserted: written.inserted, duplicates: written.duplicates, rows: files.length };
    },
  };
}

const HOME = (env?: NodeJS.ProcessEnv) => env?.HOME || os.homedir();
const APPDATA = (env?: NodeJS.ProcessEnv) => env?.APPDATA || path.join(HOME(env), 'AppData', 'Roaming');

export const CODEARTS_SPEC: SessionSpec = {
  id: 'codearts', label: 'CodeArts', capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.codearts', 'kernel', 'sessions')],
  match: f => f.endsWith('history.jsonl'),
  extract(row, file) {
    const u = row.token_usage as Record<string, unknown> | undefined;
    if (!u || typeof u !== 'object') return null;
    const time = iso(row.timestamp);
    if (!time) return null;
    const model = String((row.model_ref as Record<string, unknown> | undefined)?.model_id ?? 'unknown');
    const id = String(row.id ?? `${time}:${model}:${u.total_tokens}`);
    return buildEvent({
      spec: CODEARTS_SPEC, model, time,
      input: num(u.prompt_tokens), output: num(u.completion_tokens),
      cacheRead: num(u.cached_tokens), reasoning: num(u.reasoning_tokens),
      sessionId: path.basename(path.dirname(file)) || null,
      dedupe: id, raw: row,
    });
  },
};

export const QWEN_SPEC: SessionSpec = {
  id: 'qwen', label: '千问', capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.qwen', 'projects')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const u = findDict(row, k => k === 'token_usage' || k === 'usage' || k.includes('token_count') && k.endsWith('count'));
    const input = num(u?.input_token_count) ?? num(findScalar(row, k => k === 'input_token_count'));
    const output = num(u?.output_token_count) ?? num(findScalar(row, k => k === 'output_token_count'));
    const time = iso(row.timestamp) ?? iso(findScalar(row, k => k === 'timestamp'));
    if (!time || (input === null && output === null)) return null;
    const model = String(u?.model ?? findScalar(row, k => k === 'model') ?? 'unknown');
    const latency = num(u?.duration_ms) ?? num(findScalar(row, k => k === 'duration_ms'));
    const id = String(u?.prompt_id ?? row.uuid ?? `${time}:${model}:${input}:${output}`);
    return buildEvent({
      spec: QWEN_SPEC, model, time, input, output,
      cacheRead: num(u?.cached_content_token_count), reasoning: num(u?.thoughts_token_count),
      latencyMs: latency, sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: id, raw: row,
    });
  },
};

export const ZCODE_SPEC: SessionSpec = {
  id: 'zcode', label: 'ZCode', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.zcode', 'cli', 'rollout')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const u = findDict(row, k => k === 'usage') ?? findDict(row, k => k.includes('usage'));
    if (!u) return null;
    const input = num(u.input_tokens) ?? num(u.inputTokens);
    const output = num(u.output_tokens) ?? num(u.outputTokens);
    const time = iso(row.completedAt) ?? iso(row.startedAt);
    if (!time || (input === null && output === null)) return null;
    const model = String((row.model as Record<string, unknown> | undefined)?.modelId ?? row.modelId ?? 'unknown');
    const id = String(row.requestId ?? row.traceId ?? `${time}:${model}:${input}:${output}`);
    return buildEvent({
      spec: ZCODE_SPEC, model, time, input, output,
      cacheRead: num(u.cache_read_input_tokens) ?? num(u.cacheReadInputTokens),
      cacheWrite: num(u.cache_creation_input_tokens),
      latencyMs: num(row.durationMs),
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: id, raw: row,
    });
  },
};

export const MINIMAX_SPEC: SessionSpec = {
  id: 'minimax', label: 'MiniMax Code', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.minimax', 'v2', 'sessions')],
  match: f => f.endsWith('messages.jsonl'),
  extract(row) {
    const msg = row.message as Record<string, unknown> | undefined;
    const u = msg?.usage as Record<string, unknown> | undefined;
    if (!u) return null;
    const time = iso(msg?.timestamp);
    if (!time) return null;
    return buildEvent({
      spec: MINIMAX_SPEC, model: String(msg?.model ?? 'unknown'), time,
      input: num(u.input), output: num(u.output),
      cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
      sessionId: typeof row.turn_id === 'string' ? row.turn_id : null,
      dedupe: String(msg?.responseId ?? row.message_id ?? `${time}:${u.input}:${u.output}`),
      raw: row,
    });
  },
};

export const LINGXI_SPEC: SessionSpec = {
  id: 'lingxi', label: 'WPS 灵犀', capabilities: ['backfill'],
  roots: (env = process.env) => [path.join(APPDATA(env), 'WPS 灵犀', 'app-server-data', 'state', 'accounts')],
  match: f => f.endsWith('rollout.jsonl'),
  extract(row) {
    const u = findDict(row, k => k === 'usage');
    if (!u) return null;
    const time = iso(row.create_time) ?? iso(findScalar(row, k => k === 'create_time'));
    if (!time) return null;
    return buildEvent({
      spec: LINGXI_SPEC, model: String(row.model ?? findScalar(row, k => k === 'model') ?? 'unknown'), time,
      input: num(u.input_tokens), output: num(u.output_tokens),
      sessionId: typeof row.session_id === 'string' || typeof row.session_id === 'number' ? String(row.session_id) : null,
      dedupe: String(row.id ?? `${row.session_id}:${time}:${u.total_tokens}`),
      raw: row,
    });
  },
};

export const AUTOCLAW_SESSION_SPEC: SessionSpec = {
  id: 'autoclaw', label: 'AutoClaw', capabilities: ['cacheTokens', 'backfill'],
  roots: (env) => [path.join(HOME(env), '.openclaw-autoclaw', 'agents')],
  match: f => f.endsWith('.jsonl'),
  extract(row) {
    const msg = row.message as Record<string, unknown> | undefined;
    const u = msg?.usage as Record<string, unknown> | undefined;
    if (!u) return null;
    const time = iso(msg?.timestamp) ?? iso(row.timestamp);
    if (!time) return null;
    return buildEvent({
      spec: AUTOCLAW_SESSION_SPEC, model: String(msg?.model ?? 'unknown'), time,
      input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite),
      sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
      dedupe: String(row.id ?? `${time}:${msg?.model}:${u.input}:${u.output}`),
      raw: row,
    });
  },
};

export const JSONL_SPECS: SessionSpec[] = [
  CODEARTS_SPEC, QWEN_SPEC, ZCODE_SPEC, MINIMAX_SPEC, LINGXI_SPEC, AUTOCLAW_SESSION_SPEC,
];

/** 供 L4 自定义来源复用的行解析模板（选模板后填自己的路径即可采集）。 */
export const SESSION_EXTRACTORS: Record<string, SessionSpec['extract']> = Object.fromEntries(
  JSONL_SPECS.map(s => [s.id, s.extract]),
);
