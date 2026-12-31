// AtomCode 专用只读适配器（2026-12-28 重写：精确 usage）。
//
// 本机实测的用量落盘（都在 ~/.atomcode/sessions/<项目哈希>/ 下）：
// 1) 新格式 <sessionId>.events + <sessionId>.index：
//    - 常规会话 .events 每轮请求一行 {"event":{"kind":"usage","turn":1,"round":1,"usage":{"prompt":24437,"completion":13,"cached":128}}}
//      （外层 at 毫秒时间戳）；同轮 request_header 带 model，assistant_message.meta 带 elapsed_ms/finish_reason；
//      usage.prompt 已包含 cached（OpenAI 口径：prompt = 非缓存输入 + cached）⇒ tokensIn=prompt、tokensCacheRead=cached。
//      （已与 .index 的 turn_stats.model_usage 逐会话对账：usage 事件的 prompt/completion/cached 合计 == index 的 input+cached_input / output / cached_input）
//    - 少数旧版 .events 被压缩/不含 usage 事件（本机实测 001f50bc：events 只剩后段且无 usage 行），
//      此时以 .index 的 turn_stats（按 turn 聚合全部轮次：model_usage[].tokens input 不含缓存、output、cached_input 单列）
//      为完整口径；时间戳取 datalog/bill-* 文件名里的每轮开始时间（只读文件名解析时间，不读 estimated_tokens）。
// 2) 旧格式 <sessionId>.jsonl + <sessionId>.meta（2026-06~09 的 9 个会话）：
//    - .meta turn_stats.model_usage 已是按 turn 聚合全部轮次的精确值（input 不含缓存、cached_input 单列），
//      与 .jsonl 时间戳配合使用；.jsonl 每行 usage 只反映最后一轮，不作为聚合口径。
//    - 3 个更早的会话（54683ebe / 7f0544e0 / 7fedbcc4）meta 没有 model_usage（或 turn_id 损坏为 0），
//      但 .snapshot 的 messages 里每个 Assistant 都带 meta.tokens（prompt/completion/cached 逐轮精确值）、
//      provider_model、elapsed_ms、turn_id/round；模型缺失时从 System prompt「running the <model> model」提取。
//      .jsonl 有行时按 turn_id 映射时间戳；整文件为空时退回 .meta 的 updated_at（真实会话最后保存时间）。
// 3) datalog/bill-*/*.jsonl 的 estimated_tokens 只是上下文估算（非实际消耗）⇒ 绝不作为用量来源。
//
// 纪律：只读、按字节游标消费完整行、dedupeKey 幂等、缺失字段记 null 不猜数、绝不联网。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf } from '../env-paths.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { ADAPTER_STATE_VERSION, readCursorState, safeAdvanceOffset, type CursorState } from './state.ts';

/** 定位 AtomCode 会话目录（ATOMCODE_DATA_DIR 覆盖优先，否则 ~/.atomcode/sessions）。 */
export function locateAtomCodeSessions(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.ATOMCODE_DATA_DIR ? path.join(env.ATOMCODE_DATA_DIR, 'sessions') : path.join(home, '.atomcode', 'sessions');
}

function locateAtomCodeDatalog(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.ATOMCODE_DATA_DIR ? path.join(env.ATOMCODE_DATA_DIR, 'datalog') : path.join(home, '.atomcode', 'datalog');
}

interface SessionFiles {
  dir: string;
  sessionId: string;
  events?: string;
  index?: string;
  jsonl?: string;
  meta?: string;
  snapshot?: string;
}

/** 扫描 sessions/<项目哈希>/ 下各会话的 .events / .index / .jsonl / .meta / .snapshot（只认精确后缀）。 */
async function listSessions(root: string): Promise<SessionFiles[]> {
  const out: SessionFiles[] = [];
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const byId = new Map<string, SessionFiles>();
    for (const e of entries) {
      if (!e.isFile()) continue;
      let kind: 'events' | 'index' | 'jsonl' | 'meta' | 'snapshot' | null = null;
      let id = '';
      for (const k of ['events', 'index', 'jsonl', 'meta', 'snapshot'] as const) {
        const suffix = '.' + k;
        if (e.name.endsWith(suffix)) { kind = k; id = e.name.slice(0, -suffix.length); break; }
      }
      if (!kind || !id) continue;
      const rec = byId.get(id) ?? { dir, sessionId: id };
      rec[kind] = path.join(dir, e.name);
      byId.set(id, rec);
    }
    out.push(...byId.values());
  }
  return out;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 32 位内容指纹（djb2）：用于 index / snapshot 这类整文件解析源的"是否已消费"判据（比字节数更稳）。 */
