// 千问 PC 客户端（Qianwen App）用量适配器（2026-12-30 新增）。
//
// 数据源：%LOCALAPPDATA%\Qianwen\User Data\qwen-agent\<账号哈希>\projects\<项目>\sessions\<thread>\thread-events.jsonl
//   （千问客户端内置 qwen-agent 运行时的事件流；仅客户端 agent/工作台会话把逐次模型调用用量落盘）
//
// 用量项形状（实测 2026-08/09 本机 71 条 kind=usage 项，qwen3.8-max）：
//   {"type":"canonical_item","timestamp":"2026-08-10T07:32:07.562Z","threadId":"<uuid>","seq":18,
//    "eventId":"<uuid>","turnId":"workbench_...",
//    "payload":{"item":{"kind":"usage","id":"p2:t0::usage-0","createdAt":"2026-08-10T07:32:07.561Z",
//      "finishedAt":"...","usageSource":"provider","model":"qwen3.8-max",
//      "usage":{"input_tokens":1024,"output_tokens":1483,"cache_read_input_tokens":33792,
//               "context_usage_percent":0,"raw_context_usage_percent":4,"context_usage_baseline":{...}},
//      "stopReason":"tool_use","turnId":"...","llmId":"...","queryId":"...","reqId":"..."}}}
//
// 口径（实测）：
//   · input_tokens **不含** cache_read_input_tokens（63/70 条 cache_read > input；例如 input 1024 + cache 33792）
//     ⇒ cache-policy 标 EXCLUSIVE：含缓存输入 = input + cache_read，可计费输入 = input；
//   · output_tokens 为输出（客户端 usage 没有 reasoning 字段，记 null 不猜）；
//   · 2026-12-30 实测新模型条目（kimi-k3.2-flash）会带 cache_creation_input_tokens（缓存写，
//     如 input 6662 + cache_creation 38656，且无 cache_read 键）⇒ input_tokens 同样不含缓存写；
//     映射 tokensCacheWrite，旧 qwen3.8-max 条目无该字段 ⇒ 记 null 不猜；
//   · 幂等键：qianwen:<threadId>:<item.id>（item.id 在线程内唯一，如 p2:t0::usage-0；eventId 兜底）。
//
// ⚠️ 覆盖边界：普通网页问答（www.qianwen.com webview）的对话与 token 不落本地磁盘
//   （实测 IndexedDB / Local Storage / ulog / unet 均无 token 字段）⇒ 本适配器只覆盖客户端 agent 会话；
//   与 CLI（~/.qwen/projects，独立来源 id=qwen「千问 CLI」）彻底拆开，不混归属、不混缓存口径。
//
// 纪律：只读、按字节游标消费完整行、dedupeKey 幂等、缺失字段记 null、绝不联网。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';
import { homeOf, localAppDataOf } from '../env-paths.ts';

const SOURCE_ID = 'qianwen';

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function isoOf(v: unknown): string | null {
  if (typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) return new Date(v).toISOString();
  return null;
}

/**
 * 候选数据根：千问客户端 qwen-agent 目录（跨机器按当前用户环境变量发现，不写死用户名/盘符）。
 * - Windows：%LOCALAPPDATA%\Qianwen\User Data\qwen-agent（实测本机）
 * - macOS：~/Library/Application Support/Qianwen/User Data/qwen-agent
 * - Linux：$XDG_CONFIG_HOME/Qianwen/User Data/qwen-agent
 * - MOLENS_QIANWEN_DIR 可覆盖（测试隔离 / 自定义迁移位置）
 */
export function qianwenAgentRootCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = (env.MOLENS_QIANWEN_DIR || '').trim();
  if (override) return [path.resolve(override)];
  const home = homeOf(env);
  const xdg = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    path.join(localAppDataOf(env), 'Qianwen', 'User Data', 'qwen-agent'),
    path.join(home, 'Library', 'Application Support', 'Qianwen', 'User Data', 'qwen-agent'),
    path.join(xdg, 'Qianwen', 'User Data', 'qwen-agent'),
  ];
}

/** 发现本机实际存在的千问客户端 qwen-agent 根目录。 */
export async function discoverQianwenAgentRoots(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  for (const candidate of qianwenAgentRootCandidates(env)) {
    const resolved = path.resolve(candidate);
    if (out.includes(resolved)) continue;
    const stat = await fs.stat(resolved).catch(() => null);
    if (stat?.isDirectory()) out.push(resolved);
  }
  return out;
}

