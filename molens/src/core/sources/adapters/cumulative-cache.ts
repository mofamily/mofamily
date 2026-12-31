// 「累计缓存读」会话适配器工厂（2026-12-28）
//
// ⚠️ 2026-12-30 实测校正：MiniMax 与 AutoClaw 的 cacheRead **语义不同**，不能共用一套换算。
//   · MiniMax：`cacheRead` 是**每次调用的真实缓存读**（per-call）。证据（本机 messages.jsonl 实测）：
//     - 行内恒等式 `totalTokens == input + output + cacheRead` 1689/1689 行成立；
//     - `cacheRead(i) ≈ input(i-1) + cacheRead(i-1)`（即「上一轮完整上下文」）1663/1674（99%）；
//     - `cacheRead > totalTokens` 的行 0/1689（单次值不可能超过 total）；
//     - 692 行会话 raw_sum(cacheRead)=292M vs 最后一行上下文 791K ⇒ 比值 369.6（每轮都在重读整个上下文）。
//     ⇒ 必须**原始求和**，差分会把 499M 压成 4.2M（错 117 倍）。
//   · AutoClaw：`cacheRead` 是 **run 内累计值**（cumulative）。证据：
//     - `cacheRead > contextTokens` 111/125 行（累计值会超过单次上下文，单次值不可能）；
//     - `contextTokens == Δinput + ΔcacheRead` 59/59；
//     - cacheRead 单调递增且无 reset；
//     ⇒ 必须**差分**。
//
// 为什么需要这个工厂：MiniMax 与 AutoClaw 的 usage 结构同构（message.usage / neutral-session-entry-v2），
// 通用 session-spec 按行直存 ⇒ 对 AutoClaw 这种累计值会把缓存读重复计几十到几百倍。
// 这里按 spec.cacheReadMode 区分两种换算。
//
// 两种落盘格式（区别只在「取哪几个字段」与「input 是不是累计值」）：
//   1. 旧版（~/.openclaw-autoclaw/agents/*/sessions/*.jsonl、MiniMax messages.jsonl）：
//      `message.usage` = { input(当次), output, cacheRead, cacheWrite }；
//   2. AutoClaw 官方版（%APPDATA%\AutoClaw-official\accounts\<id>\runtime\traces\<session>\transcript-<run>.jsonl）：
//      `neutral-session-entry-v2` 的 `entryType:"assistant"` 行，`payload.data.usage` 里
//      **input 与 cacheRead 都是本 run 内累计值**（实测 299/299 行：contextTokens = Δinput + ΔcacheRead），
//      output 是当次；`entryType:"answer"` 行是整轮汇总（inputTokens/outputTokens/totalTokens）⇒ 不取，否则重复计。
//      cacheRead 按 run 重置（每个 transcript 文件一个 run），所以按文件各自累计即可。
//
// 跨行状态：增量读（游标切在两条用量之间）时，要用**读之前**的那条累计值当基线 ——
// 这里向前回扫文件里最后一条用量行（JSON 解析，不依赖字段顺序）找回来（找不到就当 0，宁可少算也不虚高）。
// 该回扫只在 `cacheReadMode === 'cumulative'` 时用到。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { readCursorState, safeAdvanceOffset } from './state.ts';
import { fingerprintOfFiles } from './fingerprint.ts';

