// L4 自定义来源只读采集器（2026-12-24 重构）：用户配置路径 + 格式 + 字段映射，零代码接入。
// 纪律：只读第三方文件；JSONL 按字节游标仅消费完整行；JSON 靠幂等键防重复；任何失败静默记 errors。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, normalizeCallEvent } from '@mofamily/kernel';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../ledger.ts';
import type { CustomSourceConfig } from './registry.ts';
import { SESSION_EXTRACTORS } from './adapters/session-specs.ts';

export interface CustomIngestResult {
  sources: number;
  inserted: number;
  duplicates: number;
  badLines: number;
  errors: Array<{ id: string; error: string }>;
}

interface CustomCursor {
  version: number;
  /** `<id>|<file>` → 已消费字节 offset。 */
  files: Record<string, number>;
}

function cursorFileOf(dataDir: string): string {
  return path.join(dataDir, 'custom-state.json');
}

async function readCursor(dataDir: string): Promise<CustomCursor> {
  const raw = await fs.readFile(cursorFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return { version: 1, files: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<CustomCursor>;
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      const files: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed.files)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) files[k] = v;
      }
      return { version: 1, files };
    }
  } catch { /* 游标损坏：从头读，靠幂等键兜底 */ }
  return { version: 1, files: {} };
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

export async function ingestCustomSources(opts: {
  dataDir: string;
  ledger: Ledger;
  configs: CustomSourceConfig[];
}): Promise<CustomIngestResult> {
  const result: CustomIngestResult = { sources: 0, inserted: 0, duplicates: 0, badLines: 0, errors: [] };
  const enabled = opts.configs.filter(c => c.enabled && c.path && c.format);
  if (!enabled.length) return result;
  const cursor = await readCursor(opts.dataDir);
  const present = new Set<string>();

  for (const config of enabled) {
    result.sources++;
    try {
      const bytes = await fs.readFile(config.path);
      if (config.format === 'jsonl') {
        const key = `${config.id}|${config.path}`;
        present.add(key);
        let offset = cursor.files[key] ?? 0;
        if (offset > bytes.length) offset = 0;
        const chunk = bytes.subarray(offset);
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline < 0) continue; // 尾行未写完，等下一轮
        const extractor = config.adapterId ? SESSION_EXTRACTORS[config.adapterId] : undefined;
        const events: CallEvent[] = [];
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
            if (!event) { result.badLines++; continue; }
            events.push(event);
          } catch { result.badLines++; }
        }
        const written = await opts.ledger.insertEvents(events);
        result.inserted += written.inserted;
        result.duplicates += written.duplicates;
        cursor.files[key] = offset + lastNewline + 1;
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
        result.duplicates += written.duplicates;
      }
    } catch (error) {
      result.errors.push({ id: config.id, error: (error as Error).message });
    }
  }

  for (const key of Object.keys(cursor.files)) if (!present.has(key)) delete cursor.files[key];
  await atomicWrite(cursorFileOf(opts.dataDir), JSON.stringify(cursor, null, 2));
  return result;
}

export function customSourcePathOf(config: CustomSourceConfig): string {
  return path.resolve(config.path);
}
