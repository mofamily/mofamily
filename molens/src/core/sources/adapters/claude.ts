// Claude Code 专用只读适配器（P1）：读 ~/.claude/projects/*/sessions-index.json 指向的会话 jsonl。
// 提取 message.usage 的 input/output/cache_read_input/cache_creation_input 四字段；
// 只读、按字节游标消费完整行、dedupeKey 带消息 uuid 防重放，绝不修改会话文件。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { homeOf, appDataOf } from '../env-paths.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental } from './jsonl-cursor.ts';

/** 定位 Claude Code 会话目录（CLAUDE_DATA_DIR 覆盖优先，否则 ~/.claude/projects）。 */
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

/** 单行解析：`message.usage`（input/output/cache_read/cache_creation）→ 事件。 */
function parseLine(raw: Record<string, unknown>, line: string, sessionId: string): CallEvent | null {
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
    const sessionIdByFile = new Map(sessions.map(({ file, sessionId }) => [file, sessionId]));
    const read = await readJsonlIncremental({
      files: sessions.map(({ file }) => file),
      stateFile,
      parse: (row, line, file) => parseLine(row, line, sessionIdByFile.get(file) ?? ''),
      isSuspicious: line => line.startsWith('{'),
      countBadLinesInRows: true,   // 历史口径：rows = 会话文件数 + 坏行数
    });
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged,
    };
  },
};