export interface CumulativeCacheSpec {
  id: string;
  label: string;
  capabilities: SourceAdapter['capabilities'];
  /**
   * cacheRead 的语义：
   * · 'per-call'（MiniMax）—— 每行就是本次调用的真实缓存读，直接原样入账；
   * · 'cumulative'（AutoClaw）—— 累计值，需要按行差分（累计值变小按新一轮从 0 起算）。
   */
  cacheReadMode: 'per-call' | 'cumulative';
  /** 源根目录（按顺序找第一个存在的；可异步——需要先列目录再拼子目录时用）。 */
  roots(env?: NodeJS.ProcessEnv): string[] | Promise<string[]>;
  /** 递归匹配文件。 */
  match(file: string): boolean;
  /** 模型名（默认 row.message.model）。 */
  modelOf?(row: Record<string, unknown>): string;
  /** 会话 id（默认 row.sessionId / row.message.sessionId）。 */
  sessionOf?(row: Record<string, unknown>): string | null;
  /** 该次调用的唯一标识（默认 row.id / row.message_id / row.message.responseId）。 */
  idOf?(row: Record<string, unknown>, fallback: string): string;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function iso(v: unknown): string | null {
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  if (typeof v === 'number' && v > 1e11 && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/** 一行用量（两种格式摊平后的同构形状）。 */
export interface UsageRow {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  /** true = input 也是累计值（官方版 neutral-session-entry-v2）；false = input 是当次新鲜输入。 */
  inputCumulative: boolean;
  time: string | null;
  model: string;
  sessionId: string | null;
  id: string;
  /** 原始 usage 对象（写 rawPayload 备查用）。 */
  usage: Record<string, unknown>;
}

/** 官方版（neutral-session-entry-v2）：entryType=assistant 且 payload.data.usage 存在。answer 行是整轮汇总，不取。 */
export function neutralUsage(row: Record<string, unknown>): UsageRow | null {
  if (row.entryType !== 'assistant') return null;
  const data = asRecord(asRecord(row.payload)?.data);
  const usage = asRecord(data?.usage);
  if (!usage) return null;
  const model = asRecord(data?.model)?.model;
  return {
    input: num(usage.input), output: num(usage.output),
    cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite),
    inputCumulative: true,
    time: iso(row.committedAt) ?? iso(data?.startedAt),
    model: typeof model === 'string' && model ? model : 'unknown',
    sessionId: typeof row.sessionId === 'string' ? row.sessionId : null,
    id: typeof row.entryId === 'string' ? row.entryId : '',
    usage,
  };
}

/** 旧版格式：message.usage（input 当次、cacheRead/cacheWrite 累计）。 */
export function legacyUsage(row: Record<string, unknown>, spec?: Pick<CumulativeCacheSpec, 'modelOf' | 'sessionOf' | 'idOf'>, file = ''): UsageRow | null {
  const message = asRecord(row.message);
  const usage = asRecord(message?.usage);
  if (!usage) return null;
  const input = num(usage.input);
  const output = num(usage.output);
  const time = iso(message?.timestamp) ?? iso(row.timestamp);
  const model = spec?.modelOf ? spec.modelOf(row) : String(message?.model ?? 'unknown');
  const fallback = `${time}:${model}:${input ?? 0}:${output ?? 0}`;
  // 旧版 session 文件（~/.openclaw-autoclaw/agents/*/sessions/<uuid>.jsonl）行内不带 sessionId，
  // 但文件名就是会话 id ⇒ 从路径回退，避免整批 sessionId 为 null。
  const fromPath = file ? path.basename(file).replace(/\.jsonl$/i, '') : '';
  const sessionId = spec?.sessionOf ? spec.sessionOf(row) : (typeof row.sessionId === 'string' ? row.sessionId : null);
  return {
    input, output,
    cacheRead: num(usage.cacheRead), cacheWrite: num(usage.cacheWrite),
    inputCumulative: false, time, model,
    sessionId: sessionId ?? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fromPath) ? fromPath : null),
    id: spec?.idOf ? spec.idOf(row, fallback) : fallback,
    usage,
  };
}

/** 一行 → 用量样本（官方版优先，其次旧版；都不是返回 null）。 */
export function usageOfRow(row: Record<string, unknown>, spec?: Pick<CumulativeCacheSpec, 'modelOf' | 'sessionOf' | 'idOf'>, file = ''): UsageRow | null {
  return neutralUsage(row) ?? legacyUsage(row, spec, file);
}

interface CumulativeBase { input: number; cacheRead: number; cacheWrite: number; inputCumulative: boolean; found: boolean }

