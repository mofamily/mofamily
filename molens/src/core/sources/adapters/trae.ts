// Trae（字节 TRAE CN）用量适配器（2026-12-29 新增）。
//
// 数据源：`~/.trae-cn/hub_event_cache/TraeCode/<用户id>/<taskId>.jsonl`
//   （Trae 的 hub bridge 事件缓存，event_cache.rs:955 写入；TraeCode / TraeWork 两个产品线）。
//
// 用量行：`type:"token_usage"` 的 JSON 行，`data` 字段是 JSON 字符串：
//   {"prompt_tokens":451624,"completion_tokens":1024,"reasoning_tokens":715,
//    "total_tokens":452648,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,
//    "prompt_tokens_total":0,"completion_tokens_total":0,"last_turn_total_tokens":452648,
//    "max_tokens":1000000,"reply_to_message_id":"<messageId>"}
//
// ⚠️ **临时缓存**：这个目录是任务进行中的临时缓存，任务结束（或 Trae 退出）后会被删除
//   （实测 15:51 文件还在 3MB，15:54 目录就空了）。
// 2026-12-30：主进程常驻归档器（../trae-archive.ts）把临时目录里**完整的行**增量复制到
//   墨镜自己的数据目录 `<dataDir>/trae-archive/<通道>/<产品线>/<用户id>/<taskId>.jsonl`；
//   本适配器优先读仍在的临时文件，文件消失后自动改读归档副本（幂等键不变，不会重复计）。
//
// 口径（实测）：
//   · prompt_tokens 含缓存读/写（与 OpenAI 系一致）⇒ 输入含缓存 INCLUSIVE；
//   · reasoning_tokens 是 completion_tokens 的一部分（total = prompt + completion）；
//   · cache_read_input_tokens / cache_creation_input_tokens 独立字段；
//   · prompt_tokens_total / completion_tokens_total 是**会话累计值**，不用（增量语义，避免重复计）。
//
// 时间戳：`token_usage` 行本身**没有**时间字段（只有 seq）；时间取自同文件 `metadata` 行的
//   `created_at` / `chat_start_time`（回扫文件头 8KB 找，游标越过也不怕）。
//
// 幂等键：`trae:<taskId>:<seq>`（实测 `reply_to_message_id` 多个 token_usage 共用同一个值，不唯一）。
//
// 纪律：只读、按字节游标消费完整行、dedupeKey 幂等、缺失字段记 null 不猜数、绝不联网。

import fs from 'node:fs/promises';
import path from 'node:path';
import type { CallEvent } from '@mofamily/kernel';
import type { SourceAdapter, AdapterReadResult } from './types.ts';
import { fingerprintOfFiles } from './fingerprint.ts';
import { readJsonlIncremental, looksLikeUsageLine } from './jsonl-cursor.ts';
import { readCursorState } from './state.ts';
import {
  discoverTraeCacheRoots,
  listTraeJsonlFiles,
  listTraeArchiveFiles,
  traeArchiveDir,
  traeDataDirOf,
} from '../trae-archive.ts';

const SOURCE_ID = 'trae';

/**
 * 定位 Trae 的 hub_event_cache 目录（按当前用户 home 实时发现，支持国内版 ~/.trae-cn、国际版 ~/.trae、
 * 以及 MOLENS_TRAE_CACHE_DIR 覆盖）。
 * 临时目录已不存在但墨镜归档里有历史任务时，返回归档根目录（保证主进程仍会调度本适配器回读归档）。
 */
export async function locateTraeHubCache(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const roots = await discoverTraeCacheRoots(env);
  if (roots.length) return roots[0].root;
  const dataDir = traeDataDirOf(env);
  const archived = await listTraeArchiveFiles(dataDir);
  return archived.length ? traeArchiveDir(dataDir) : null;
}

/**
 * 收集本适配器要读的文件：
 *   · 仍存活的临时缓存文件（实时内容，最新）；
 *   · 临时文件已被 Trae 删除的归档副本（历史可回读，重采靠幂等键去重）。
 * 同一任务临时文件仍在时只读临时文件（避免同一批 token_usage 在单轮里读两遍）。
 */
