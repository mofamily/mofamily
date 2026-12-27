// SQLite 用量适配器（2026-12-26）：cagent / Marvis / 灵码 Lingma 会话汇总。
// 只读打开、dedupeKey 幂等，口径如实标注。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { homeOf } from '../env-paths.ts';

function locateCagentDb(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.CAGENT_DATA_DIR ? path.join(env.CAGENT_DATA_DIR, 'session.db') : path.join(home, '.cagent', 'session.db');
}

export const cagentAdapter: SourceAdapter = {
  id: 'cagent', label: 'cagent', granularity: 'single',
  capabilities: ['sessionId', 'cost', 'backfill'],
  async locate(env = process.env) {
    const file = locateCagentDb(env);
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  /** 源指纹：就是这个 db 文件的 (mtime,size)——文件没变就没有新数据；拿不到路径就不给指纹（不跳过）。 */
  async fingerprint({ file }): Promise<string | null> {
    return file ? fingerprintOfFiles([file]) : null;
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? locateCagentDb(env);
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, created_at, input_tokens, output_tokens, cost FROM sessions');
      for (const values of res[0]?.values ?? []) {
        rows++;
        const input = Number(values[2]) || 0;
        const output = Number(values[3]) || 0;
        if (input + output <= 0) continue;
        const time = isoTime(values[1]) ?? new Date().toISOString();
        events.push({
          software: 'cagent', model: 'unknown', upstream: 'cagent', source: 'cagent',
          tokensIn: input, tokensOut: output, latencyMs: null, ok: true, time, category: null,
          sessionId: String(values[0] ?? ''),
          costAmount: Number(values[4]) || null, costBasis: 'reported',
          dedupeKey: `cagent:${String(values[0])}:${input}:${output}`,
          stableKey: `cagent:${String(values[0])}`,
          rawPayload: JSON.stringify({ sessionId: String(values[0]), note: '会话级汇总，非逐次请求计量' }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};

function isoTime(v: unknown): string | null {
  if (typeof v === 'number' && v > 1e11) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** ZCode：~/.zcode/cli/db/db.sqlite model_usage（逐次请求精确 usage，含缓存读/写）。 */
export const zcodeAdapter: SourceAdapter = {
  id: 'zcode', label: 'ZCode', granularity: 'single',
  capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
  async locate(env = process.env, home = homeOf(env)) {
    const file = path.join(home, '.zcode', 'cli', 'db', 'db.sqlite');
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  /** 源指纹：就是这个 db 文件的 (mtime,size)——文件没变就没有新数据；拿不到路径就不给指纹（不跳过）。 */
  async fingerprint({ file }): Promise<string | null> {
    return file ? fingerprintOfFiles([file]) : null;
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? path.join(homeOf(env), '.zcode', 'cli', 'db', 'db.sqlite');
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='model_usage'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, session_id, model_id, status, started_at, first_token_at, completed_at, input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens, raw_usage_json FROM model_usage');
      for (const v of res[0]?.values ?? []) {
        rows++;
        const input = Number(v[7]) || 0;
        const output = Number(v[8]) || 0;
        const time = isoTime(v[5] ?? v[4] ?? v[6]);
        if (input + output <= 0 || !time) continue;
        events.push({
          software: 'zcode', model: String(v[2] ?? 'unknown'), upstream: 'zcode', source: 'zcode',
          tokensIn: input, tokensOut: output,
          tokensReasoning: Number(v[9]) || null,
          tokensCacheRead: Number(v[10]) || null,
          tokensCacheWrite: Number(v[11]) || null,
          latencyMs: null, ok: String(v[3] ?? '') === 'completed', time, category: null,
          sessionId: String(v[1] ?? ''),
          dedupeKey: `zcode:${String(v[0] ?? '')}`,
          stableKey: `zcode:${String(v[0] ?? '')}`,
          rawPayload: typeof v[12] === 'string' ? v[12] : null,
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};

/** Marvis：~/.marvis/database/data.db llm_token_usage（逐日精确 input/output/thinking/cached）。 */
export const marvisAdapter: SourceAdapter = {
  id: 'marvis', label: 'Marvis', granularity: 'single',
  capabilities: ['reasoningTokens', 'cacheTokens', 'backfill'],
  async locate(env = process.env, home = homeOf(env)) {
    const file = path.join(home, '.marvis', 'database', 'data.db');
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  /** 源指纹：就是这个 db 文件的 (mtime,size)——文件没变就没有新数据；拿不到路径就不给指纹（不跳过）。 */
  async fingerprint({ file }): Promise<string | null> {
    return file ? fingerprintOfFiles([file]) : null;
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? path.join(homeOf(env), '.marvis', 'database', 'data.db');
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='llm_token_usage'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, usage_date, conversation_id, response_id, model_id, input_tokens, output_tokens, thinking_tokens, cached_tokens, total_tokens, created_at, metadata FROM llm_token_usage');
      for (const v of res[0]?.values ?? []) {
        rows++;
        const input = Number(v[5]) || 0;
        const output = Number(v[6]) || 0;
        const time = isoTime(v[10] ?? v[1]);
        if (input + output <= 0 || !time) continue;
        let model = String(v[4] ?? 'unknown');
        try {
          const extra = JSON.parse(String(v[11] ?? '{}')) as Record<string, unknown>;
          if (typeof extra.model_name === 'string') model = extra.model_name;
        } catch { /* 保留表内模型名 */ }
        events.push({
          software: 'marvis', model, upstream: 'marvis', source: 'marvis',
          tokensIn: input, tokensOut: output,
          tokensReasoning: Number(v[7]) || null,
          tokensCacheRead: Number(v[8]) || null,
          latencyMs: null, ok: true, time, category: null,
          sessionId: String(v[2] ?? ''),
          dedupeKey: `marvis:${String(v[0] ?? '')}`,
          stableKey: `marvis:${String(v[0] ?? '')}`,
          rawPayload: JSON.stringify({ usageDate: String(v[1] ?? ''), responseId: String(v[3] ?? ''),
            totalTokens: Number(v[9]) || 0 }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};

/** Qoder：~/.qoder/shared_client/cache/db/local.db chat_message.token_info（精确 prompt/completion/cached）。 */
export const qoderUsageAdapter: SourceAdapter = {
  id: 'qoder', label: 'Qoder', granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env, home = homeOf(env)) {
    const file = path.join(home, '.qoder', 'shared_client', 'cache', 'db', 'local.db');
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  /** 源指纹：就是这个 db 文件的 (mtime,size)——文件没变就没有新数据；拿不到路径就不给指纹（不跳过）。 */
  async fingerprint({ file }): Promise<string | null> {
    return file ? fingerprintOfFiles([file]) : null;
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? path.join(homeOf(env), '.qoder', 'shared_client', 'cache', 'db', 'local.db');
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, session_id, token_info, model_info, gmt_create FROM chat_message WHERE token_info != ""');
      for (const v of res[0]?.values ?? []) {
        rows++;
        let info: Record<string, unknown>;
        try { info = JSON.parse(String(v[2] ?? '{}')) as Record<string, unknown>; } catch { continue; }
        const input = Number(info.prompt_tokens) || 0;
        const output = Number(info.completion_tokens) || 0;
        const time = isoTime(v[4]);
        if (input + output <= 0 || !time) continue;
        let model = 'unknown';
        try { model = String((JSON.parse(String(v[3] ?? '{}')) as Record<string, unknown>).model_key ?? 'unknown'); } catch { /* 保留 unknown */ }
        events.push({
          software: 'qoder', model, upstream: 'qoder', source: 'qoder',
          tokensIn: input, tokensOut: output,
          tokensCacheRead: Number(info.cached_tokens) || null,
          latencyMs: null, ok: true, time, category: null,
          sessionId: String(v[1] ?? ''),
          dedupeKey: `qoder:${String(v[0] ?? '')}`,
          stableKey: `qoder:${String(v[0] ?? '')}`,
          rawPayload: JSON.stringify({ id: String(v[0] ?? ''), sessionId: String(v[1] ?? ''), tokenInfo: info }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};

/** 灵码 Lingma：~/.lingma/cache/db/local.db chat_message.token_info（精确 prompt/completion/cached）。 */
export const lingmaAdapter: SourceAdapter = {
  id: 'lingma', label: '灵码 Lingma', granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env, home = homeOf(env)) {
    const file = path.join(home, '.lingma', 'cache', 'db', 'local.db');
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  /** 源指纹：就是这个 db 文件的 (mtime,size)——文件没变就没有新数据；拿不到路径就不给指纹（不跳过）。 */
  async fingerprint({ file }): Promise<string | null> {
    return file ? fingerprintOfFiles([file]) : null;
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? path.join(homeOf(env), '.lingma', 'cache', 'db', 'local.db');
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, session_id, token_info, model_info, gmt_create FROM chat_message WHERE token_info != ""');
      for (const v of res[0]?.values ?? []) {
        rows++;
        let info: Record<string, unknown>;
        try { info = JSON.parse(String(v[2] ?? '{}')) as Record<string, unknown>; } catch { continue; }
        const input = Number(info.prompt_tokens) || 0;
        const output = Number(info.completion_tokens) || 0;
        const time = isoTime(v[4]);
        if (input + output <= 0 || !time) continue;
        let model = 'unknown';
        try { model = String((JSON.parse(String(v[3] ?? '{}')) as Record<string, unknown>).model_key ?? 'unknown'); } catch { /* 保留 unknown */ }
        events.push({
          software: 'lingma', model, upstream: 'lingma', source: 'lingma',
          tokensIn: input, tokensOut: output,
          tokensCacheRead: Number(info.cached_tokens) || null,
          latencyMs: null, ok: true, time, category: null,
          sessionId: String(v[1] ?? ''),
          dedupeKey: `lingma:${String(v[0] ?? '')}`,
          stableKey: `lingma:${String(v[0] ?? '')}`,
          rawPayload: JSON.stringify({ id: String(v[0] ?? ''), sessionId: String(v[1] ?? ''), tokenInfo: info }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};
