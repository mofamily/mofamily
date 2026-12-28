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
}

/**
 * 按游标增量读取一组 JSONL 文件。
 * - 只消费到最后一个 `\n` 为止（尾行可能正被上游追加，留到下一轮）；
 * - 文件被截断/重建（offset > 文件长度）⇒ 从头读，靠事件幂等键兜底不重复；
 * - 疑似协议不匹配且本文件零产出 ⇒ 不推进该文件游标（见 `safeAdvanceOffset`）。
 */
export async function readJsonlIncremental(opts: JsonlCursorOptions): Promise<JsonlCursorResult> {
  const { files, stateFile, parse, isSuspicious, countBadLinesInRows = false } = opts;
  if (!files.length) return { events: [], state: null, rows: 0, badLines: 0, pathsChanged: false };

  const state = await readCursorState(stateFile);
  const knownFiles = Object.keys(state.files).length;
  const pathsChanged = knownFiles > 0 && files.every(file => !(file in state.files));

  const events: CallEvent[] = [];
  let badLines = 0;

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
    state.files[file] = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
  }

  return {
    events,
    state,
    rows: countBadLinesInRows ? files.length + badLines : files.length,
    badLines,
    pathsChanged,
  };
}
