// 商汤小浣熊（Box-Agent）用量适配器（2026-12-28 新增）
//
// 落盘位置：~/.office-raccoon/agent/sessions/<会话哈希>/session.jsonl（现役目录）
// 行式 JSONL，每行一个对象，用 `type` 区分：
//   request/header    → data.header.config.model = 模型名（如 sn-sensenova-6-9-flash）
//                       ⚠️ **模型名不在用量行上** ⇒ 需要跨行状态；游标恰好切在 header 与用量行之间时，
//                       向后回扫文件找最近一次 header（见 modelFromHeaderBefore）。
//   assistant/message → data.message.usage = {prompt_tokens, completion_tokens, total_tokens}（真实一次模型调用）
//   其它行（tool/call、tool/result、request/context、request/header、step/*、turn/*…）不带 usage ⇒ 不是用量行
//
// 口径：小浣熊自己的「用量监控」面板把 assistant/message 记作**主流程**调用（面板上的「主流程 Token」
// 「已确认计数」），本适配器与它同口径；缓存命中（cached_tokens）在现役格式里没有落到行上 ⇒ 如实留 null，不猜。
//
// 为什么只读现役目录：~/.office-raccoon/agent/log/sessions/*.jsonl 是**同一批会话的旧格式副本**
// （实测 11 个会话 id 全部重叠、时间范围一致，且现役目录的历史更全）⇒ 同时读会把同一次调用算两遍。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { readCursorState, safeAdvanceOffset } from './state.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { homeOf } from '../env-paths.ts';

const SOURCE_ID = 'xiaohuanxiong';
/** 回扫模型名时往前看的字节窗口（header 行含超长 system prompt，给足 256KB）。 */
const HEADER_WINDOW = 256 * 1024;

/** 定位商汤小浣熊会话目录（~/.office-raccoon/agent/sessions）。 */
export function locateXiaohuanxiongSessions(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeOf(env), '.office-raccoon', 'agent', 'sessions');
}

