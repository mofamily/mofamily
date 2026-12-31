// DSH（DeepSeek 桌面版）用量源适配器（V17 多源，调研 R2/R3 定案）：
//   数据源：~/.dsh/dsh-usage/usage-ledger.json（DSH_DATA_DIR 可覆盖）。
//   格式（实探确认）：{ version, days: { "<yyyy-MM-dd>": { "<provider>": { "<model>": {
//     inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, calls, cost } } } } }
//   —— days 是**按日聚合流水**（每天独立计数，非跨天累计），直接映射 CallEvent：
//     tokensIn = input（缓存走独立字段，不并入——定价时 billableInput 按 dsh 的 EXCLUSIVE 口径原样用 input）
//     tokensOut = output（**不含 reasoning**——定价公式对 output 与 reasoning 分别计价，
//       2026-12-28 修正：旧版并进去会让 reasoning 被按 output 单价再算一遍）
//     tokensCacheRead/Write/Reasoning = 当日**增量**（2026-12-28 修正：旧版直塞当日累计值，
//       而本适配器是差额增量采集 ⇒ 缓存被重复计、命中率虚高）
//     time = 该日本地零点（账本按 localDay 分组自然归到当天）；latencyMs=null（日聚合无延迟）；
//     ok=true（usage 只记成功调用）；保留 cost / calls / cache / reasoning 扩展字段
//     （币种上游未给一律 null，cost_basis=reported，不猜数）。
//   增量策略（与 mofang 源不同——days 是真历史聚合，**回填合理**）：
//     新键（date::provider::model 首见）→ 立即入账（历史日期一次性补齐真实账目）；
//     已有键值变大（当日持续写入）→ 差额入账；值不变 → 跳过。
//   快照 state（dsh-state.json）：与墨坊源同模式——丢 state 即重新全量入账，
//     幂等键（整行内容 hash）保证不重复（同值行 hash 相同被 INSERT OR IGNORE 挡住）。
//   语义偏差（如实文档化）：日聚合行的 calls 记入 calls_reported 扩展字段；若仅凭事件条数算调用数
//     仍是日聚合事件数而非真实调用次数（展示层按来源能力标注口径）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../ledger.ts';

