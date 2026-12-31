// 通用 JSONL 增量读取器（**模板方法**）：把「按字节游标只消费完整行」的骨架收敛到一处。
//
// 背景：WorkBuddy / Claude Code / Codex / Qoder CN / 会话类适配器各自抄了一遍同样的循环
// （读游标 → 取增量 → 找最后一个换行 → 逐行解析 → safeAdvanceOffset 推进）。
// 抄写的后果是「可疑行不推进游标」这条守卫在某几款里写漏、在某几款里口径不一。
// 现在骨架统一在这里，各适配器只提供两件事：
//   parse(row, rawLine, file)  —— 一行 JSON 对象 → CallEvent | null（不认识的行返回 null）
//   isSuspicious(line, parsed)  —— 「看着像该认识、却没解析出事件」的行返回 true
//                                  （疑似协议变更 ⇒ 零产出时不推进游标，留待下轮/修复后重试）
//
// 纪律：只读源文件；**不写账本、不写游标**（游标快照交主进程在入账成功后落盘）。

import fs from 'node:fs/promises';
import type { CallEvent } from '@mofamily/kernel';
import { readCursorState, safeAdvanceOffset, type CursorState } from './state.ts';

export interface JsonlCursorOptions {
  /** 要读的文件（调用方负责按适配器的匹配规则筛好）。 */
  files: string[];
  /** 游标文件路径（`<dataDir>/<adapter>-state.json`）。 */
  stateFile: string;
  /** 一行 JSON 对象 → 事件；返回 null 表示这行不是用量行。 */
  parse(row: Record<string, unknown>, rawLine: string, file: string): CallEvent | null;
  /** 该行是否「疑似协议不匹配」；parsed 为 null 表示这一行连 JSON 对象都不是。 */
  isSuspicious(line: string, parsed: Record<string, unknown> | null): boolean;
  /** rows 口径：true = 文件数 + 坏行数（历史行为，仅个别适配器需要）；默认只算文件数。 */
  countBadLinesInRows?: boolean;
}

/**
 * 判断一行「像用量行」的通用特征：行文本里出现 usage / tokens 类字段名。
 * 各适配器的 isSuspicious 用它当门槛，避免把**所有 JSON 行**都判为可疑——
 * 那样只要某个文件里全是非用量行（session 元数据 / user 消息 / 工具调用），
 * 该文件就永远零产出 ⇒ safeAdvanceOffset 永不推进 ⇒ 每轮重读整个文件（游标停在 0）。
 */
export const USAGE_HINT_RE = /"(usage|token_usage|tokenUsage|token_info|tokenInfo|tokens|token_count|tokenCount|rawUsage|input_tokens|output_tokens|prompt_tokens|completion_tokens)"\s*:/;

/** 一行里出现「数值型 token 字段」：说明用量对象结构可识别（哪怕值全 0 也是合法的零用量行，不算可疑）。 */
export const USAGE_NUMERIC_RE = /"(input|output|input_tokens|output_tokens|prompt_tokens|completion_tokens|promptTokens|completionTokens|inputTokens|outputTokens|cacheRead|cacheWrite|cache_read_input_tokens|cache_creation_input_tokens|cached_tokens|totalTokens|total_tokens)"\s*:\s*-?\d/;

/** 递归找「非空对象」形态的用量字段（`token_usage: null` / `"usage": {}` 不算）。 */
function hasValuedUsageObject(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 4) return false;
  if (Array.isArray(value)) return value.some(v => hasValuedUsageObject(v, depth + 1));
  const obj = value as Record<string, unknown>;
  for (const [key, v] of Object.entries(obj)) {
    if (USAGE_HINT_RE.test(`"${key}":`) && v && typeof v === 'object' && !Array.isArray(v)) {
      if (Object.keys(v as Record<string, unknown>).length > 0) return true;
    }
    if (hasValuedUsageObject(v, depth + 1)) return true;
  }
  return false;
}

