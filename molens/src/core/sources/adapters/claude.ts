// Claude Code 专用只读适配器（P1）：读 ~/.claude/projects/*/sessions-index.json 指向的会话 jsonl。
// 提取 message.usage 的 input/output/cache_read_input/cache_creation_input 四字段；
// 只读、按字节游标消费完整行、dedupeKey 带消息 uuid 防重放，绝不修改会话文件。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf, appDataOf } from '../env-paths.ts';
import { readCursorState, safeAdvanceOffset } from './state.ts';
import { fingerprintOfFiles } from './fingerprint.ts';

export function locateClaudeProjects(env: NodeJS.ProcessEnv = process.env, home: string = homeOf(env)): string {
  return env.CLAUDE_DATA_DIR ? path.join(env.CLAUDE_DATA_DIR, 'projects') : path.join(home, '.claude', 'projects');
}

async function listSessionFiles(projectsDir: string): Promise<Array<{ file: string; sessionId: string }>> {
  const out: Array<{ file: string; sessionId: string }> = [];
  const dirs = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const base = path.join(projectsDir, dir.name);
    const index = await fs.readFile(path.join(base, 'sessions-index.json'), 'utf8').catch(() => '');
    if (index) {
      try {
        const doc = JSON.parse(index) as { entries?: Array<{ sessionId?: string; fullPath?: string }> };
        for (const entry of doc.entries ?? []) {
          if (entry.fullPath && entry.fullPath.endsWith('.jsonl')) out.push({ file: entry.fullPath, sessionId: String(entry.sessionId ?? '') });
        }
      } catch { /* 索引损坏：跳过该目录 */ }
    }
  }
  return out;
}

function parseLine(line: string, sessionId: string): CallEvent | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch { return null; }
  const message = raw.message && typeof raw.message === 'object' && !Array.isArray(raw.message)
    ? raw.message as Record<string, unknown> : null;
  if (!message) return null;
  const usage = message.usage && typeof message.usage === 'object' && !Array.isArray(message.usage)
    ? message.usage as Record<string, unknown> : null;
  if (!usage) return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  if (input === null && output === null) return null;
  const time = typeof raw.timestamp === 'string' && !Number.isNaN(new Date(raw.timestamp).getTime())
    ? new Date(raw.timestamp).toISOString() : new Date().toISOString();
  const id = String(raw.uuid ?? message.id ?? '');
  const sid = sessionId || String(raw.sessionId ?? '');
  return {
    software: 'claude', model: String(message.model ?? 'unknown'), upstream: 'claude', source: 'claude',
    tokensIn: input, tokensOut: output,
    tokensCacheRead: num(usage.cache_read_input_tokens),
    tokensCacheWrite: num(usage.cache_creation_input_tokens),
    latencyMs: null, ok: true, time, category: null,
    sessionId: sid || null,
    dedupeKey: `claude:${sid}:${id}`,
    rawPayload: line.slice(0, 32_000),
    schema_version: 1,
  };
}

export const claudeAdapter: SourceAdapter = {
  id: 'claude',
  label: 'Claude Code',
  granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const dir = locateClaudeProjects(env);
    return (await fs.stat(dir).catch(() => null))?.isDirectory() ? dir : null;
  },
  /** 源指纹：会话文件集合的 mtime+size 哈希。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    const sessions = await listSessionFiles(locateClaudeProjects(env));
    return fingerprintOfFiles(sessions.map(item => item.file));
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const projectsDir = locateClaudeProjects(env);
    const sessions = await listSessionFiles(projectsDir);
    if (!sessions.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const state = await readCursorState(stateFile);
    // 源路径变更检测：游标里的老文件一个都没出现在当前扫描结果里 ⇒ 换了机器/改了家目录/搬了盘符
    const knownFiles = Object.keys(state.files).length;
    const pathsChanged = knownFiles > 0 && sessions.every(({ file }) => !(file in state.files));
    const events: CallEvent[] = [];
    let badLines = 0;
    for (const { file, sessionId } of sessions) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (!bytes) continue;
      let offset = state.files[file] ?? 0;
      if (offset > bytes.length) offset = 0;
      const chunk = bytes.subarray(offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue;
      let suspicious = 0;
      let emittedFromFile = 0;
      for (const line of chunk.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const event = parseLine(trimmed, sessionId);
        if (event) { events.push(event); emittedFromFile++; }
        else { badLines++; if (trimmed.startsWith('{')) suspicious++; }
      }
      state.files[file] = safeAdvanceOffset(offset, lastNewline, suspicious, emittedFromFile);
    }
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return { ok: true, emitted: events.length, rows: sessions.length + badLines, events, state, pathsChanged };
  },
};