async function collectReadableFiles(env: NodeJS.ProcessEnv): Promise<{ files: string[]; archivedOnly: string[] }> {
  const roots = await discoverTraeCacheRoots(env);
  const live: Array<{ file: string; key: string }> = [];
  for (const root of roots) {
    for (const file of await listTraeJsonlFiles(root.root)) {
      const relative = path.relative(root.root, file).split(path.sep).join('/');
      live.push({ file, key: `${root.channel}/${relative}` });
    }
  }
  const archived = await listTraeArchiveFiles(traeDataDirOf(env));
  const liveKeys = new Set(live.map(x => x.key));
  const archivedOnly = archived.filter(a => !liveKeys.has(`${a.channel}/${a.relative}`));
  return {
    files: [...live.map(x => x.file), ...archivedOnly.map(a => a.file)].sort(),
    archivedOnly: archivedOnly.map(a => a.file),
  };
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * 回扫文件头找 metadata 的 created_at / chat_start_time 与 session_id。
 * `token_usage` 行**既没有时间戳也没有 session_id**（只有 seq）；两者都在同文件 `metadata` 行里：
 *   {"session_id":"6b12ce63e7d686ee0e3dcb0d","created_at":1798518130043,...}
 * 找不到 session_id 时返回 null，由调用方用 taskId 兜底（不猜）。
 */
async function metadataOf(file: string): Promise<{ time: string | null; sessionId: string | null }> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, 'r');
    const buf = Buffer.alloc(8 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      if (row.type !== 'metadata') continue;
      try {
        const d = JSON.parse(String(row.data ?? '{}')) as Record<string, unknown>;
        const created = num(d.created_at) ?? num(d.chat_start_time);
        return {
          time: created !== null ? new Date(created).toISOString() : null,
          sessionId: typeof d.session_id === 'string' && d.session_id ? d.session_id : null,
        };
      } catch { /* 坏行跳过 */ }
    }
    return { time: null, sessionId: null };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * 模型名回扫窗口（向前/向后最多看 256KB）。
 * 为什么需要窗口而不是只读文件头：增量读取时游标可能已越过某条 `model_config`
 * （用户中途切换模型），只读文件头会取到切换前的旧模型 ⇒ 之后的 token_usage 全被记成旧模型。
 * 实测（2026-12-30）：`token_usage` 行没有模型字段；模型名在 `model_config` 事件里，
 * 且每次 `token_usage` 之前都会先出现一条 `model_config`（按 seq 顺序）。
 */
const MODEL_SCAN_WINDOW = 256 * 1024;

/**
 * 从 `absOffset` 往前回扫，找最近一条 `model_config` 的模型名（游标越过它也不怕）。
 * `absOffset <= 0`（首次全量读）时改为从文件头往后扫。
 * `model_name` 是带档位后缀的完整名（`deepseek-v4.1-flash-1214__max`），
 * `config_name` 是基础名（`deepseek-v4.1-flash-1214`）；用 `model_name`（与界面显示一致）。
 */
async function modelNameBefore(file: string, absOffset: number): Promise<string | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(file, 'r');
    const size = (await fh.stat()).size;
    let start: number;
    let end: number;
    if (absOffset <= 0) {
      start = 0;
      end = Math.min(size, MODEL_SCAN_WINDOW);
    } else {
      end = Math.min(size, absOffset);
      start = Math.max(0, end - MODEL_SCAN_WINDOW);
    }
    if (end <= start) return null;
    const buf = Buffer.alloc(end - start);
    await fh.read(buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1); // 丢掉被窗口切开的残行
    }
    let last: string | null = null;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      if (row.type !== 'model_config') continue;
      try {
        const d = JSON.parse(String(row.data ?? '{}')) as Record<string, unknown>;
        const m = typeof d.model_name === 'string' && d.model_name
          ? d.model_name
          : typeof d.config_name === 'string' && d.config_name ? d.config_name : null;
        if (m) last = m;
      } catch { /* 坏行跳过 */ }
    }
    return last;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** token_usage 行 → CallEvent；不是用量行/零 token 行返回 null。 */
