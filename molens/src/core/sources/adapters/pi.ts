// Pi AI 适配器（CLI）：读 ~/.pi/agent/sessions/**/*.jsonl 的 message.usage（input/output/cacheRead/cacheWrite/totalTokens/cost）。
// 粒度：single（逐条消息）；幂等键：整行内容 hash。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';

interface PiMessage {
  type?: string;
  id?: string;
  parentId?: string;
  timestamp?: string;
  /** `type:"session"` 行上的会话 id（message 行没有 sessionId）。 */
  sessionId?: string;
  message?: {
    role?: string;
    provider?: string;
    model?: string;
    api?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
    };
    stopReason?: string;
    errorMessage?: string;
    timestamp?: number;
  };
}

function normalizePiMessage(raw: PiMessage, sessionId: string | null = null): CallEvent | null {
  const msg = raw.message;
  if (!msg || msg.role !== 'assistant') return null;
  const usage = msg.usage;
  if (!usage) return null;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  if (input + output + cacheRead + cacheWrite <= 0) return null; // 零 token 行不造事件
  const time = typeof raw.timestamp === 'string' && !Number.isNaN(Date.parse(raw.timestamp))
    ? new Date(raw.timestamp).toISOString() : new Date().toISOString();
  const ok = !msg.stopReason || msg.stopReason !== 'error';
  return {
    software: 'pi',
    model: msg.model ?? 'unknown',
    // 与其它适配器同口径：upstream 固定为来源 id（费率表按 upstream+model 匹配）；
    // 上游 provider（anthropic/openrouter）保留在 rawPayload，不污染计价维度。
    upstream: 'pi',
    tokensIn: usage.input ?? null,
    tokensOut: usage.output ?? null,
    latencyMs: null,
    ok,
    category: ok ? null : 'other',
    time,
    source: 'pi',
    sessionId: sessionId ?? null,
    tokensCacheRead: usage.cacheRead ?? null,
    tokensCacheWrite: usage.cacheWrite ?? null,
    tokensReasoning: null,
    callsReported: null,
    costAmount: usage.cost?.total ?? null,
    costCurrency: usage.cost ? 'USD' : null,
    costBasis: usage.cost ? 'reported' : null,
    rawPayload: JSON.stringify(raw),
    schema_version: 1,
  };
}

/** 定位 Pi 会话目录（PI_DATA_DIR 覆盖优先，否则 ~/.pi/agent/sessions）。 */
export async function locatePiSessions(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const root = env.PI_DATA_DIR ? path.join(env.PI_DATA_DIR, 'agent', 'sessions') : path.join(os.homedir(), '.pi', 'agent', 'sessions');
  try {
    const stat = await fs.stat(root);
    return stat.isDirectory() ? root : null;
  } catch {
    return null;
  }
}

async function listPiFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  await walk(root);
  return out.sort();
}

/**
 * 预扫每个文件的 `type:"session"` 行补齐会话 id。
 * 只在「游标已越过 session 行」时（增量读取）需要：那一行不在本块里，增量 message 行会丢 sessionId。
 * 只看文件头部（session 行是文件第一行），读不到就留空（不猜）。
 */
async function seedPiSessionIds(files: string[], stateFile: string, out: Map<string, string>): Promise<void> {
  const { readCursorState } = await import('./state.ts');
  const state = await readCursorState(stateFile);
  for (const file of files) {
    const offset = state.files[file] ?? 0;
    if (offset <= 0) continue;              // 全量读：本块就能读到 session 行
    const head = await readFileHead(file).catch(() => '');
    if (!head) continue;
    for (const line of head.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as PiMessage;
        if (row.type === 'session' && typeof row.id === 'string' && row.id) { out.set(file, row.id); break; }
      } catch { /* 坏行跳过 */ }
    }
  }
}

/** 读文件头部（最多 8KB）——session 行在第一行，足够。 */
async function readFileHead(file: string): Promise<string> {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(8 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close().catch(() => {});
  }
}

export const piAdapter: SourceAdapter = {
  id: 'pi',
  label: 'Pi',
  granularity: 'single',
  capabilities: ['cacheTokens', 'backfill'],
  locate: locatePiSessions,
  async fingerprint({ env = process.env }) {
    const root = await locatePiSessions(env);
    if (!root) return null;
    const files = await listPiFiles(root);
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const root = await locatePiSessions(env);
    if (!root) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const files = await listPiFiles(root);
    // 会话 id 在 `type:"session"` 行（message 行没有 sessionId）⇒ 按文件记住最近一次，供后续 message 行使用。
    // 游标已越过 session 行时（增量读取）本块里读不到它 ⇒ 预扫文件头部补齐，否则增量事件的 sessionId 会丢。
    const sessionByFile = new Map<string, string>();
    await seedPiSessionIds(files, stateFile, sessionByFile);
    const read = await readJsonlIncremental({
      files, stateFile,
      parse: (row, line, file) => {
        const r = row as PiMessage;
        if (r.type === 'session' && typeof r.id === 'string' && r.id) {
          sessionByFile.set(file, r.id);
          return null;
        }
        return normalizePiMessage(r, sessionByFile.get(file) ?? null);
      },
      isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
    });
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
    };
  },
};