function contentStamp(buf: Buffer): number {
  let h = 5381;
  for (let i = 0; i < buf.length; i += 1) h = (((h * 33) ^ buf[i]) >>> 0);
  return h;
}

function isoOfMs(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e11) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

function isoOfValue(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e11) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return null;
}

// ── 新格式 .events（常规：逐轮 usage 事件）────────────────────────────────────

interface EventRoundMeta {
  model?: string;
  elapsedMs?: number;
  finishReason?: string;
}

/** 读取已消费前缀（最多尾部 2MB）里的 request_header / assistant_message，恢复跨游标的模型与耗时映射。 */
async function seedEventContext(file: string, offset: number): Promise<Map<string, EventRoundMeta>> {
  const out = new Map<string, EventRoundMeta>();
  if (offset <= 0) return out;
  const max = 2 * 1024 * 1024;
  const start = Math.max(0, offset - max);
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, 'r');
    const buf = Buffer.alloc(offset - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    for (const line of text.split('\n')) {
      if (!line.includes('request_header') && !line.includes('assistant_message')) continue;
      try {
        const j = JSON.parse(line) as { event?: Record<string, unknown> };
        const ev = j.event;
        if (!ev || typeof ev !== 'object') continue;
        const key = String(ev.turn) + ':' + String(ev.round);
        if (ev.kind === 'request_header' && typeof ev.model === 'string' && ev.model) {
          const cur = out.get(key) ?? {};
          cur.model = ev.model;
          out.set(key, cur);
        } else if (ev.kind === 'assistant_message') {
          const meta = ev.meta && typeof ev.meta === 'object' ? ev.meta as Record<string, unknown> : null;
          if (!meta) continue;
          const cur = out.get(key) ?? {};
          const providerModel = str(meta.provider_model);
          if (providerModel) cur.model = providerModel;
          const elapsed = num(meta.elapsed_ms);
          if (elapsed !== null) cur.elapsedMs = Math.round(elapsed);
          if (typeof meta.finish_reason === 'string') cur.finishReason = meta.finish_reason;
          out.set(key, cur);
        }
      } catch { /* 半行/坏行跳过 */ }
    }
  } catch { /* 前缀读失败：仅依赖本块上下文 */ }
  finally { if (fh) await fh.close().catch(() => {}); }
  return out;
}

/** 解析 .events 的一个完整行块：先扫全块收集 model/elapsed（usage 行在 assistant_message 之前），再产出 usage 事件。 */
async function parseEventsChunk(
  file: string, sessionId: string, offset: number, chunk: Buffer, fallbackTime: string,
): Promise<{ events: CallEvent[]; suspicious: number }> {
  const ctx = await seedEventContext(file, offset);
  const usageLines: Array<{ at?: number; ev: Record<string, unknown> }> = [];
  for (const rawLine of chunk.toString('utf8').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let j: { at?: unknown; event?: unknown };
    try { j = JSON.parse(trimmed) as { at?: unknown; event?: unknown }; } catch { continue; }
    const ev = j.event && typeof j.event === 'object' && !Array.isArray(j.event) ? j.event as Record<string, unknown> : null;
    if (!ev) continue;
    const key = String(ev.turn) + ':' + String(ev.round);
    if (ev.kind === 'request_header' && typeof ev.model === 'string' && ev.model) {
      const cur = ctx.get(key) ?? {};
      cur.model = ev.model;
      ctx.set(key, cur);
    } else if (ev.kind === 'assistant_message') {
      const meta = ev.meta && typeof ev.meta === 'object' ? ev.meta as Record<string, unknown> : null;
      if (!meta) continue;
      const cur = ctx.get(key) ?? {};
      const providerModel = str(meta.provider_model);
      if (providerModel) cur.model = providerModel;
      const elapsed = num(meta.elapsed_ms);
      if (elapsed !== null) cur.elapsedMs = Math.round(elapsed);
      if (typeof meta.finish_reason === 'string') cur.finishReason = meta.finish_reason;
      ctx.set(key, cur);
    } else if (ev.kind === 'usage') {
      usageLines.push({ at: typeof j.at === 'number' ? j.at : undefined, ev });
    }
  }

  const events: CallEvent[] = [];
  let suspicious = 0;
  for (const item of usageLines) {
    const ev = item.ev;
    const u = ev.usage && typeof ev.usage === 'object' && !Array.isArray(ev.usage) ? ev.usage as Record<string, unknown> : null;
    const prompt = num(u?.prompt);
    const completion = num(u?.completion);
    const cached = num(u?.cached);
    if (!u || (prompt === null && completion === null)) { suspicious++; continue; }
    const key = String(ev.turn) + ':' + String(ev.round);
    const meta = ctx.get(key) ?? {};
    events.push({
      software: 'atomcode', model: meta.model || 'unknown', upstream: 'atomcode', source: 'atomcode',
      tokensIn: prompt, tokensOut: completion, tokensCacheRead: cached,
      latencyMs: meta.elapsedMs ?? null, ok: true, time: isoOfMs(item.at) ?? fallbackTime, category: null,
      sessionId,
      dedupeKey: `atomcode:${sessionId}:events:${String(ev.turn)}:${String(ev.round)}:${prompt ?? 'n'}:${completion ?? 'n'}:${cached ?? 'n'}`,
      rawPayload: JSON.stringify({
        kind: 'usage', sessionId, turn: ev.turn, round: ev.round, model: meta.model || 'unknown',
        usage: u, elapsedMs: meta.elapsedMs ?? null, finishReason: meta.finishReason ?? null,
      }).slice(0, 16_000),
      schema_version: 1,
    });
  }
  return { events, suspicious };
}