/** F7 修复：校验日期键格式（yyyy-MM-dd），畸形日期不抛 Invalid Date。 */
function isValidDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T12:00:00`).getTime());
}

/** DSH 数据目录解析（DSH_DATA_DIR 测试/排障覆盖，缺省 ~/.dsh）。 */
export function locateDshDir(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  if (env.DSH_DATA_DIR) return env.DSH_DATA_DIR;
  const base = home ?? env.USERPROFILE ?? env.HOME ?? '';
  return path.join(base, '.dsh');
}

/** DSH 增量快照文件路径（dataDir/dsh-state.json）。 */
export function dshStateFileOf(dataDir: string): string {
  return path.join(dataDir, 'dsh-state.json');
}

/** 扁平化后的日聚合行。 */
export interface DshUsageRow {
  date: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  calls: number;
  cost: number;
}

/** 读 usage-ledger.json 全量日聚合行（坏文件/缺文件返回空数组——DSH 没装是常态）。 */
export async function readDshUsage(ledgerFile: string): Promise<DshUsageRow[]> {
  let raw: string;
  try {
    raw = await fs.readFile(ledgerFile, 'utf8');
  } catch {
    return [];
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return []; // 坏 JSON 不抛错——宁可少读不读脏
  }
  const days = (doc as { days?: unknown }).days;
  if (!days || typeof days !== 'object') return [];
  const rows: DshUsageRow[] = [];
  for (const [date, providers] of Object.entries(days as Record<string, unknown>)) {
    if (!providers || typeof providers !== 'object') continue;
    for (const [provider, models] of Object.entries(providers as Record<string, unknown>)) {
      if (!models || typeof models !== 'object') continue;
      for (const [model, usage] of Object.entries(models as Record<string, unknown>)) {
        if (!usage || typeof usage !== 'object') continue;
        const u = usage as Record<string, unknown>;
        const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
        rows.push({
          date, provider, model: model || 'unknown',
          inputTokens: num(u.inputTokens),
          outputTokens: num(u.outputTokens),
          cacheReadTokens: num(u.cacheReadTokens),
          cacheWriteTokens: num(u.cacheWriteTokens),
          reasoningTokens: num(u.reasoningTokens),
          calls: num(u.calls),
          cost: num(u.cost),
        });
      }
    }
  }
  return rows;
}

export interface DshIngestResult {
  ok: boolean;
  error?: string;
  /** 本次转成事件入账的条数（含历史回填）。 */
  emitted: number;
  inserted: number;
  /** ledger 里的日聚合行数（0 = 未装 DSH 或库为空）。 */
  rows: number;
}

interface DshState {
  version: number;
  /** `date::provider::model` → 上次见到的聚合值。
   *  2026-12-28：cr/cw/rs（缓存读/写、推理的当日累计）进快照——三个缓存/推理字段与 tokens 一样做差额；
   *  旧版 state（只有 i/o/c）读到时基线缺失 ⇒ 本轮不造缓存/推理增量（宁可少算不虚高），本轮值成为新基线。 */
  rows: Record<string, { i: number; o: number; c: number; cost?: number; cr?: number; cw?: number; rs?: number }>;
}

/** 一条 DSH 事件要带的增量（全部是「相对上一轮快照」的差额；新键首轮 = 当日全量）。 */
export interface DshDelta {
  in: number;
  out: number;
  cr: number;
  cw: number;
  rs: number;
  cost?: number;
}

/** 日聚合行 + 增量 → CallEvent。tokensOut 只含 output（reasoning 走 tokensReasoning，定价各自计价，见文件头映射说明）。
 *  transition：累计值跃迁描述（tokens/缓存/推理/cost 全部），作为幂等键的一部分——
 *  DSH 的 time 固定为当日正午，同日两次相同增量若不带跃迁会被 hash 误判为重放而丢账。 */
export function dshRowToEvent(row: DshUsageRow, delta: DshDelta, transition?: string): CallEvent {
  return {
    dedupeKey: transition ?? null,
    software: 'dsh',
    model: row.model,
    upstream: row.provider,
    tokensIn: delta.in,
    tokensOut: delta.out,
    latencyMs: null,
    ok: true,
    time: isValidDate(row.date) ? new Date(`${row.date}T12:00:00`).toISOString() : new Date().toISOString(), // F7 修复：畸形日期键不抛 Invalid Date，回退当前时间
    category: null,
    source: 'dsh',
    tokensCacheRead: delta.cr,
    tokensCacheWrite: delta.cw,
    tokensReasoning: delta.rs,
    callsReported: row.calls,
    costAmount: delta.cost ?? null,
    costBasis: delta.cost !== undefined && delta.cost !== null ? 'reported' : null,
    rawPayload: JSON.stringify(row),
    schema_version: 1,
  };
}

/** 采集一轮 DSH 增量。ledger 不存在/不可读 → ok:false（没装是常态，静默旁观）。 */
export async function ingestDsh(opts: { dataDir: string; ledger: Ledger; ledgerFile?: string }): Promise<DshIngestResult> {
  const ledgerFile = opts.ledgerFile ?? path.join(locateDshDir(process.env), 'dsh-usage', 'usage-ledger.json');
  let rows: DshUsageRow[];
  try {
    rows = await readDshUsage(ledgerFile);
  } catch (error) {
    return { ok: false, error: `DSH 用量账本不可读：${(error as Error).message}`, emitted: 0, inserted: 0, rows: 0 };
  }
  if (!rows.length) return { ok: true, emitted: 0, inserted: 0, rows: 0 };

  const stateFile = dshStateFileOf(opts.dataDir);
  let state: DshState = { version: 1, rows: {} };
  try {
    const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8')) as DshState;
    if (parsed && typeof parsed === 'object' && parsed.rows && typeof parsed.rows === 'object') state = parsed;
  } catch { /* 无 state → 全量首入（回填） */ }

  const events: CallEvent[] = [];
  const nextState: DshState['rows'] = { ...state.rows };
  for (const row of rows) {
    const key = `${row.date}::${row.provider}::${row.model}`;
    // Bug-2/D-1 修复：totalIn 不含缓存——缓存走独立字段（tokensCacheRead/Write），
    // dsh 的缓存口径是 EXCLUSIVE（见 cache-policy.ts），定价时 input 原样按输入单价计。
    // 2026-12-28 三重口径修正：tokensOut 只含 output（reasoning 单独计价）；缓存/推理也做差额。
    const totalIn = row.inputTokens;
    const totalOut = row.outputTokens;
    const prev = state.rows[key];
    // P2-12：高水位基线——上游修订下调（负差额）时不把快照降到新低值，而是保留历史高点。
    // 旧版下调时 nextState 直接写成低值 ⇒ 回升到原值会被当成「新增」再计一次。
    const highWater = (base: number | undefined, cur: number): number =>
      typeof base === 'number' ? Math.max(base, cur) : cur;
    nextState[key] = prev ? {
      i: highWater(prev.i, totalIn),
      o: highWater(prev.o, totalOut),
      c: row.calls,
      cost: highWater(prev.cost, row.cost),
      cr: highWater(prev.cr, row.cacheReadTokens),
      cw: highWater(prev.cw, row.cacheWriteTokens),
      rs: highWater(prev.rs, row.reasoningTokens),
    } : {
      i: totalIn, o: totalOut, c: row.calls, cost: row.cost,
      cr: row.cacheReadTokens, cw: row.cacheWriteTokens, rs: row.reasoningTokens,
    };
    if (prev) {
      const dIn = totalIn - prev.i;
      const dOut = totalOut - prev.o;
      // 旧版 state 没记缓存/推理累计（cr/cw/rs 缺失）⇒ 基线不存在，本轮不造这三项的增量（本轮值成为新基线）
      const hasCacheBase = typeof prev.cr === 'number' && typeof prev.cw === 'number' && typeof prev.rs === 'number';
      const dCr = hasCacheBase ? row.cacheReadTokens - (prev.cr ?? 0) : 0;
      const dCw = hasCacheBase ? row.cacheWriteTokens - (prev.cw ?? 0) : 0;
      const dRs = hasCacheBase ? row.reasoningTokens - (prev.rs ?? 0) : 0;
      if (dIn < 0 || dOut < 0) continue; // F1 修复：负差额（修订历史下调）不造事件，高水位基线保持不变
      if (hasCacheBase && (dCr < 0 || dCw < 0 || dRs < 0)) continue; // P2-12：缓存/推理下调也不造事件，回升到原高点不重复计
      const grew = dIn > 0 || dOut > 0 || (hasCacheBase && (dCr > 0 || dCw > 0 || dRs > 0));
      if (!grew) continue; // 无变化（纯成本刷新/重复读/基线重建）不造假事件
      const dCost = row.cost - (prev.cost ?? 0);
      if (dCost < 0) continue; // Bug-1 修复：cost 负差额（上游修订下调）不造事件——有 token 无 cost 的事件会污染成本统计
      const transition = `${prev.i}->${totalIn}/${prev.o}->${totalOut}`
        + `/cr:${hasCacheBase ? prev.cr : '?'}->${row.cacheReadTokens}`
        + `/cw:${hasCacheBase ? prev.cw : '?'}->${row.cacheWriteTokens}`
        + `/rs:${hasCacheBase ? prev.rs : '?'}->${row.reasoningTokens}`
        + `/cost:${prev.cost ?? 0}->${row.cost}`;
      events.push(dshRowToEvent(row, {
        in: Math.max(0, dIn),
        out: Math.max(0, dOut),
        cr: Math.max(0, dCr),
        cw: Math.max(0, dCw),
        rs: Math.max(0, dRs),
        ...(dCost > 0 ? { cost: dCost } : {}),
      }, transition)); // 当日增量差额（缓存/推理同理）
    } else {
      events.push(dshRowToEvent(row, {
        in: totalIn,
        out: totalOut,
        cr: row.cacheReadTokens,
        cw: row.cacheWriteTokens,
        rs: row.reasoningTokens,
        ...(row.cost > 0 ? { cost: row.cost } : {}),
      }, `init:${totalIn}/${totalOut}/cr:${row.cacheReadTokens}/cw:${row.cacheWriteTokens}/rs:${row.reasoningTokens}`)); // 新键：当日全量入账（含历史回填）
    }
  }

  const written = await opts.ledger.insertEvents(events);
  await atomicWrite(stateFile, JSON.stringify({ version: 1, rows: nextState }, null, 2));
  return { ok: true, emitted: events.length, inserted: written.inserted, rows: rows.length };
}
