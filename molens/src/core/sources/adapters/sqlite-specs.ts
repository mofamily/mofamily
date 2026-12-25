// SQLite 用量适配器（2026-12-24）：GC Switch 日聚合表与 cagent 会话汇总表。
// 只读打开、dedupeKey 幂等，口径如实标注。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterResult } from './types.ts';

function locateGcSwitchDb(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.GC_SWITCH_DATA_DIR ? path.join(env.GC_SWITCH_DATA_DIR, 'cc-switch.db') : path.join(home, '.cc-switch', 'cc-switch.db');
}

function locateCagentDb(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.CAGENT_DATA_DIR ? path.join(env.CAGENT_DATA_DIR, 'session.db') : path.join(home, '.cagent', 'session.db');
}

export const gcswitchAdapter: SourceAdapter = {
  id: 'gcswitch', label: 'GC Switch', granularity: 'daily',
  capabilities: ['cost', 'calls', 'cacheTokens', 'backfill'],
  async locate(env = process.env) {
    const file = locateGcSwitchDb(env);
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  async collect({ ledger, env = process.env, file }): Promise<AdapterResult> {
    const dbFile = file ?? locateGcSwitchDb(env);
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_daily_rollups'");
      if (!tables.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
      const res = db.exec('SELECT date, app_type, model, request_count, success_count, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, total_cost_usd, avg_latency_ms FROM usage_daily_rollups');
      for (const values of res[0]?.values ?? []) {
        rows++;
        const date = String(values[0] ?? '');
        const appType = String(values[1] ?? 'unknown');
        const model = String(values[2] ?? 'unknown');
        const input = Number(values[5]) || 0;
        const output = Number(values[6]) || 0;
        if (input + output <= 0) continue;
        const time = `${date}T12:00:00.000Z`;
        if (Number.isNaN(new Date(time).getTime())) continue;
        events.push({
          software: appType, model, upstream: appType, source: 'gcswitch',
          tokensIn: input, tokensOut: output,
          tokensCacheRead: Number(values[7]) || 0, tokensCacheWrite: Number(values[8]) || 0,
          latencyMs: values[10] === null ? null : Math.round(Number(values[10])),
          ok: (Number(values[4]) || 0) > 0, time, category: null,
          callsReported: Number(values[3]) || 0,
          costAmount: Number(values[9]) || null, costCurrency: 'USD', costBasis: 'reported',
          dedupeKey: `gcswitch:${date}:${appType}:${model}`,
          rawPayload: JSON.stringify({ date, appType, model, requestCount: Number(values[3]) || 0 }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    const written = await ledger.insertEvents(events);
    return { ok: true, emitted: events.length, inserted: written.inserted, duplicates: written.duplicates, rows };
  },
};

export const cagentAdapter: SourceAdapter = {
  id: 'cagent', label: 'cagent', granularity: 'single',
  capabilities: ['sessionId', 'cost', 'backfill'],
  async locate(env = process.env) {
    const file = locateCagentDb(env);
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  async collect({ ledger, env = process.env, file }): Promise<AdapterResult> {
    const dbFile = file ?? locateCagentDb(env);
    const bytes = await fs.readFile(dbFile).catch(() => null);
    if (!bytes) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'");
      if (!tables.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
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
          rawPayload: JSON.stringify({ sessionId: String(values[0]), note: '会话级汇总，非逐次请求计量' }),
          schema_version: 1,
        });
      }
    } finally { db.close(); }
    const written = await ledger.insertEvents(events);
    return { ok: true, emitted: events.length, inserted: written.inserted, duplicates: written.duplicates, rows };
  },
};

function isoTime(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