// ── 新格式回退：.index turn_stats（events 被压缩/无 usage 行时）─────────────────

interface IndexTurnMeta {
  turnId: string;
  durationMs: number | null;
  errored: boolean;
  rounds: number | null;
  modelUsage: Array<{ model: string; input: number | null; output: number | null; cached: number | null }>;
}

interface IndexDoc {
  turns: IndexTurnMeta[];
  updatedAtIso: string | null;
}

function parseIndex(raw: string): IndexDoc | null {
  if (!raw.trim()) return null;
  try {
    const doc = JSON.parse(raw) as { turn_stats?: unknown; updated_at?: unknown };
    if (!Array.isArray(doc.turn_stats)) return null;
    const turns: IndexTurnMeta[] = [];
    for (const item of doc.turn_stats) {
      if (!item || typeof item !== 'object') continue;
      const ts = item as Record<string, unknown>;
      const modelUsage: IndexTurnMeta['modelUsage'] = [];
      if (Array.isArray(ts.model_usage)) {
        for (const mu of ts.model_usage) {
          if (!mu || typeof mu !== 'object') continue;
          const m = mu as Record<string, unknown>;
          const tok = m.tokens && typeof m.tokens === 'object' ? m.tokens as Record<string, unknown> : {};
          const input = num(tok.input);
          const output = num(tok.output);
          const cached = num(tok.cached_input);
          if (input === null && output === null && cached === null) continue;
          modelUsage.push({ model: str(m.model_id) || str(m.provider_id) || 'unknown', input, output, cached });
        }
      }
      const dur = num(ts.duration_ms);
      const rounds = num(ts.round_count);
      turns.push({
        turnId: String(ts.turn_id ?? ''),
        durationMs: dur === null ? null : Math.round(dur),
        errored: ts.errored === true,
        rounds: rounds === null ? null : Math.round(rounds),
        modelUsage,
      });
    }
    return { turns, updatedAtIso: isoOfMs(doc.updated_at) };
  } catch {
    return null;
  }
}

function indexHasTokens(doc: IndexDoc): boolean {
  return doc.turns.some(t => t.modelUsage.some(mu => (mu.input ?? 0) > 0 || (mu.output ?? 0) > 0 || (mu.cached ?? 0) > 0));
}

/**
 * 从 datalog/bill-* 文件名解析每轮开始时间：
 *   bill-<hash>/2026-09-04_00-12-50_530-<sessionId>-t21-p29240-i2.jsonl
 * 只读文件名（不读 estimated_tokens）；时间为 AtomCode 写入时的本机本地时间，换算成 ISO。
 */
