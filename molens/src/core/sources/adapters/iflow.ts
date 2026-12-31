// iFlow 适配器（CLI）：读 ~/.iflow/projects/**/session-*.jsonl 的 message.usage（input_tokens/output_tokens）。
// 粒度：single（逐条消息）；幂等键：整行内容 hash。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';

interface IflowMessage {
  uuid?: string;
  parentUuid?: string;
  sessionId?: string;
  timestamp?: string;
  type?: string;
  isSidechain?: boolean;
  userType?: string;
  message?: {
    id?: string;
    type?: string;
    role?: string;
    content?: unknown;
    model?: string;
    stop_reason?: string | null;
    stop_sequence?: string | null;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  cwd?: string;
  gitBranch?: string;
  version?: string;
}

function normalizeIflowMessage(raw: IflowMessage): CallEvent | null {
  const msg = raw.message;
  if (!msg || msg.role !== 'assistant') return null;
  const usage = msg.usage;
  if (!usage) return null;
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  if (input + output <= 0) return null; // 零 token 行不造事件（与其它适配器同口径）
  const time = typeof raw.timestamp === 'string' && !Number.isNaN(Date.parse(raw.timestamp))
    ? new Date(raw.timestamp).toISOString() : new Date().toISOString();
  return {
    software: 'iflow',
    model: msg.model ?? 'unknown',
    upstream: 'iflow',
    tokensIn: usage.input_tokens ?? null,
    tokensOut: usage.output_tokens ?? null,
    latencyMs: null,
    ok: true,
    category: null,
    time,
    source: 'iflow',
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    tokensCacheRead: null,
    tokensCacheWrite: null,
    tokensReasoning: null,
    callsReported: null,
    costAmount: null,
    costCurrency: null,
    costBasis: null,
    rawPayload: JSON.stringify(raw),
    schema_version: 1,
  };
}

/** 定位 iFlow 项目目录（IFLOW_DATA_DIR 覆盖优先，否则 ~/.iflow/projects）。 */
export async function locateIflowProjects(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const root = env.IFLOW_DATA_DIR ? path.join(env.IFLOW_DATA_DIR, 'projects') : path.join(os.homedir(), '.iflow', 'projects');
  try {
    const stat = await fs.stat(root);
    return stat.isDirectory() ? root : null;
  } catch {
    return null;
  }
}

async function listIflowFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.startsWith('session-') && entry.name.endsWith('.jsonl')) out.push(full);
    }
  }
  await walk(root);
  return out.sort();
}

export const iflowAdapter: SourceAdapter = {
  id: 'iflow',
  label: 'iFlow',
  granularity: 'single',
  capabilities: ['backfill'],
  locate: locateIflowProjects,
  async fingerprint({ env = process.env }) {
    const root = await locateIflowProjects(env);
    if (!root) return null;
    const files = await listIflowFiles(root);
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const root = await locateIflowProjects(env);
    if (!root) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const files = await listIflowFiles(root);
    const read = await readJsonlIncremental({
      files, stateFile,
      parse: (row, line) => normalizeIflowMessage(row as IflowMessage),
      isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
    });
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
    };
  },
};
