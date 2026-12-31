// TeleAgent 专用只读适配器（2026-12-28 新增：精确 usage）。
//
// 落盘位置：%LOCALAPPDATA%\TeleAgent\users\<owner>\teleagent.db（SQLite，Electron 应用主目录）。
// 本机实测 owner 目录：users\v1_public_2130133815380901888。
//
// 用量行：message 表（id, session_id, time_created, data）里 role=assistant 且 data.tokens 非零的行，
// 每条对应一次模型调用（OpenCode 风格 schema，与 Qoder 的 message 表同构）：
//   data = {"role":"assistant","modelID":"xing4.1-preview","providerID":"NewApi",
//           "time":{"created":1796701308347,"completed":1796701312778},"cost":0,
//           "tokens":{"total":26894,"input":26744,"output":150,"reasoning":23,
//                     "cache":{"read":4480,"write":0}}}
// 口径（实测 4546/4546 行）：total = input + output，且 input 已含 cache.read ⇒ OpenAI 系「输入含缓存」。
// reasoning 是 output 的一部分（实测 4538/4546 行 reasoning>0，output 不减 reasoning）。
// time_created 为 epoch 毫秒；completed - created = 耗时。
//
// ⚠️ WAL：TeleAgent 的库开着 WAL 模式，最近写入还在 -wal 里（实测主文件滞后几十条）。
// 本适配器用 readSqliteWithWal 把 WAL 帧合并进主文件快照，避免只读主文件丢最新数据。
//
// 纪律：只读、state 快照幂等、负差额不造事件、缺失字段记 null 不猜数、绝不联网。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { localAppDataOf, homeOf } from '../env-paths.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readSqliteWithWal } from './wal-merge.ts';

const SOURCE_ID = 'teleagent';

/**
 * 定位 TeleAgent 数据目录。
 * 实测本机：Electron 以 --user-data-dir=~/.local/share/TeleAgent 启动，库在
 * ~/.local/share/TeleAgent/users/<owner>/teleagent.db；另兼容 %APPDATA%/TeleAgent 与 %LOCALAPPDATA%/TeleAgent。
 */
export async function locateTeleAgentUserDir(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const home = homeOf(env);
  const roots = [
    path.join(home, '.local', 'share', 'TeleAgent'),
    path.join(localAppDataOf(env), 'TeleAgent'),
    path.join(home, 'TeleAgent'),
  ];
  for (const root of roots) {
    const users = path.join(root, 'users');
    const entries = await fs.readdir(users, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dbFile = path.join(users, entry.name, 'teleagent.db');
      const ok = await fs.stat(dbFile).then(s => s.isFile()).catch(() => false);
      if (ok) return path.join(users, entry.name);
    }
  }
  return null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoOfMs(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e11) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 用量行 → CallEvent；不是用量行/零 token 行返回 null。 */
export function teleagentEventFromRow(row: {
  id?: unknown; session_id?: unknown; time_created?: unknown; data?: unknown;
}): CallEvent | null {
  let data: Record<string, unknown>;
  try {
    const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch { return null; }
  if (data.role !== 'assistant') return null;
  const tokens = data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)
    ? data.tokens as Record<string, unknown> : null;
  if (!tokens) return null;
  const input = num(tokens.input);
  const output = num(tokens.output);
  const total = num(tokens.total);
  if ((input ?? 0) + (output ?? 0) + (total ?? 0) <= 0) return null; // 零 token 行不造事件

  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache as Record<string, unknown> : null;
  const timeObj = data.time && typeof data.time === 'object' ? data.time as Record<string, unknown> : null;
  const created = timeObj?.created;
  const completed = timeObj?.completed;
  const time = isoOfMs(created) ?? isoOfMs(row.time_created);
  if (!time) return null;

  const error = data.error && typeof data.error === 'object' ? data.error as Record<string, unknown> : null;
  const ok = !error && data.finish !== 'error';
  const sessionId = str(row.session_id) || null;
  const id = str(row.id) || `${sessionId ?? 's'}:${time}`;

  return {
    software: SOURCE_ID,
    model: str(data.modelID) || 'unknown',
    // 与其它适配器同口径：upstream 固定为来源 id（费率表按 upstream+model 匹配）；
    // 上游 providerID（NewApi/teleai/sensenova）保留在 rawPayload，不污染计价维度。
    upstream: SOURCE_ID,
    source: SOURCE_ID,
    tokensIn: input,
    tokensOut: output,
    tokensCacheRead: num(cache?.read),
    tokensCacheWrite: num(cache?.write),
    tokensReasoning: num(tokens.reasoning),
    latencyMs: typeof created === 'number' && typeof completed === 'number' && completed >= created
      ? completed - created : null,
    ok,
    time,
    category: ok ? null : (error?.name ? 'other' : null),
    sessionId,
    dedupeKey: `${SOURCE_ID}:${id}`,
    stableKey: `${SOURCE_ID}:${id}`,
    rawPayload: JSON.stringify({
      id, sessionId, model: str(data.modelID) || 'unknown', provider: str(data.providerID) || null,
      tokens: { total, input, output, reasoning: num(tokens.reasoning), cacheRead: num(cache?.read), cacheWrite: num(cache?.write) },
      cost: num(data.cost), finish: str(data.finish) || null, error: error ? str(error.name) : null,
    }).slice(0, 16_000),
    schema_version: 1,
  };
}

export const teleagentAdapter: SourceAdapter = {
  id: SOURCE_ID,
  label: 'TeleAgent',
  granularity: 'single',
  capabilities: ['latency', 'cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    return locateTeleAgentUserDir(env);
  },
  async fingerprint({ env = process.env }): Promise<string | null> {
    const dir = await locateTeleAgentUserDir(env);
    if (!dir) return null;
    // 只统计存在的文件：-wal 可能不存在（已 checkpoint / 非 WAL 模式），列进去会让指纹恒为 null ⇒ 每轮全量重读。
    const files = [path.join(dir, 'teleagent.db'), path.join(dir, 'teleagent.db-wal')];
    const existing: string[] = [];
    for (const file of files) {
      if (await fs.stat(file).then(s => s.isFile()).catch(() => false)) existing.push(file);
    }
    return fingerprintOfFiles(existing);
  },
  async read({ env = process.env }): Promise<AdapterReadResult> {
    const dir = await locateTeleAgentUserDir(env);
    if (!dir) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const dbFile = path.join(dir, 'teleagent.db');
    const bytes = await readSqliteWithWal(dbFile);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='message'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec(
        "SELECT id, session_id, time_created, data FROM message WHERE data LIKE '%\"tokens\"%'",
      );
      for (const v of res[0]?.values ?? []) {
        rows++;
        const event = teleagentEventFromRow({ id: v[0], session_id: v[1], time_created: v[2], data: v[3] });
        if (event) events.push(event);
      }
    } finally { db.close(); }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};