/** 列出 qwen-agent 根下所有会话事件文件（<账号>/projects/<项目>/sessions/<thread>/thread-events.jsonl）。 */
export async function listQianwenThreadFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth = 0): Promise<void> => {
    if (depth > 8) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name === 'thread-events.jsonl') out.push(full);
    }
  };
  await walk(root);
  return out.sort();
}

/**
 * 一行 thread-events 事件 → CallEvent。
 * 只认 type=canonical_item 且 payload.item.kind=usage 的完整用量项；其它事件/零 token 项返回 null。
 */
export function qianwenEventFromRow(row: Record<string, unknown>, file = ''): CallEvent | null {
  if (row.type !== 'canonical_item') return null;
  const payload = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)
    ? row.payload as Record<string, unknown> : null;
  const item = payload?.item && typeof payload.item === 'object' && !Array.isArray(payload.item)
    ? payload.item as Record<string, unknown> : null;
  if (!item || item.kind !== 'usage') return null;
  const usage = item.usage && typeof item.usage === 'object' && !Array.isArray(item.usage)
    ? item.usage as Record<string, unknown> : null;
  if (!usage) return null;

  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  if ((input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) <= 0) return null; // 全 0 项不造事件
  const time = isoOf(item.createdAt) ?? isoOf(row.timestamp) ?? isoOf(item.finishedAt);
  if (!time) return null;

  const model = typeof item.model === 'string' && item.model
    ? item.model
    : typeof usage.model === 'string' && usage.model ? usage.model : 'unknown';
  const threadId = typeof row.threadId === 'string' && row.threadId
    ? row.threadId
    : (path.basename(path.dirname(file)) || null);
  const itemId = typeof item.id === 'string' && item.id
    ? item.id
    : (typeof row.eventId === 'string' ? row.eventId : String(row.seq ?? time));
  const id = threadId ? `${threadId}:${itemId}` : itemId;

  return {
    software: SOURCE_ID,
    model,
    upstream: SOURCE_ID,
    source: SOURCE_ID,
    tokensIn: input,                  // 不含 cache_read（EXCLUSIVE 口径，见 cache-policy.ts）
    tokensOut: output,
    tokensCacheRead: cacheRead,
    tokensCacheWrite: cacheWrite,
    tokensReasoning: null,
    latencyMs: null,
    ok: true,
    category: null,
    time,
    sessionId: threadId,
    dedupeKey: `${SOURCE_ID}:${id}`,
    stableKey: `${SOURCE_ID}:${id}`,
    rawPayload: JSON.stringify({
      id, threadId, itemId,
      eventId: typeof row.eventId === 'string' ? row.eventId : null,
      turnId: typeof row.turnId === 'string' ? row.turnId : (typeof item.turnId === 'string' ? item.turnId : null),
      reqId: typeof item.reqId === 'string' ? item.reqId : null,
      llmId: typeof item.llmId === 'string' ? item.llmId : null,
      model,
      usageSource: typeof item.usageSource === 'string' ? item.usageSource : null,
      stopReason: typeof item.stopReason === 'string' ? item.stopReason : null,
      input_tokens: input, output_tokens: output,
      cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
    }).slice(0, 16_000),
    schema_version: 1,
  };
}

async function collectQianwenFiles(env: NodeJS.ProcessEnv): Promise<string[]> {
  const files: string[] = [];
  for (const root of await discoverQianwenAgentRoots(env)) {
    files.push(...await listQianwenThreadFiles(root));
  }
  return files.sort();
}

export const qianwenAdapter: SourceAdapter = {
  id: SOURCE_ID,
  label: '千问客户端',
  granularity: 'single',
  capabilities: ['cacheTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    const roots = await discoverQianwenAgentRoots(env);
    return roots[0] ?? null;
  },
  async fingerprint({ env = process.env }): Promise<string | null> {
    const files = await collectQianwenFiles(env);
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const files = await collectQianwenFiles(env);
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };
    const read = await readJsonlIncremental({
      files,
      stateFile,
      parse: (row, _line, file) => qianwenEventFromRow(row, file),
      isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
    });
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged: read.pathsChanged, stalled: read.stalled,
    };
  },
};
