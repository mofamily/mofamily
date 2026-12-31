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
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';
import { fingerprintOfFiles } from './fingerprint.ts';

/** QoderWork CN 会话目录标记：同一 projects 根下，靠目录名区分。 */
const QODERWORK_MARK = 'qoderworkcn-workspace';

/** 定位 QoderWork CN 会话目录（QODER_CN_DATA_DIR 覆盖优先，否则 ~/.qoder-cn/projects）。 */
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

/** 单行解析：只认 assistant + message.usage，且四项 token 至少有一项 > 0。
 *  input 可以是已解析的 JSON 对象（读取器传入）或原始行字符串（单测/外部复用）。 */
export function parseQoderCnLine(inputRaw: Record<string, unknown> | string, file: string): CallEvent | null {
  let raw: Record<string, unknown>;
  if (typeof inputRaw === 'string') {
    try {
      const parsed = JSON.parse(inputRaw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      raw = parsed as Record<string, unknown>;
    } catch { return null; }
  } else {
    raw = inputRaw;
  }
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
  /** 源指纹：会话文件集合的 mtime+size 哈希（文件没变就跳过读取）。 */
  async fingerprint({ env = process.env }): Promise<string | null> {
    const root = locateQoderCnProjects(env);
    const files = (await listFiles(root)).filter(file => !file.toLowerCase().includes(QODERWORK_MARK));
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const root = locateQoderCnProjects(env);
    const files = (await listFiles(root)).filter(file => !file.toLowerCase().includes(QODERWORK_MARK));
    const read = await readJsonlIncremental({
      files,
      stateFile,
      parse: (row, _line, file) => parseQoderCnLine(row, file),
      // 只有「assistant 行里带 usage 字段、却解析不出事件」才视为协议可疑；
      // 没有 usage 的 assistant 行（纯文本回复）本来就该跳过，否则该文件游标永远停在 0。
      isSuspicious: (line, parsed) => line.includes('"type":"assistant"') && looksLikeUsageLine(line, parsed),
      countBadLinesInRows: true,   // 历史口径：rows = 文件数 + 坏行数
    });
    // 第一段只读：事件与游标快照交主进程，入账成功后才落盘
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
    };
  },
};