/**
 * 一行是否「疑似协议不匹配」：带 usage 类字段名、却连数值型 token 字段都没有。
 * 这样既能发现格式变更（字段改名 / 结构变化 ⇒ 不推进游标、留待修复后重读），
 * 又不会把**全 0 token 的合法用量行**误判为可疑（否则纯零用量文件永远推进不了游标）。
 *
 * 判定分两层（优先用解析后的对象结构，避免文本正则误伤）：
 *   ① `token_usage: null` / `"usage": {}` 这类「字段在、值为空」是**合法非用量行**（CodeArts 的 User/Tool 行、
 *      ZCode 的 error 行就是这样）⇒ 不算可疑；
 *   ② 只有「usage 是非空对象」却取不出任何数值 token 字段，才说明结构变了。
 */
export function looksLikeUsageLine(line: string, parsed?: Record<string, unknown> | null): boolean {
  if (parsed) {
    if (!hasValuedUsageObject(parsed)) return false;
    return !USAGE_NUMERIC_RE.test(line);
  }
  // 没有解析结果时退回纯文本判定（保守：宁可判可疑，也不把结构变化当成普通行跳过）
  return USAGE_HINT_RE.test(line) && !USAGE_NUMERIC_RE.test(line);
}

export interface JsonlCursorResult {
  events: CallEvent[];
  /** 入账成功后要写的游标快照；null = 没有可读文件（不落游标）。 */
  state: CursorState | null;
  /** 读过的文件/行数（UI 回显用）。 */
  rows: number;
  /** 解析不出事件的行数（含正常跳过的 user/tool 行，仅统计用途）。 */
  badLines: number;
  /** 游标里的文件一个都没出现在本次扫描里 ⇒ 换机/改家目录/搬盘符。 */
  pathsChanged: boolean;
  /** 有文件因「疑似协议不匹配且零产出」停在原游标 ⇒ 主进程不得记源指纹（否则下轮门控跳过、永不重试）。 */
  stalled: boolean;
}

/**
 * 按游标增量读取一组 JSONL 文件。
 * - 只消费到最后一个 `\n` 为止（尾行可能正被上游追加，留到下一轮）；
 * - 文件被截断/重建（offset > 文件长度）⇒ 从头读，靠事件幂等键兜底不重复；
 * - 疑似协议不匹配且本文件零产出 ⇒ 不推进该文件游标（见 `safeAdvanceOffset`）。
 */
export async function readJsonlIncremental(opts: JsonlCursorOptions): Promise<JsonlCursorResult> {
  const { files, stateFile, parse, isSuspicious, countBadLinesInRows = false } = opts;
  if (!files.length) return { events: [], state: null, rows: 0, badLines: 0, pathsChanged: false, stalled: false };

  const state = await readCursorState(stateFile);
  const knownFiles = Object.keys(state.files).length;
  const pathsChanged = knownFiles > 0 && files.every(file => !(file in state.files));

  const events: CallEvent[] = [];
  let badLines = 0;
  let stalled = false;

  for (const file of files) {
    const bytes = await fs.readFile(file).catch(() => null);
    if (!bytes) continue;                       // 文件读不到：跳过，不推进游标
    let offset = state.files[file] ?? 0;
    if (offset > bytes.length) offset = 0;       // 截断/重建：从头读
    const chunk = bytes.subarray(offset);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) continue;               // 还没有完整行，等下一轮

    let suspicious = 0;
    let emittedFromFile = 0;
    for (const line of chunk.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: Record<string, unknown> | null = null;
      let event: CallEvent | null = null;
      try {
        const value = JSON.parse(trimmed) as unknown;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          parsed = value as Record<string, unknown>;
          event = parse(parsed, trimmed, file);
        }
      } catch { event = null; }                  // 非 JSON 行：坏行，跳过
      if (event) { events.push(event); emittedFromFile++; continue; }
      badLines++;
      if (isSuspicious(trimmed, parsed)) suspicious++;
    }
    const nextOffset = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
    if (nextOffset === offset && suspicious > 0 && emittedFromFile === 0) stalled = true;
    state.files[file] = nextOffset;
  }

  return {
    events,
    state,
    rows: countBadLinesInRows ? files.length + badLines : files.length,
    badLines,
    pathsChanged,
    stalled,
  };
}
