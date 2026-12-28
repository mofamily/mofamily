// 墨坊源适配器（T4.1）：读墨坊 web/server 的 usage 存储（~/.mofang/sessions.db 的
// usage_stats 表）→ 增量转成 CallEvent 入账。墨坊零改动——本适配器只读它的 SQLite 文件。
//
// 语义与偏差（与设计文档 T4.1 对照）：
//  1) usage_stats 是 (session_id, model) 主键的**累计值**（addUsage ON CONFLICT 累加），
//     不是调用流水——所以适配器维护一份行快照（mofang-state.json），每轮取差额生成事件：
//     delta>0 才记一条 ok 调用（tokensIn=Δprompt、tokensOut=Δcompletion）；
//  2) 首次接入只播种基线不回填历史——墨坊接入前发生的用量无从还原成"单次调用"，
//     不猜数（回填只会造出一堆假调用计数）；
//  3) WAL 滞后：墨坊用 better-sqlite3 WAL 模式，最近写入在 -wal 里，墨镜用 sql.js 读
//     主文件字节快照——读到的是"已 checkpoint"的数据，滞后到墨坊下次 checkpoint
//     （活跃使用通常分钟级，应用正常退出时全量落盘）。个人账本可接受，如实记录；
//  4) latency 墨坊不记录 → 记 null；cost_usd 不进 v1 账本（CallEvent 无此字段，不猜数）。
//  5) state 丢失即重新播种基线（宁可少记不重复记）。

import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../ledger.ts';

/** 墨坊数据目录解析（与墨坊 core/config/data-dir.ts 同一规则：现名 `~/.moforge` 优先，再回退历史目录）。
 *  2026-12-27 修正：墨坊 2026-09 改名为 MoForge、数据目录改为 `~/.moforge`；这里原来只认
 *  `~/.mofang` 与 `~/.ai-coding-tool`，**漏了现名目录** ⇒ 墨坊的用量一直找不到源、没进过账本。 */
export function locateMofangDataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const override = (env.MOFORGE_DATA_DIR ?? env.MOFANG_DATA_DIR)?.trim();
  if (override) return override; // 测试/排障覆盖
  const current = path.join(home, '.moforge');   // 现名（MoForge）
  const legacy = path.join(home, '.mofang');      // 上一代
  const oldest = path.join(home, '.ai-coding-tool'); // 更早一代
  const holdsData = (dir: string): boolean =>
    existsSync(path.join(dir, 'config.json')) || existsSync(path.join(dir, 'sessions.db'));
  try {
    if (holdsData(current)) return current;
    if (holdsData(legacy)) return legacy;
    if (existsSync(oldest)) return oldest; // 旧目录存在但空——仍回退（与墨坊同款规则）
  } catch { /* 不存在/权限异常 → 现名目录兜底 */ }
  return current;
}

/** 墨坊增量快照文件路径（dataDir/mofang-state.json）。 */
export function mofangStateFileOf(dataDir: string): string {
  return path.join(dataDir, 'mofang-state.json');
}

export interface MofangRow {
  sessionId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  updatedAt: string;
}

interface MofangState {
  version: number;
  /** `sessionId::model` → 上次看到的累计值。 */
  rows: Record<string, { p: number; c: number; t: number; u: string }>;
  /** 基线是从哪个**墨坊数据目录**播种的：换了目录（改名/搬家）⇒ 旧基线不可比 ⇒ 重新播种，
   *  不把跨目录的累计差额补成一次「调用」（那会是假数据）。 */
  dir?: string;
}

/** 读墨坊 usage_stats 全表（sql.js 字节快照——见文件头 WAL 滞后说明）。 */
export async function readMofangUsage(dbFile: string): Promise<MofangRow[]> {
  const bytes = await fs.readFile(dbFile).catch(() => null);
  if (!bytes) return [];
  const SQL = await initSqlJs();
  const db = new SQL.Database(bytes);
  try {
    const rows: MofangRow[] = [];
    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_stats'");
    if (!tables.length) return [];
    const result = db.exec(
      'SELECT session_id, model, prompt_tokens, completion_tokens, total_tokens, updated_at FROM usage_stats',
    );
    for (const table of result) {
      for (const row of table.values) {
        rows.push({
          sessionId: String(row[0]),
          model: String(row[1] || 'unknown'),
          promptTokens: Number(row[2]) || 0,
          completionTokens: Number(row[3]) || 0,
          totalTokens: Number(row[4]) || 0,
          updatedAt: String(row[5] ?? ''),
        });
      }
    }
    return rows;
  } finally {
    db.close();
  }
}