async function readBillTurnTimes(env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = locateAtomCodeDatalog(env);
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const re = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_(\d{3})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-t(\d+)-/i;
  for (const d of dirs) {
    if (!d.isDirectory() || !d.name.startsWith('bill-')) continue;
    const files = await fs.readdir(path.join(root, d.name)).catch(() => []);
    for (const name of files) {
      if (!name.endsWith('.jsonl')) continue;
      const m = re.exec(name);
      if (!m) continue;
      const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7]));
      if (Number.isNaN(dt.getTime())) continue;
      const key = m[8].toLowerCase() + ':' + m[9];
      if (!out.has(key)) out.set(key, dt.toISOString());
    }
  }
  return out;
}

function indexEventsOf(sessionId: string, doc: IndexDoc, billTimes: Map<string, string>, fallbackTime: string): CallEvent[] {
  const events: CallEvent[] = [];
  for (const t of doc.turns) {
    if (!t.modelUsage.length) continue;
    const multi = t.modelUsage.length > 1;
    const time = billTimes.get(sessionId.toLowerCase() + ':' + t.turnId) ?? doc.updatedAtIso ?? fallbackTime;
    for (const mu of t.modelUsage) {
      if (mu.input === null && mu.output === null && mu.cached === null) continue;
      const prompt = (mu.input ?? 0) + (mu.cached ?? 0); // index 的 input 不含缓存 ⇒ 换算成含缓存 tokensIn
      if (prompt <= 0 && (mu.output ?? 0) <= 0) continue;
      events.push({
        software: 'atomcode', model: mu.model, upstream: 'atomcode', source: 'atomcode',
        tokensIn: prompt, tokensOut: mu.output, tokensCacheRead: mu.cached,
        latencyMs: multi ? null : t.durationMs, ok: !t.errored, time, category: null,
        sessionId,
        dedupeKey: `atomcode:${sessionId}:index:${t.turnId}:${mu.model}:${prompt}:${mu.output ?? 'n'}:${mu.cached ?? 'n'}`,
        rawPayload: JSON.stringify({
          kind: 'turn_stats', sessionId, turn: t.turnId, model: mu.model,
          tokens: { input: mu.input, output: mu.output, cachedInput: mu.cached },
          durationMs: t.durationMs, errored: t.errored, rounds: t.rounds,
          timeSource: billTimes.has(sessionId.toLowerCase() + ':' + t.turnId) ? 'bill-filename' : 'index.updated_at',
        }).slice(0, 16_000),
        schema_version: 1,
      });
    }
  }
  return events;
}

// ── 旧格式 .jsonl + .meta + .snapshot ───────────────────────────────────────

interface LegacyTurnMeta {
  durationMs: number | null;
  errored: boolean;
  modelUsage: Array<{ model: string; input: number | null; output: number | null; cached: number | null }>;
}

interface LegacyMetaDoc {
  turns: Map<string, LegacyTurnMeta>;
  updatedAtIso: string | null;
}

async function readLegacyMeta(file?: string): Promise<LegacyMetaDoc | null> {
  if (!file) return null;
  const raw = await fs.readFile(file, 'utf8').catch(() => '');
  if (!raw.trim()) return null;
  try {
    const doc = JSON.parse(raw) as { turn_stats?: unknown; updated_at?: unknown };
    const turns = new Map<string, LegacyTurnMeta>();
    if (Array.isArray(doc.turn_stats)) {
      for (const item of doc.turn_stats) {
        if (!item || typeof item !== 'object') continue;
        const ts = item as Record<string, unknown>;
        const modelUsage: LegacyTurnMeta['modelUsage'] = [];
        if (Array.isArray(ts.model_usage)) {
          for (const mu of ts.model_usage) {
            if (!mu || typeof mu !== 'object') continue;
            const m = mu as Record<string, unknown>;
            const tok = m.tokens && typeof m.tokens === 'object' ? m.tokens as Record<string, unknown> : {};
            const input = num(tok.input);
            const output = num(tok.output);
            const cached = num(tok.cached_input);
            if (input === null && output === null && cached === null) continue;
            modelUsage.push({ model: str(m.model_id) || str(m.provider_id) || 'unknown', input, output, cached });
          }
        }
        const dur = num(ts.duration_ms);
        turns.set(String(ts.turn_id ?? ''), {
          durationMs: dur === null ? null : Math.round(dur),
          errored: ts.errored === true,
          modelUsage,
        });
      }
    }
    return { turns, updatedAtIso: isoOfMs(doc.updated_at) };
  } catch {
    return null;
  }
}

interface SnapshotRound {
  turn: string;
  round: string;
  model: string;
  prompt: number | null;
  completion: number | null;
  cached: number | null;
  elapsedMs: number | null;
  finishReason: string | null;
}

