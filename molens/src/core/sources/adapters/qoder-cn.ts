// Qoder CN 专用只读适配器（2026-12-27）：读 ~/.qoder-cn/projects/**/*.jsonl 的 message.usage。
// 与 qoder（国际版 ~/.qoder/shared_client/cache/db/local.db chat_message.token_info）分开：
// 不同产品、不同存储、不同字段，混在一起会互相覆盖口径。
// QoderWork CN 的会话也落在同一棵目录下（*qoderworkcn-workspace*），但只有积分、没有 token，
// 这里显式排除；QoderWork CN 在来源表里单列，按 token-first 暂不采集。
// 纪律：只读、按字节游标只消费完整行、message.id 幂等；rawPayload 只保留 usage/模型，不含对话正文。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf } from '../env-paths.ts';
import { readCursorState, safeAdvanceOffset } from './state.ts';

/** QoderWork CN 会话目录标记：同一 projects 根下，靠目录名区分。 */
const QODERWORK_MARK = 'qoderworkcn-workspace';

export function locateQoderCnProjects(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.QODER_CN_DATA_DIR ? path.join(env.QODER_CN_DATA_DIR, 'projects') : path.join(home, '.qoder-cn', 'projects');
}

async function listFiles(dir: string, out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 8) return out;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await listFiles(full, out, depth + 1);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function iso(value: unknown): string | null {
  if (typeof value === 'string' && !Number.isNaN(new Date(value).getTime())) return new Date(value).toISOString();
  if (typeof value === 'number' && value > 1e11 && !Number.isNaN(new Date(value).getTime())) return new Date(value).toISOString();
  return null;
}

/** 单行解析：只认 assistant + message.usage，且四项 token 至少有一项 > 0。 */
export function parseQoderCnLine(line: string, file: string): CallEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch { return null; }
  if (raw.type !== 'assistant') return null;
  const message = raw.message && typeof raw.message === 'object' && !Array.isArray(raw.message)
    ? raw.message as Record<string, unknown> : null;
  const usage = message?.usage && typeof message.usage === 'object' && !Array.isArray(message.usage)
    ? message.usage as Record<string, unknown> : null;
  if (!message || !usage) return null;
  const input = num(usage.input_tokens) ?? 0;
  const output = num(usage.output_tokens) ?? 0;
  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  if (input + output + (cacheRead ?? 0) + (cacheWrite ?? 0) <= 0) return null; // 零 token 行不造事件
  const time = iso(raw.timestamp) ?? iso(raw.gmt_create);
  if (!time) return null;
  const sessionId = String(raw.sessionId ?? path.basename(file, '.jsonl'));
  const messageId = String(message.id ?? raw.uuid ?? '');
  const model = String(message.model ?? raw.model ?? 'unknown');
  const credits = num(usage.credits);
  return {
    software: 'qoder-cn', model, upstream: 'qoder-cn', source: 'qoder-cn',
    tokensIn: input, tokensOut: output,
    tokensCacheRead: cacheRead, tokensCacheWrite: cacheWrite,
    latencyMs: null, ok: true, time, category: null,
    sessionId: sessionId || null,
    dedupeKey: `qoder-cn:${messageId || `${sessionId}:${time}:${input}:${output}`}`,
    stableKey: messageId ? `qoder-cn:${messageId}` : null,
    rawPayload: JSON.stringify({ sessionId, model, usage, ...(credits !== null ? { credits } : {}) }).slice(0, 16_000),
    schema_version: 1,
  };
}

export const qoderCnAdapter: SourceAdapter = {
  id: 'qoder-cn',
  label: 'Qoder CN',
  granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateQoderCnProjects(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const root = locateQoderCnProjects(env);
    const files = (await listFiles(root)).filter(file => !file.toLowerCase().includes(QODERWORK_MARK));
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const state = await readCursorState(stateFile);
    // 源路径变更检测：游标里的老文件一个都没出现在当前扫描结果里 ⇒ 换了机器/改了家目录
    const knownFiles = Object.keys(state.files).length;
    const pathsChanged = knownFiles > 0 && files.every(file => !(file in state.files));
    const events: CallEvent[] = [];
    let badLines = 0;
    for (const file of files) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      let offset = state.files[file] ?? 0;
      if (offset > bytes.length) offset = 0;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue; // 尾行未写完，等下一轮
      let suspicious = 0;
      let emittedFromFile = 0;
      for (const line of chunk.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const event = parseQoderCnLine(trimmed, file);
        if (event) { events.push(event); emittedFromFile++; }
        else {
          badLines++;
          // 只有「看着像 assistant 却解析不出」才视为协议可疑；user/tool 行本来就该跳过
          if (trimmed.includes('"type":"assistant"')) suspicious++;
        }
      }
      state.files[file] = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
    }
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return { ok: true, emitted: events.length, rows: files.length + badLines, events, state, pathsChanged };
  },
};