/** 回扫：找出 offset 之前最后一条用量行的累计值（按行 JSON 解析，不依赖字段顺序 / 嵌套位置）。 */
function scanBaseBefore(bytes: Buffer, absOffset: number, spec?: Pick<CumulativeCacheSpec, 'modelOf' | 'sessionOf' | 'idOf'>): CumulativeBase {
  const empty: CumulativeBase = { input: 0, cacheRead: 0, cacheWrite: 0, inputCumulative: false, found: false };
  if (absOffset <= 0) return empty;
  const lines = bytes.subarray(0, absOffset).toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const sample = usageOfRow(row, spec);
    if (!sample) continue;
    return {
      input: sample.input ?? 0, cacheRead: sample.cacheRead ?? 0, cacheWrite: sample.cacheWrite ?? 0,
      inputCumulative: sample.inputCumulative, found: true,
    };
  }
  return empty;
}

/**
 * 回扫：游标切在两条用量之间时，找出「上一条」的累计 cacheRead 当基线（旧格式导出保留，供测试/兼容）。
 * 找不到（offset 之前没有任何完整用量行）返回 null。
 */
export function lastCumulativeCacheReadBefore(bytes: Buffer, absOffset: number): number | null {
  const base = scanBaseBefore(bytes, absOffset);
  return base.found ? base.cacheRead : null;
}

/** 累计值 → 本次增量。累计值变小 = 新一轮开始（一个文件里装了多个 run / 会话）⇒ 按「从 0 起算」取本轮首个值。 */
function delta(raw: number, prev: number): number {
  return raw >= prev ? raw - prev : raw;
}

/** 「行里带 usage 对象」的样子：用来发现「格式又变了」——有 usage 但认不出形状，不能静默跳过。 */
const USAGE_OBJECT_RE = /"usage"\s*:\s*\{/;

async function listFiles(roots: string[], match: (file: string) => boolean, depth = 0): Promise<string[]> {
  if (depth > 7) return [];
  const out: string[] = [];
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) out.push(...await listFiles([full], match, depth + 1));
      else if (entry.isFile() && match(full)) out.push(full);
    }
  }
  return out;
}