interface SnapshotDoc {
  rounds: SnapshotRound[];
  messageCount: number;
  systemModel: string | null;
}

function parseSnapshot(raw: string): SnapshotDoc | null {
  if (!raw.trim()) return null;
  try {
    const doc = JSON.parse(raw) as { messages?: unknown };
    const messages = Array.isArray(doc.messages) ? doc.messages : [];
    let systemModel: string | null = null;
    const rounds: SnapshotRound[] = [];
    for (const item of messages) {
      if (!item || typeof item !== 'object') continue;
      const m = item as Record<string, unknown>;
      if (m.role === 'System' && !systemModel && typeof m.text === 'string') {
        const hit = /running the ([A-Za-z0-9._\/-]+) model/i.exec(m.text);
        if (hit) systemModel = hit[1];
      } else if (m.role === 'Assistant') {
        const meta = m.meta && typeof m.meta === 'object' ? m.meta as Record<string, unknown> : null;
        if (!meta) continue;
        const t = meta.tokens && typeof meta.tokens === 'object' ? meta.tokens as Record<string, unknown> : null;
        if (!t) continue;
        const prompt = num(t.prompt);
        const completion = num(t.completion);
        const cached = num(t.cached);
        if (prompt === null && completion === null) continue;
        const elapsed = num(meta.elapsed_ms);
        rounds.push({
          turn: String(meta.turn_id ?? ''),
          round: String(meta.round ?? ''),
          model: str(meta.provider_model) || systemModel || 'unknown',
          prompt, completion, cached,
          elapsedMs: elapsed === null ? null : Math.round(elapsed),
          finishReason: typeof meta.finish_reason === 'string' ? meta.finish_reason : null,
        });
      }
    }
    return { rounds, messageCount: messages.length, systemModel };
  } catch {
    return null;
  }
}

function snapshotEventsOf(
  sessionId: string, snap: SnapshotDoc, turnTimes: Map<string, string>, sessionUpdatedIso: string | null, fallbackTime: string,
): CallEvent[] {
  const events: CallEvent[] = [];
  for (const r of snap.rounds) {
    if (r.prompt === null && r.completion === null) continue;
    const turnIso = turnTimes.get(r.turn);
    events.push({
      software: 'atomcode', model: r.model || snap.systemModel || 'unknown', upstream: 'atomcode', source: 'atomcode',
      tokensIn: r.prompt, tokensOut: r.completion, tokensCacheRead: r.cached,
      latencyMs: r.elapsedMs, ok: r.finishReason !== 'error', time: turnIso ?? sessionUpdatedIso ?? fallbackTime, category: null,
      sessionId,
      dedupeKey: `atomcode:${sessionId}:snapshot:${r.turn}:${r.round}:${r.prompt ?? 'n'}:${r.completion ?? 'n'}:${r.cached ?? 'n'}`,
      rawPayload: JSON.stringify({
        kind: 'snapshot_meta', sessionId, turn: r.turn, round: r.round, model: r.model,
        usage: { prompt: r.prompt, completion: r.completion, cached: r.cached },
        elapsedMs: r.elapsedMs, finishReason: r.finishReason,
        timeSource: turnIso ? 'jsonl-turn' : 'session_updated_at',
      }).slice(0, 16_000),
      schema_version: 1,
    });
  }
  return events;
}

/**
 * 解析一条旧会话 .jsonl 行：
 * - 若 .meta 该 turn 有 model_usage（按 turn 聚合了全部轮次）⇒ 用它的 input/output/cached_input（input 不含缓存，换算为含缓存 tokensIn）；
 * - 否则回退本行 usage（prompt 含 cached），模型 unknown。
 */
