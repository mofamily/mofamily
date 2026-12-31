// L4 自定义来源只读采集器（2026-12-24 重构）：用户配置路径 + 格式 + 字段映射，零代码接入。
// 纪律：只读第三方文件；JSONL 按字节游标仅消费完整行；JSON 靠幂等键防重复；任何失败静默记 errors。

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeCallEvent } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../ledger.ts';
import type { CustomSourceConfig } from './registry.ts';
import { SESSION_EXTRACTORS } from './adapters/session-specs.ts';
import { readCursorState, writeCursorState, safeAdvanceOffset, type CursorState } from './adapters/state.ts';

export interface CustomIngestResult {
  sources: number;
  inserted: number;
  duplicates: number;
  badLines: number;
  errors: Array<{ id: string; error: string }>;
  /** 每个自定义来源这一轮各入了多少条（设置页逐源显示「已采集 +N」用）。 */
  perSource: Array<{ id: string; inserted: number; error?: string }>;
}

/**
 * 自定义来源的失败原因翻成人话（2026-12-28）：
 * 用户最常见的错是**填了一个目录**（本机实测两个自定义来源都是这样），
 * 旧口径直接把 Node 的 `EISDIR: illegal operation on a directory, read` 甩给用户，
 * 界面上只能看到「采集失败」四个字，看不出该改什么。
 */
function friendlyCustomError(error: unknown, config: CustomSourceConfig): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EISDIR') {
    return `「${config.label}」填的是一个目录；自定义来源目前只支持**单个 JSONL / JSON 文件**，请改成具体文件路径`;
  }
  if (code === 'ENOENT') {
    return `「${config.label}」的文件不存在：${config.path}`;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return `「${config.label}」的文件没有读取权限：${config.path}`;
  }
  return (error as Error)?.message ?? String(error);
}

function cursorFileOf(dataDir: string): string {
  return path.join(dataDir, 'custom-state.json');
}

async function readCursor(dataDir: string): Promise<CursorState> {
  return readCursorState(cursorFileOf(dataDir));
}

/** 字段映射：mapping 的键是 CallEvent 字段名，值是源文件字段名。 */
function mapRecord(raw: Record<string, unknown>, mapping?: Record<string, string>): Record<string, unknown> {
  if (!mapping) return raw;
  const out: Record<string, unknown> = { ...raw };
  for (const [target, sourceKey] of Object.entries(mapping)) {
    if (sourceKey && target in raw === false) out[target] = raw[sourceKey];
  }
  return out;
}

function toEvent(raw: Record<string, unknown>, config: CustomSourceConfig): CallEvent | null {
  const mapped = mapRecord(raw, config.mapping);
  if (typeof mapped.model !== 'string' || !mapped.model) return null;
  if (typeof mapped.upstream !== 'string' || !mapped.upstream) return null;
  if (typeof mapped.time !== 'string' || Number.isNaN(new Date(mapped.time).getTime())) return null;
  return normalizeCallEvent({ ...mapped, source: config.id, rawPayload: JSON.stringify(raw).slice(0, 32_000) });
}

/** 采集全部启用的自定义来源（JSONL 按字节游标增量读、JSON 全量读，均按幂等键去重）。 */
export async function ingestCustomSources(opts: {
  dataDir: string;
  ledger: Ledger;
  configs: CustomSourceConfig[];
  /** 默认 true：清理不在本次 configs 里（已禁用/删除）的游标；单来源采集传 false，避免把其他来源的游标一起清掉。 */
  pruneMissingCursors?: boolean;
}): Promise<CustomIngestResult> {
  const result: CustomIngestResult = { sources: 0, inserted: 0, duplicates: 0, badLines: 0, errors: [], perSource: [] };
  const enabled = opts.configs.filter(c => c.enabled && c.path && c.format);
  if (!enabled.length) return result;
  const cursor = await readCursor(opts.dataDir);
  const present = new Set<string>();

  for (const config of enabled) {
    result.sources++;
    let insertedHere = 0;
    try {
      const bytes = await fs.readFile(config.path);
      if (config.format === 'jsonl') {
        const key = `${config.id}|${config.path}`;
        present.add(key);
        let offset = cursor.files[key] ?? 0;
        if (offset > bytes.length) offset = 0;
        const chunk = bytes.subarray(offset);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) { // 尾行未写完，等下一轮（仍要记一条逐源结果，否则该来源本轮从逐源里消失）
          result.perSource.push({ id: config.id, inserted: 0 });
          continue;
        }
        const extractor = config.adapterId ? SESSION_EXTRACTORS[config.adapterId] : undefined;
        const events: CallEvent[] = [];
        let suspicious = 0;
        for (const line of chunk.subarray(0, lastNewline + 1).toString('utf8').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { result.badLines++; continue; }
            let event = extractor ? extractor(parsed as Record<string, unknown>, config.path) : toEvent(parsed as Record<string, unknown>, config);
            if (event && extractor) {
              event = { ...event, source: config.id, upstream: config.id, software: config.id,
                dedupeKey: `${config.id}:${event.dedupeKey ?? ''}` };
            }
            if (!event) { result.badLines++; suspicious++; continue; }
            events.push(event);
          } catch { result.badLines++; }
        }
        const written = await opts.ledger.insertEvents(events);
        result.inserted += written.inserted;
        insertedHere += written.inserted;
        result.duplicates += written.duplicates;
        cursor.files[key] = safeAdvanceOffset(offset, lastNewline, suspicious, events.length);
      } else if (config.format === 'json') {
        const doc = JSON.parse(bytes.toString('utf8')) as unknown;
        const list = Array.isArray(doc) ? doc : (doc && typeof doc === 'object' && Array.isArray((doc as { events?: unknown }).events)
          ? (doc as { events: unknown[] }).events : []);
        const extractor = config.adapterId ? SESSION_EXTRACTORS[config.adapterId] : undefined;
        const events: CallEvent[] = [];
        for (const item of list) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { result.badLines++; continue; }
          let event = extractor ? extractor(item as Record<string, unknown>, config.path) : toEvent(item as Record<string, unknown>, config);
          if (event && extractor) {
            event = { ...event, source: config.id, upstream: config.id, software: config.id,
              dedupeKey: `${config.id}:${event.dedupeKey ?? ''}` };
          }
          if (!event) { result.badLines++; continue; }
          events.push(event);
        }
        const written = await opts.ledger.insertEvents(events);
        result.inserted += written.inserted;
        insertedHere += written.inserted;
        result.duplicates += written.duplicates;
      }
    } catch (error) {
      result.errors.push({ id: config.id, error: friendlyCustomError(error, config) });
    }
    result.perSource.push({ id: config.id, inserted: insertedHere });
  }

  if (opts.pruneMissingCursors !== false) {
    for (const key of Object.keys(cursor.files)) if (!present.has(key)) delete cursor.files[key];
  }
  await writeCursorState(cursorFileOf(opts.dataDir), cursor);
  return result;
}

/** 自定义来源路径的绝对化（只做只读采集，不改写源文件）。 */
export function customSourcePathOf(config: CustomSourceConfig): string {
  return path.resolve(config.path);
}
