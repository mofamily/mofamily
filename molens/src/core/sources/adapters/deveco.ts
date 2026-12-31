// 华为 DevEco Code CLI（deveco 0.1.7）用量适配器（2026-12-30 新增）。
//
// 数据源：~/.local/share/deveco/deveco.db（SQLite，WAL 模式；MOLENS_DEVECO_DIR 可覆盖）
//   message 表：role=assistant 的行 data JSON 带逐次模型调用用量：
//   {"role":"assistant","modelID":"DeepSeek-V4.1-Flash-1214","providerID":"deveco","variant":"max",
//    "tokens":{"total":16231,"input":1,"output":116,"reasoning":44,
//              "cache":{"write":0,"read":16070}},
//    "time":{"created":1798623683557,"completed":1798623702879},"cost":0,"finish":"tool-calls",...}
//
// 口径（实测 2026-12-30，本机 6 次调用 / 1 个 session）：
//   · tokens.total = input + output + reasoning + cache.read + cache.write
//     （16231 = 1 + 116 + 44 + 16070 + 0）⇒ input **不含**缓存读/写（EXCLUSIVE）；
//   · output 与 reasoning 是并列字段（不是 output 的一部分）⇒ tokensOut = output + reasoning，
//     保证墨镜「输出 / 含缓存总消耗」口径与 total 对齐；tokensReasoning 另记 reasoning 供展示；
//   · session 表的 tokens_* 是会话累计值，不用；只读 message 明细（每行一次模型调用）；
//   · cost 实测恒 0（未上报真实扣费）⇒ 不把 0 当已计价，costAmount 记 null 交本地费率计算；
//   · WAL：deveco.db 开着 WAL，最新写入在 -wal 里 ⇒ 用 readSqliteWithWal 合并读取；
//     指纹把已存在的 -wal 一并算上（-wal 不存在时不列，避免指纹恒 null 每轮全读）。
//
// 幂等键：deveco:<messageId>（message 表主键稳定）。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readSqliteWithWal } from './wal-merge.ts';
import { homeOf } from '../env-paths.ts';

const SOURCE_ID = 'deveco';

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoTime(v: unknown): string | null {
  if (typeof v === 'number' && v > 1e11) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/** DevEco CLI 数据库路径：默认 ~/.local/share/deveco/deveco.db；MOLENS_DEVECO_DIR 可指向目录或 .db 文件。 */
export function locateDevecoDbFile(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.MOLENS_DEVECO_DIR || '').trim();
  if (override) {
    const resolved = path.resolve(override);
    return resolved.toLowerCase().endsWith('.db') ? resolved : path.join(resolved, 'deveco.db');
  }
  return path.join(homeOf(env), '.local', 'share', 'deveco', 'deveco.db');
}

/** message 表某行 → CallEvent（非 assistant / 无 tokens / 全 0 返回 null）。 */
export function devecoEventFromMessage(
  row: { id?: unknown; sessionId?: unknown; timeCreated?: unknown; data?: unknown },
): CallEvent | null {
  let data: Record<string, unknown>;
  try {
    const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (data.role !== 'assistant') return null;
  const tokens = data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)
    ? data.tokens as Record<string, unknown> : null;
  if (!tokens) return null;
  const cache = tokens.cache && typeof tokens.cache === 'object' && !Array.isArray(tokens.cache)
    ? tokens.cache as Record<string, unknown> : null;

  const input = num(tokens.input) ?? 0;
  const output = num(tokens.output) ?? 0;
  const reasoning = num(tokens.reasoning) ?? 0;
  const cacheRead = num(cache?.read);
  const cacheWrite = num(cache?.write);
  const tokensOut = output + reasoning;
  if (input + tokensOut + (cacheRead ?? 0) + (cacheWrite ?? 0) <= 0) return null;

  const timeObj = data.time && typeof data.time === 'object' && !Array.isArray(data.time)
    ? data.time as Record<string, unknown> : null;
  const created = num(timeObj?.created) ?? num(row.timeCreated);
  const completed = num(timeObj?.completed);
  const time = isoTime(completed) ?? isoTime(created) ?? isoTime(row.timeCreated);
  if (!time) return null;
  const latencyMs = created !== null && completed !== null && completed >= created ? completed - created : null;

  const id = String(row.id ?? '');
  const sessionId = typeof row.sessionId === 'string' ? row.sessionId : '';
  const model = typeof data.modelID === 'string' && data.modelID
    ? data.modelID
    : typeof data.model === 'string' && data.model ? data.model : 'unknown';
  const cost = num(data.cost);
  const hasReportedCost = cost !== null && cost > 0;

  return {
    software: SOURCE_ID,
    model,
    upstream: SOURCE_ID,
    source: SOURCE_ID,
    tokensIn: input,                 // 不含缓存读/写（EXCLUSIVE 口径）
    tokensOut,                       // output + reasoning（tokens.total 口径）
    tokensCacheRead: cacheRead,
    tokensCacheWrite: cacheWrite,
    tokensReasoning: reasoning > 0 ? reasoning : null,
    latencyMs,
    ok: !data.error,
    category: typeof data.error === 'string' ? data.error.slice(0, 120) : null,
    time,
    sessionId: sessionId || null,
    costAmount: hasReportedCost ? cost : null,
    costBasis: hasReportedCost ? 'reported' : undefined,
    dedupeKey: `${SOURCE_ID}:${id}`,
    stableKey: `${SOURCE_ID}:${id}`,
    rawPayload: JSON.stringify({
      id, sessionId, model,
      providerID: typeof data.providerID === 'string' ? data.providerID : null,
      variant: typeof data.variant === 'string' ? data.variant : null,
      agent: typeof data.agent === 'string' ? data.agent : null,
      mode: typeof data.mode === 'string' ? data.mode : null,
      finish: typeof data.finish === 'string' ? data.finish : null,
      tokens,
      time: timeObj,
      cost: cost ?? null,
    }).slice(0, 16_000),
    schema_version: 1,
  };
}

async function fingerprintFiles(dbFile: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const files = [dbFile];
  const wal = await fs.stat(`${dbFile}-wal`).then(s => s.isFile()).catch(() => false);
  if (wal) files.push(`${dbFile}-wal`);
  return fingerprintOfFiles(files);
}

export const devecoAdapter: SourceAdapter = {
  id: SOURCE_ID,
  label: '华为 DevEco Code',
  granularity: 'single',
  capabilities: ['latency', 'cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const file = locateDevecoDbFile(env);
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  async fingerprint({ file, env = process.env }): Promise<string | null> {
    const dbFile = file ?? locateDevecoDbFile(env);
    return fingerprintFiles(dbFile, env);
  },
  async read({ env = process.env, file }): Promise<AdapterReadResult> {
    const dbFile = file ?? locateDevecoDbFile(env);
    const bytes = await readSqliteWithWal(dbFile);
    if (!bytes) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const SQL = await initSqlJs();
    const db = new SQL.Database(bytes);
    const events: CallEvent[] = [];
    let rows = 0;
    try {
      const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='message'");
      if (!tables.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const res = db.exec('SELECT id, session_id, time_created, data FROM message ORDER BY time_created, id');
      for (const values of res[0]?.values ?? []) {
        rows++;
        const event = devecoEventFromMessage({
          id: values[0], sessionId: values[1], timeCreated: values[2], data: values[3],
        });
        if (event) events.push(event);
      }
    } finally {
      db.close();
    }
    return { ok: true, emitted: events.length, rows, events, state: null };
  },
};