export interface MofangIngestResult {
  ok: boolean;
  error?: string;
  /** 本次转成事件的差额条数（已在 insertEvents 里，含幂等去重前的条数）。 */
  emitted: number;
  inserted: number;
  /** 墨坊表里的行数（0 = 未装墨坊或库为空）。 */
  rows: number;
}

/** 采集一轮墨坊增量。DB 不存在/不可读 → ok:false（墨坊没装是常态，静默旁观）。 */
export async function ingestMofang(opts: { dataDir: string; ledger: Ledger; dbFile?: string }): Promise<MofangIngestResult> {
  const dbFile = opts.dbFile ?? path.join(locateMofangDataDir(), 'sessions.db');
  let rows: MofangRow[];
  try {
    rows = await readMofangUsage(dbFile);
  } catch (error) {
    return { ok: false, error: `墨坊库不可读：${(error as Error).message}`, emitted: 0, inserted: 0, rows: 0 };
  }
  if (!rows.length) return { ok: true, emitted: 0, inserted: 0, rows: 0 };

  const stateFile = mofangStateFileOf(opts.dataDir);
  const sourceDir = path.dirname(dbFile);
  let state: MofangState = { version: 1, rows: {} };
  try {
    const raw = await fs.readFile(stateFile, 'utf8');
    const parsed = JSON.parse(raw) as MofangState;
    if (parsed && typeof parsed === 'object' && parsed.rows && typeof parsed.rows === 'object') {
      // 基线目录与当前墨坊数据目录不一致 ⇒ 旧基线不可比 ⇒ 丢弃并重新播种（不补跨目录差额）。
      const sameDir = !!parsed.dir && path.resolve(parsed.dir) === path.resolve(sourceDir);
      state = sameDir ? parsed : { version: 1, rows: {} };
    }
  } catch { /* 无 state → 播种基线 */ }

  const events: CallEvent[] = [];
  const nextState: MofangState['rows'] = {};
  for (const row of rows) {
    const key = `${row.sessionId}::${row.model}`;
    nextState[key] = { p: row.promptTokens, c: row.completionTokens, t: row.totalTokens, u: row.updatedAt };
    const prev = state.rows[key];
    if (!prev) continue; // 新行：只入快照（播种/新增基线），本轮不造事件——历史无从还原成单次调用
    const dp = row.promptTokens - prev.p;
    const dc = row.completionTokens - prev.c;
    if (dp <= 0 && dc <= 0) continue; // 无 token 增量（纯成本变化/时间戳刷新）不记假调用
    if (dp < 0 || dc < 0) continue; // F1 修复：一负一正差额（累计值回退/模型键迁移）不造事件，只推进快照
    if (Number.isNaN(new Date(row.updatedAt).getTime())) {
      continue; // time 非法：坏行不猜数（幂等键依赖 time），快照仍更新防卡死
    }
    events.push({
      software: 'mofang',
      model: row.model,
      upstream: 'mofang',
      tokensIn: dp,
      tokensOut: dc,
      latencyMs: null, // 墨坊 usage_stats 不含延迟，缺失单列计数
      ok: true,
      time: row.updatedAt,
      category: null,
      source: 'mofang',
      sessionId: row.sessionId,
      rawPayload: JSON.stringify({ sessionId: row.sessionId, promptTokens: row.promptTokens, completionTokens: row.completionTokens, totalTokens: row.totalTokens, updatedAt: row.updatedAt }),
      schema_version: 1,
    });
  }

  const written = await opts.ledger.insertEvents(events);
  await atomicWrite(stateFile, JSON.stringify({ version: 1, rows: nextState, dir: sourceDir }, null, 2));
  return { ok: true, emitted: events.length, inserted: written.inserted, rows: rows.length };
}