/** 现役会话文件（agent/sessions/<hash>/session.jsonl）。 */
export async function listXiaohuanxiongFiles(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const root = locateXiaohuanxiongSessions(env);
  const out: string[] = [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, 'session.jsonl');
    if (await fs.stat(file).then(s => s.isFile()).catch(() => false)) out.push(file);
  }
  return out.sort();
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoOf(v: unknown): string | null {
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  if (typeof v === 'number' && v > 1e11 && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

/** header 行里的模型名。 */
function modelOfHeader(row: Record<string, unknown>): string | null {
  const data = row.data && typeof row.data === 'object' ? row.data as Record<string, unknown> : null;
  const header = data?.header && typeof data.header === 'object' ? data.header as Record<string, unknown> : null;
  const config = header?.config && typeof header.config === 'object' ? header.config as Record<string, unknown> : null;
  const model = config?.model;
  return typeof model === 'string' && model ? model : null;
}

/** 用量行里的 usage 对象。 */
function usageOf(row: Record<string, unknown>): Record<string, unknown> | null {
  const data = row.data && typeof row.data === 'object' ? row.data as Record<string, unknown> : null;
  const message = data?.message && typeof data.message === 'object' ? data.message as Record<string, unknown> : null;
  const usage = message?.usage;
  return usage && typeof usage === 'object' && !Array.isArray(usage) ? usage as Record<string, unknown> : null;
}

/**
 * 游标切在 header 与用量行之间时，向后回扫文件找最近一次 header 的模型名。
 * （找不到就如实记 'unknown'——宁可模型名缺，也不猜。）
 */
export function modelFromHeaderBefore(bytes: Buffer, absOffset: number): string | null {
  const start = Math.max(0, absOffset - HEADER_WINDOW);
  const text = bytes.subarray(start, absOffset).toString('utf8');
  const idx = text.lastIndexOf('"request/header"');
  if (idx < 0) return null;
  const lineStart = text.lastIndexOf('\n', idx) + 1;
  const lineEnd = text.indexOf('\n', idx);
  const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
  try {
    return modelOfHeader(JSON.parse(line) as Record<string, unknown>);
  } catch { return null; }
}

/** 会话 id：文件首行 `{"type":"session","id":...}`。 */
async function readSessionId(file: string): Promise<string | null> {
  const handle = await fs.open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const firstLine = buf.subarray(0, bytesRead).toString('utf8').split('\n')[0];
    const row = JSON.parse(firstLine) as { id?: unknown; session_id?: unknown };
    const id = row?.id ?? row?.session_id;
    return typeof id === 'string' && id ? id : null;
  } catch { return null; }
  finally { await handle.close(); }
}

export const xiaohuanxiongAdapter: SourceAdapter = {
  id: SOURCE_ID, label: '商汤小浣熊', granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateXiaohuanxiongSessions(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：会话文件集合的 mtime+size 哈希（文件没变就没有新数据）。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    return fingerprintOfFiles(await listXiaohuanxiongFiles(env));
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const files = await listXiaohuanxiongFiles(env);
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const state = await readCursorState(stateFile);
    // 源路径变更检测：游标里的老文件一个都没出现在当前扫描结果里 ⇒ 换了机器/改了家目录/搬了盘符
    const knownFiles = Object.keys(state.files).length;
    const hits = knownFiles > 0 ? files.filter(file => file in state.files).length : 0;
    const pathsChanged = knownFiles > 0 && hits === 0;
    const events: CallEvent[] = [];
    let stalled = false;
    for (const file of files) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      let offset = state.files[file] ?? 0;
      if (offset > bytes.length) offset = 0;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue;
      const sessionId = await readSessionId(file);
      const text = chunk.subarray(0, lastNewline + 1).toString('utf8');
      let cursorBytes = 0;
      let lastModel = '';
      let suspicious = 0;
      let emittedFromFile = 0;
      for (const rawLine of text.split('\n')) {
        // 必须按 UTF-8 字节推进：行里含中文时字符数 ≠ 字节数，用字符偏移会让下面的回扫切在错位（丢模型名）
        const lineStart = offset + cursorBytes;
        cursorBytes += Buffer.byteLength(rawLine, 'utf8') + 1;
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        let row: Record<string, unknown>;
        try { row = JSON.parse(trimmed) as Record<string, unknown>; }
        catch { continue; /* 非 JSON 坏行跳过 */ }
        if (!row || typeof row !== 'object') continue;
        const type = typeof row.type === 'string' ? row.type : '';
        if (type === 'request/header') {
          const model = modelOfHeader(row);
          if (model) lastModel = model;
          continue;
        }
        if (type !== 'assistant/message') continue;   // 不是用量行
        // 到了用量行却取不出用法/时间 ⇒ 疑似协议变化（记 suspicious，让游标不推进，等下轮重试）
        const usage = usageOf(row);
        const time = isoOf(row.time);
        if (!usage || !time) { suspicious++; continue; }
        const input = num(usage.prompt_tokens);
        const output = num(usage.completion_tokens);
        if (input === null && output === null) { suspicious++; continue; }
        const model = lastModel || modelFromHeaderBefore(bytes, lineStart) || 'unknown';
        const seq = typeof row.seq === 'number' ? row.seq : null;
        const stableKey = `${sessionId ?? path.basename(path.dirname(file))}:${seq ?? `${time}:${input ?? 0}:${output ?? 0}`}`;
        events.push({
          software: SOURCE_ID, model, upstream: SOURCE_ID, source: SOURCE_ID,
          tokensIn: input ?? 0, tokensOut: output ?? 0,
          tokensCacheRead: num(usage.cached_tokens),
          latencyMs: null, ok: true, time, category: null,
          sessionId,
          // 稳定行键：同一行的内容被上游补齐时主键不变 ⇒ upsert 更新而不是新插一行
          stableKey,
          dedupeKey: `${SOURCE_ID}:${stableKey}`,
          rawPayload: JSON.stringify(row).slice(0, 16_000),
          schema_version: 1,
        });
        emittedFromFile++;
        lastModel = model;
      }
      const nextOffset = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
      if (nextOffset === offset && suspicious > 0 && emittedFromFile === 0) stalled = true;
      state.files[file] = nextOffset;
    }
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return { ok: true, emitted: events.length, rows: files.length, events, state, pathsChanged, stalled };
  },
};