function parseLegacyLine(
  row: Record<string, unknown>, sessionId: string, meta: Map<string, LegacyTurnMeta> | null, fallbackTime: string,
): { events: CallEvent[]; suspicious: boolean } {
  if (row.undone === true) return { events: [], suspicious: false };
  const turnKey = String(row.turn_id ?? '');
  const ts = meta?.get(turnKey);
  const time = isoOfValue(row.iso) ?? isoOfValue(row.ts) ?? isoOfValue(row.started_at) ?? fallbackTime;
  if (ts?.modelUsage.length) {
    const multi = ts.modelUsage.length > 1;
    const events: CallEvent[] = [];
    for (const mu of ts.modelUsage) {
      if (mu.input === null && mu.output === null && mu.cached === null) continue;
      const prompt = (mu.input ?? 0) + (mu.cached ?? 0); // .meta input 不含缓存 ⇒ 换算成含缓存输入
      events.push({
        software: 'atomcode', model: mu.model, upstream: 'atomcode', source: 'atomcode',
        tokensIn: prompt, tokensOut: mu.output, tokensCacheRead: mu.cached,
        latencyMs: multi ? null : ts.durationMs, ok: !ts.errored, time, category: null,
        sessionId,
        dedupeKey: `atomcode:${sessionId}:turn:${turnKey}:${mu.model}:${prompt}:${mu.output ?? 'n'}:${mu.cached ?? 'n'}`,
        rawPayload: JSON.stringify({
          kind: 'turn_stats', sessionId, turn: turnKey, model: mu.model,
          tokens: { input: mu.input, output: mu.output, cachedInput: mu.cached },
          durationMs: ts.durationMs, errored: ts.errored,
        }).slice(0, 16_000),
        schema_version: 1,
      });
    }
    return { events, suspicious: false };
  }
  const usage = row.usage && typeof row.usage === 'object' && !Array.isArray(row.usage) ? row.usage as Record<string, unknown> : null;
  if (usage) {
    const prompt = num(usage.prompt);
    const completion = num(usage.completion);
    const cached = num(usage.cached);
    if (prompt === null && completion === null) return { events: [], suspicious: true };
    return {
      events: [{
        software: 'atomcode', model: 'unknown', upstream: 'atomcode', source: 'atomcode',
        tokensIn: prompt, tokensOut: completion, tokensCacheRead: cached,
        latencyMs: null, ok: !(ts?.errored === true), time, category: null,
        sessionId,
        dedupeKey: `atomcode:${sessionId}:legacy:${turnKey}:${prompt ?? 'n'}:${completion ?? 'n'}:${cached ?? 'n'}`,
        rawPayload: JSON.stringify({ kind: 'legacy_usage', sessionId, turn: turnKey, usage }).slice(0, 16_000),
        schema_version: 1,
      }],
      suspicious: false,
    };
  }
  return { events: [], suspicious: false };
}

// ── 适配器 ──────────────────────────────────────────────────────────────────

