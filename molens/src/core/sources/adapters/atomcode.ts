// AtomCode 专用只读适配器（P2 实测后接入）：读 ~/.atomcode/datalog/bill-*/*.jsonl。
// 实测结构：{ step, session_id, turn_id, request_id, model, estimated_tokens, cache_epoch, message_count, ... }
// 口径：estimated_tokens 是上下文估算值而非精确 API usage，记 tokensIn=estimated_tokens、tokensOut=0，
// 在来源能力卡如实标注「估算上下文用量，非精确请求计量」，绝不按猜测拆分输入/输出。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf, appDataOf } from '../env-paths.ts';
import { readCursorState } from './state.ts';
import { fingerprintOfFiles } from './fingerprint.ts';

/** 定位 AtomCode 计费数据目录（ATOMCODE_DATA_DIR 覆盖优先，否则 ~/.atomcode/datalog）。 */
export function locateAtomCodeDatalog(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.ATOMCODE_DATA_DIR ? path.join(env.ATOMCODE_DATA_DIR, 'datalog') : path.join(home, '.atomcode', 'datalog');
}

interface BillInfo {
  sessionId: string;
  turnId: number;
  step: number;
  model: string;
  estimatedTokens: number;
  time: string;
}

async function readBillFile(file: string): Promise<BillInfo | null> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return null;
  let best: BillInfo | null = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const d = JSON.parse(trimmed) as Record<string, unknown>;
      const tokens = Number(d.estimated_tokens);
      if (!Number.isFinite(tokens) || tokens <= 0) continue;
      const stat = await fs.stat(file).catch(() => null);
      const time = (stat?.mtimeMs ? new Date(stat.mtimeMs).toISOString() : new Date().toISOString());
      if (!best || tokens > best.estimatedTokens) {
        best = {
          sessionId: String(d.session_id ?? ''), turnId: Number(d.turn_id ?? 0),
          step: Number(d.step ?? 0), model: String(d.model ?? 'unknown'),
          estimatedTokens: tokens, time,
        };
      }
    } catch { /* 非 JSON 行跳过 */ }
  }
  return best;
}

async function listBillFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory() || !d.name.startsWith('bill-')) continue;
    const sub = path.join(root, d.name);
    const files = await fs.readdir(sub, { withFileTypes: true }).catch(() => []);
    for (const f of files) if (f.isFile() && f.name.endsWith('.jsonl')) out.push(path.join(sub, f.name));
  }
  return out.sort();
}

export const atomcodeAdapter: SourceAdapter = {
  id: 'atomcode',
  label: 'AtomCode',
  granularity: 'delta',
  capabilities: ['sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateAtomCodeDatalog(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：bill-* 目录下的会话文件集合哈希。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    return fingerprintOfFiles(await listBillFiles(locateAtomCodeDatalog(env)));
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const files = await listBillFiles(locateAtomCodeDatalog(env));
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const state = await readCursorState(stateFile);
    // 源路径变更检测：游标里的老文件一个都没出现在当前扫描结果里 ⇒ 换了机器/改了家目录/搬了盘符
    const knownFiles = Object.keys(state.files).length;
    const pathsChanged = knownFiles > 0 && files.every(file => !(file in state.files));
    const events: CallEvent[] = [];
    const next: Record<string, number> = { ...state.files };
    for (const file of files) {
      const info = await readBillFile(file);
      if (!info) continue;
      const prev = state.files[file];
      next[file] = info.estimatedTokens;
      if (prev === undefined) continue; // 首轮播种
      const delta = info.estimatedTokens - prev;
      if (delta <= 0) continue;
      events.push({
        software: 'atomcode', model: info.model, upstream: 'atomcode', source: 'atomcode',
        tokensIn: delta, tokensOut: 0, latencyMs: null, ok: true, time: info.time, category: null,
        sessionId: info.sessionId || null,
        dedupeKey: `atom:${info.sessionId}:${info.turnId}:${info.step}:${prev}->${info.estimatedTokens}`,
        rawPayload: JSON.stringify({ ...info, note: 'estimated_tokens 上下文估算，非精确 API usage' }),
        schema_version: 1,
      });
    }
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return { ok: true, emitted: events.length, rows: files.length, events, state: { version: 2, files: next }, pathsChanged };
  },
};
