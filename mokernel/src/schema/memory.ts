// 记忆条目：墨忆的最小数据单元，跨软件导入的交换格式。
// 归一化铁律：缺失或非法回落默认——读取方永远拿到一份完整、合法的条目。

import { randomUUID } from 'node:crypto';
import { OWNER } from './constants.ts';
import { SCHEMA_VERSION } from './constants.ts';

export interface MemoryEntry {
  id: string;
  /** 来源软件（SOFTWARE 常量取值）。 */
  software: string;
  /** 项目标识（目录名或用户命名）。 */
  project: string;
  /** 项目可读名（采集时能确定才填；null/缺省 = 未知，展示方回退 project）。
   *  WorkBuddy 按工作区隔离的记忆文件以 uuid 命名，与工作区路径无映射——不猜数，留空。 */
  project_label?: string | null;
  /** 记忆正文（Markdown）。 */
  content: string;
  /** 条目自身的时间（源记忆的产生时间，ISO）。 */
  time: string;
  /** 采集时间（ISO）。 */
  collected_at: string;
  confidence: 'high' | 'medium' | 'low';
  tags: string[];
  /** 溯源：原始文件路径。 */
  source_path: string;
  owner: string;
  schema_version: number;
}

const CONFIDENCES = new Set(['high', 'medium', 'low']);

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function asISO(value: unknown): string {
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

function asTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((tag): tag is string => typeof tag === 'string' && !!tag.trim()).map(tag => tag.trim());
}

/** 任意输入 → 一份完整合法的 MemoryEntry。缺什么补什么，绝不抛错。 */
export function normalizeMemoryEntry(input: unknown): MemoryEntry {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const confidence = typeof source.confidence === 'string' && CONFIDENCES.has(source.confidence)
    ? source.confidence as MemoryEntry['confidence']
    : 'medium';
  const owner = typeof source.owner === 'string' && (Object.values(OWNER) as string[]).includes(source.owner)
    ? source.owner
    : OWNER.manual;
  return {
    id: asString(source.id, randomUUID()),
    software: asString(source.software, 'unknown'),
    project: asString(source.project, 'default'),
    project_label: asStringOrNull(source.project_label),
    content: typeof source.content === 'string' ? source.content : '',
    time: asISO(source.time),
    collected_at: asISO(source.collected_at ?? new Date().toISOString()),
    confidence,
    tags: asTags(source.tags),
    source_path: asStringOrNull(source.source_path) ?? '',
    owner,
    schema_version: typeof source.schema_version === 'number' && source.schema_version > 0
      ? source.schema_version
      : SCHEMA_VERSION.memory,
  };
}