export const atomcodeAdapter: SourceAdapter = {
  id: 'atomcode',
  label: 'AtomCode',
  granularity: 'single',
  capabilities: ['latency', 'cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateAtomCodeSessions(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：全部会话文件（.events / .index / .jsonl / .meta / .snapshot）的 mtime+size 哈希。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    const sessions = await listSessions(locateAtomCodeSessions(env));
    const files = sessions.flatMap(s => [s.events, s.index, s.jsonl, s.meta, s.snapshot].filter((x): x is string => Boolean(x)));
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const sessions = await listSessions(locateAtomCodeSessions(env));
    const targets: Array<{ file: string; session: SessionFiles; legacy?: boolean }> = [];
    for (const s of sessions) {
      if (s.events) {
        targets.push({ file: s.events, session: s });
      } else if (s.jsonl) {
        targets.push({ file: s.jsonl, session: s, legacy: true });
      }
    }
    targets.sort((a, b) => a.file.localeCompare(b.file));
    if (!targets.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };

    const state = await readCursorState(stateFile);
    const knownFiles = Object.keys(state.files).length;
    const pathsChanged = knownFiles > 0 && targets.every(t => !(t.file in state.files));
    const nextFiles: Record<string, number> = { ...state.files };
    const events: CallEvent[] = [];
    let rows = 0;
    let stalled = false;
    let billTimes: Map<string, string> | null = null;

    for (const item of targets) {
      const bytes = await fs.readFile(item.file).catch(() => null);
      if (!bytes) continue;
      rows++;
      let offset = state.files[item.file] ?? 0;
      if (offset > bytes.length) offset = 0; // 截断/重写：从头读，靠 dedupeKey 幂等
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      const st = await fs.stat(item.file).catch(() => null);
      const fallbackTime = new Date(st?.mtimeMs ?? 0).toISOString();

      if (!item.legacy) {
        const s = item.session;
        const fullText = bytes.toString('utf8');
        const hasUsageEvents = fullText.includes('"kind":"usage"') || fullText.includes('"kind": "usage"');
        // 旧版 .events 被压缩/不含 usage 事件时：改用 .index turn_stats（完整按 turn 聚合）+ bill 文件名时间戳
        if (!hasUsageEvents && s.index) {
          const indexBytes = await fs.readFile(s.index).catch(() => null);
          const indexDoc = indexBytes ? parseIndex(indexBytes.toString('utf8')) : null;
          if (indexBytes && indexDoc && indexHasTokens(indexDoc)) {
            // 同一份 index 内容只发一次（state 记录内容指纹；index 更新后重发全量由 dedupeKey 去重）
            const stamp = contentStamp(indexBytes);
            if (state.files[s.index] !== stamp) {
              if (!billTimes) billTimes = await readBillTurnTimes(env);
              events.push(...indexEventsOf(s.sessionId, indexDoc, billTimes, fallbackTime));
              nextFiles[s.index] = stamp;
            }
            nextFiles[item.file] = offset + (lastNewline >= 0 ? lastNewline + 1 : 0);
            continue;
          }
        }
        if (lastNewline < 0) continue; // 还没有完整行，等下一轮
        const res = await parseEventsChunk(item.file, s.sessionId, offset, chunk.subarray(0, lastNewline + 1), fallbackTime);
        events.push(...res.events);
        const nextOffset = safeAdvanceOffset(offset, lastNewline, res.suspicious, res.events.length);
        if (nextOffset === offset && res.suspicious > 0 && res.events.length === 0) stalled = true;
        nextFiles[item.file] = nextOffset;
        continue;
      }

      // ── 旧格式会话 ──
      const s = item.session;
      const metaDoc = await readLegacyMeta(s.meta);
      const metaHasModelUsage = !!metaDoc && [...metaDoc.turns.values()].some(t => t.modelUsage.length > 0);
      const fullText = bytes.toString('utf8');
      const jsonlLines = fullText.split('\n');

      if (!metaHasModelUsage && s.snapshot) {
        // meta 无 model_usage 的早期会话：.snapshot 的 messages[].meta.tokens 是逐轮精确用量
        const snapBytes = await fs.readFile(s.snapshot).catch(() => null);
        const snap = snapBytes ? parseSnapshot(snapBytes.toString('utf8')) : null;
        if (snapBytes && snap && snap.rounds.length) {
          // 同一份 snapshot 只发一次（按内容指纹判重；变化时重发全量由 dedupeKey 去重）
          const snapStamp = contentStamp(snapBytes);
          if (state.files[s.snapshot] !== snapStamp) {
            const turnTimes = new Map<string, string>();
            for (const line of jsonlLines) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              let row: Record<string, unknown> | null = null;
              try { const v = JSON.parse(trimmed) as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) row = v as Record<string, unknown>; } catch { row = null; }
              if (!row) continue;
              const iso = isoOfValue(row.iso) ?? isoOfValue(row.ts) ?? isoOfValue(row.started_at);
              if (iso) turnTimes.set(String(row.turn_id ?? ''), iso);
            }
            events.push(...snapshotEventsOf(s.sessionId, snap, turnTimes, metaDoc?.updatedAtIso ?? null, fallbackTime));
            nextFiles[s.snapshot] = snapStamp;
          }
          // 整文件消费（按完整行推进游标；无完整行时保持原游标；仍记录文件键用于 pathsChanged 判定）
          nextFiles[item.file] = offset + (lastNewline >= 0 ? lastNewline + 1 : 0);
          continue;
        }
      }

      if (lastNewline < 0) continue;
      const complete = chunk.subarray(0, lastNewline + 1);
      let emittedFromFile = 0;
      let suspicious = 0;
      for (const line of complete.toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row: Record<string, unknown> | null = null;
        try {
          const v = JSON.parse(trimmed) as unknown;
          if (v && typeof v === 'object' && !Array.isArray(v)) row = v as Record<string, unknown>;
        } catch { /* 非 JSON 行跳过 */ }
        if (!row) continue;
        const res = parseLegacyLine(row, s.sessionId, metaDoc?.turns ?? null, fallbackTime);
        if (res.suspicious) { suspicious++; continue; }
        events.push(...res.events);
        emittedFromFile += res.events.length;
      }
      const nextOffset = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
      if (nextOffset === offset && suspicious > 0 && emittedFromFile === 0) stalled = true;
      nextFiles[item.file] = nextOffset;
    }

    return {
      ok: true, emitted: events.length, rows, events,
      state: { version: ADAPTER_STATE_VERSION, files: nextFiles } as CursorState,
      pathsChanged, stalled,
    };
  },
};