export function traeEventFromRow(
  row: Record<string, unknown>,
  time: string | null,
  sessionId: string,
  taskId: string,
  model = 'unknown',
): CallEvent | null {
  if (row.type !== 'token_usage') return null;
  let data: Record<string, unknown>;
  try {
    const raw = row.data;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch { return null; }

  const input = num(data.prompt_tokens);
  const output = num(data.completion_tokens);
  const total = num(data.total_tokens);
  if ((input ?? 0) + (output ?? 0) + (total ?? 0) <= 0) return null; // 零 token 行不造事件
  if (!time) return null;

  const seq = row.seq === undefined || row.seq === null ? null : String(row.seq);
  const id = seq !== null ? `${taskId}:${seq}` : `${taskId}:${time}:${input ?? 0}:${output ?? 0}`;

  return {
    software: SOURCE_ID,
    model,                        // 模型名来自同文件的 model_config 事件（token_usage 行本身没有）
    upstream: SOURCE_ID,         // 与其它适配器同口径：upstream 固定为来源 id
    source: SOURCE_ID,
    tokensIn: input,
    tokensOut: output,
    tokensCacheRead: num(data.cache_read_input_tokens),
    tokensCacheWrite: num(data.cache_creation_input_tokens),
    tokensReasoning: num(data.reasoning_tokens),
    latencyMs: null,
    ok: true,
    category: null,
    time,
    sessionId,
    dedupeKey: `${SOURCE_ID}:${id}`,
    stableKey: `${SOURCE_ID}:${id}`,
    rawPayload: JSON.stringify({
      id, taskId, sessionId, seq,
      prompt_tokens: input, completion_tokens: output, reasoning_tokens: num(data.reasoning_tokens),
      total_tokens: total, cache_read_input_tokens: num(data.cache_read_input_tokens),
      cache_creation_input_tokens: num(data.cache_creation_input_tokens),
      max_tokens: num(data.max_tokens),
    }).slice(0, 16_000),
    schema_version: 1,
  };
}

export const traeAdapter: SourceAdapter = {
  id: SOURCE_ID,
  label: 'Trae',
  granularity: 'single',
  capabilities: ['cacheTokens', 'reasoningTokens', 'sessionId', 'backfill'],
  async locate(env = process.env) {
    return locateTraeHubCache(env);
  },
  async fingerprint({ env = process.env }): Promise<string | null> {
    const { files } = await collectReadableFiles(env);
    return fingerprintOfFiles(files);
  },
  async read({ stateFile, env = process.env }): Promise<AdapterReadResult> {
    const { files, archivedOnly } = await collectReadableFiles(env);
    if (!files.length) return { ok: true, emitted: 0, rows: 0, events: [], state: null };

    // 每个文件的时间戳 + 会话 id：token_usage 行**既没有时间戳也没有 session_id**，都从 metadata 行回扫取；
    // metadata 没带 session_id 时用 taskId 兜底（不猜）。
    const metaByFile = new Map<string, { time: string | null; sessionId: string }>();
    for (const file of files) {
      const meta = await metadataOf(file);
      const taskId = path.basename(file, '.jsonl');
      metaByFile.set(file, { time: meta.time, sessionId: meta.sessionId ?? taskId });
    }

    // 跨行模型名追踪：model_config 事件在每次 token_usage 之前出现（实测 seq 顺序）。
    // 增量读取时游标可能已越过某条 model_config（用户中途切换模型）⇒ 初始模型名从游标位置
    // 往前回扫（而不是只读文件头，否则会取到切换前的旧模型）。
    const currentModelByFile = new Map<string, string>();
    const readState = await readCursorState(stateFile);
    for (const file of files) {
      const offset = readState.files[file] ?? 0;
      const model = (await modelNameBefore(file, offset)) ?? 'unknown';
      currentModelByFile.set(file, model);
    }

    const read = await readJsonlIncremental({
      files,
      stateFile,
      parse: (row, _line, file) => {
        const meta = metaByFile.get(file);
        if (!meta) return null;
        // model_config 行：记住模型名，供后续 token_usage 使用
        if (row.type === 'model_config') {
          try {
            const d = JSON.parse(String(row.data ?? '{}')) as Record<string, unknown>;
            const m = typeof d.model_name === 'string' && d.model_name
              ? d.model_name
              : typeof d.config_name === 'string' && d.config_name ? d.config_name : null;
            if (m) currentModelByFile.set(file, m);
          } catch { /* 坏行跳过 */ }
          return null;
        }
        const model = currentModelByFile.get(file) ?? 'unknown';
        return traeEventFromRow(row, meta.time, meta.sessionId, path.basename(file, '.jsonl'), model);
      },
      isSuspicious: (line, parsed) => looksLikeUsageLine(line, parsed),
    });
    // 任务结束后读取路径从临时文件切到归档副本（同一 taskId）不是「换机/改家目录」⇒ 不误报路径变更。
    let pathsChanged = read.pathsChanged;
    if (pathsChanged && archivedOnly.length) {
      const stateNames = new Set(Object.keys(read.state?.files ?? {}).map(p => path.basename(p)));
      if (archivedOnly.some(file => stateNames.has(path.basename(file)))) pathsChanged = false;
    }
    return {
      ok: true, emitted: read.events.length, rows: read.rows,
      events: read.events, state: read.state, pathsChanged, stalled: read.stalled,
    };
  },
};