export function makeCumulativeCacheAdapter(spec: CumulativeCacheSpec): SourceAdapter {
  const rootsOf = async (env: NodeJS.ProcessEnv = process.env): Promise<string[]> => await spec.roots(env);
  return {
    id: spec.id, label: spec.label, granularity: 'single', capabilities: spec.capabilities,
    async locate(env = process.env) {
      for (const root of await rootsOf(env)) {
        if ((await fs.stat(root).catch(() => null))?.isDirectory()) return root;
      }
      return null;
    },
    /** 源指纹：会话文件集合的 mtime+size 哈希（文件没变就没有新数据）。 */
    async fingerprint({ env = process.env }): Promise<string | null> {
      const files = await listFiles(await rootsOf(env), spec.match);
      return fingerprintOfFiles(files);
    },
    async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
      const files = await listFiles(await rootsOf(env), spec.match);
      if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
      const state = await readCursorState(stateFile);
      const knownFiles = Object.keys(state.files).length;
      const hits = knownFiles > 0 ? files.filter(file => file in state.files).length : 0;
      const pathsChanged = knownFiles > 0 && hits === 0;
      const events: CallEvent[] = [];
      const errors: string[] = [];
      for (const file of files) {
        const bytes = await fs.readFile(file).catch(() => null);
        if (!bytes) continue;
        let offset = state.files[file] ?? 0;
        if (offset > bytes.length) offset = 0;
        const chunk = bytes.subarray(offset);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) continue;
        const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
        // 基线：增量读时回扫上一条用量行的累计值；全量读时从 0 开始。
        const base = offset > 0 ? scanBaseBefore(bytes, offset, spec) : { input: 0, cacheRead: 0, cacheWrite: 0, inputCumulative: false, found: false };
        let cumulativeRead = base.cacheRead;
        let cumulativeWrite = base.cacheWrite;
        let cumulativeInput = base.inputCumulative ? base.input : 0;
        let suspicious = 0;
        let emittedFromFile = 0;
        let unrecognized = 0;
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let row: Record<string, unknown>;
          try { row = JSON.parse(trimmed) as Record<string, unknown>; }
          catch { continue; }
          if (!row || typeof row !== 'object') continue;
          const sample = usageOfRow(row, spec, file);
          if (!sample) {
            // 不是用量行（request / tool_call / tool_result / trace …）——但若行里明明有 usage 对象、
            // 又是「该带用量的行」（assistant / 无 entryType 的旧版行）却认不出来 ⇒ 格式可能又变了：
            // 计入 unrecognized，下面「不推进游标 + 报错」，避免静默把用量跳过。
            if ((row.entryType === undefined || row.entryType === 'assistant') && USAGE_OBJECT_RE.test(trimmed)) unrecognized++;
            continue;
          }
          const { input, output } = sample;
          if (input === null && output === null) {
            // usage 对象在、却连 input / output 都没有 ⇒ 形状认不出（格式可能又变了），不能当普通行跳过
            if (row.entryType === undefined || row.entryType === 'assistant') unrecognized++;
            continue;
          }
          if (!sample.time) { suspicious++; continue; }
          // 按 spec.cacheReadMode 决定是否换算：
          //   per-call（MiniMax）—— 原样（每行就是本次调用的真实缓存读）；
          //   cumulative（AutoClaw）—— 累计值 → 本次增量（首次读到按 0 计；累计值变小按新一轮从 0 起算）。
          let tokensIn = input ?? 0;
          if (sample.inputCumulative && input !== null) {
            tokensIn = delta(input, cumulativeInput);
            cumulativeInput = input;
          }
          const tokensCacheRead = sample.cacheRead === null
            ? null
            : spec.cacheReadMode === 'per-call'
              ? sample.cacheRead
              : delta(sample.cacheRead, cumulativeRead);
          const tokensCacheWrite = sample.cacheWrite === null
            ? null
            : spec.cacheReadMode === 'per-call'
              ? sample.cacheWrite
              : delta(sample.cacheWrite, cumulativeWrite);
          if (spec.cacheReadMode === 'cumulative') {
            if (sample.cacheRead !== null) cumulativeRead = sample.cacheRead;
            if (sample.cacheWrite !== null) cumulativeWrite = sample.cacheWrite;
          }
          // 全 0 行（失败请求 / delivery-mirror 这类镜像消息）不造事件：与 session-specs 的 buildEvent 同口径。
          // 实测 AutoClaw 372 条里有 4 条（3 条 404 error + 1 条 delivery-mirror，四类 token 全 0）。
          // 累计基线在上面已照常更新 ⇒ 跳过这一行不影响下一条的增量。
          if (tokensIn + (output ?? 0) + (tokensCacheRead ?? 0) + (tokensCacheWrite ?? 0) <= 0) continue;
          const dedupe = sample.id || `${sample.time}:${sample.model}:${input ?? 0}:${output ?? 0}`;
          events.push({
            software: spec.id, model: sample.model, upstream: spec.id, source: spec.id,
            tokensIn, tokensOut: output ?? 0,
            tokensCacheRead,
            tokensCacheWrite,
            latencyMs: null, ok: true, time: sample.time, category: null,
            sessionId: sample.sessionId,
            dedupeKey: `${spec.id}:${dedupe}`,
            // 原始累计值留一份，便于日后核对「累计 vs 增量」
            rawPayload: JSON.stringify({ ...row, usage: { ...sample.usage, cacheReadCumulative: sample.cacheRead, cacheReadDelta: tokensCacheRead } }).slice(0, 16_000),
            schema_version: 1,
          });
          emittedFromFile++;
        }
        if (unrecognized > 0) {
          // 有认不出的用量行：该文件游标不推进（等适配器更新后重采），并把原因报上去（来源表会显示「采集失败」）
          errors.push(`${path.basename(file)}：${unrecognized} 行带 usage 但格式无法识别（落盘格式可能又变了），已暂停推进游标`);
        } else {
          state.files[file] = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
        }
      }
      return {
        ok: errors.length === 0, ...(errors.length ? { error: errors.slice(0, 3).join('；') } : {}),
        emitted: events.length, rows: files.length, events, state, pathsChanged,
      };
    },
  };
}
