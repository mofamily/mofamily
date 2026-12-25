// AtomCode 专用只读适配器（P2 实测后接入）：读 ~/.atomcode/datalog/bill-*/*.jsonl。
// 实测结构：{ step, session_id, turn_id, request_id, model, estimated_tokens, cache_epoch, message_count, ... }
// 口径：estimated_tokens 是上下文估算值而非精确 API usage，记 tokensIn=estimated_tokens、tokensOut=0，
// 在来源能力卡如实标注「估算上下文用量，非精确请求计量」，绝不按猜测拆分输入/输出。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterResult } from './types.ts';

interface AtomState {
  version: number;
  /** 文件 → 上次已采的最大 estimated_tokens（首轮播种基线，不回填历史）。 */
  files: Record<string, number>;
}

export function locateAtomCodeDatalog(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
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
  async collect({ ledger, stateFile, env = process.env }): Promise<AdapterResult> {
    const files = await listBillFiles(locateAtomCodeDatalog(env));
    if (!files.length) return { ok: true, emitted: 0, inserted: 0, duplicates: 0, rows: 0 };
    let state: AtomState = { version: 1, files: {} };
    try {
      const parsed = JSON.parse(await fs.readFile(stateFile, 'utf8')) as Partial<AtomState>;
      if (parsed && typeof parsed === 'object' && parsed.files) state = { version: 1, files: parsed.files };
    } catch { /* 首轮播种基线，不回填历史估算 */ }

    const events: CallEvent[] = [];
    const next: AtomState['files'] = { ...state.files };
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
    const written = await ledger.insertEvents(events);
    await atomicWrite(stateFile, JSON.stringify({ version: 1, files: next }, null, 2));
    return { ok: true, emitted: events.length, inserted: written.inserted, duplicates: written.duplicates, rows: files.length };
  },
};
