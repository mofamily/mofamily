// 游标 state 统一守卫（2026-12-26）：防止「解析失败却推进游标」导致历史文件被永久屏蔽。
// 规则：
// 1. state 带 version，协议升级时 bump 版本号，旧版本游标自动失效重采（靠 dedupeKey 幂等）。
// 2. 逐文件解析时，若出现「疑似协议不匹配」行（非空 JSON 对象但未提取出事件）且本文件零产出，
//    不推进该文件 offset，留待下轮（或修复解析后）重试；真正的坏行（非 JSON）可安全跳过。

import fs from 'node:fs/promises';
import { atomicWrite } from '@mofamily/kernel';

/** 游标协议版本：协议升级时递增，旧版本游标由 readCursorState 判为失效并全量安全重采。 */
export const ADAPTER_STATE_VERSION = 2;

export interface CursorState {
  version: number;
  files: Record<string, number>;
}

/** 空游标（全量重采起点）。 */
export function emptyCursorState(): CursorState {
  return { version: ADAPTER_STATE_VERSION, files: {} };
}

/** 仅接受当前版本 state；旧版本或坏文件一律返回空游标，触发全量安全重采。 */
export async function readCursorState(stateFile: string): Promise<CursorState> {
  const raw = await fs.readFile(stateFile, 'utf8').catch(() => '');
  if (!raw.trim()) return emptyCursorState();
  try {
    const parsed = JSON.parse(raw) as Partial<CursorState>;
    if (parsed?.version === ADAPTER_STATE_VERSION && parsed.files && typeof parsed.files === 'object') {
      const files: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed.files)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) files[k] = v;
      }
      return { version: ADAPTER_STATE_VERSION, files };
    }
  } catch { /* 损坏 state：安全重采 */ }
  return emptyCursorState();
}

/** 原子写游标快照（主进程在明细成功入账后调用）。 */
export async function writeCursorState(stateFile: string, state: CursorState): Promise<void> {
  await atomicWrite(stateFile, JSON.stringify({ version: ADAPTER_STATE_VERSION, files: state.files }, null, 2));
}

/**
 * 计算本文件的安全推进字节数。
 * @param suspiciousLines 非空且能 JSON.parse 为对象、但提取不出事件的行数（疑似协议变化）
 * @param emittedFromFile 本文件本轮产出的事件数
 * 若疑似协议不匹配且零产出，返回当前 offset（不推进），避免整文件被错误标记已读完。
 */
export function safeAdvanceOffset(offset: number, lastNewline: number, suspiciousLines: number, emittedFromFile: number): number {
  if (suspiciousLines > 0 && emittedFromFile === 0) return offset;
  return offset + lastNewline + 1;
}
