// 记忆包：墨忆导出 / 墨枢随附的交换容器（跨产品唯一契约）。
// 文件格式（momemo exports\<时间戳>.json）：{ version, exportedAt, project, entries[] }。
// 读取方（墨枢）按本归一化校验——绝不静默猜测字段含义；脏包回落默认而不是抛错。

import { SCHEMA_VERSION } from './constants.ts';
import { normalizeMemoryEntry, type MemoryEntry } from './memory.ts';

export interface MemoryPack {
  /** 包格式版本（SCHEMA_VERSION.memory）。 */
  version: number;
  /** 导出时间（ISO）。 */
  exportedAt: string;
  /** 项目标识（包内条目的公共项目；跨项目导出时为 'default'）。 */
  project: string;
  entries: MemoryEntry[];
}

/** 任意输入 → 一份完整合法的 MemoryPack。缺什么补什么，绝不抛错。 */
export function normalizeMemoryPack(input: unknown): MemoryPack {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const exportedAt = typeof source.exportedAt === 'string' && !Number.isNaN(new Date(source.exportedAt).getTime())
    ? new Date(source.exportedAt).toISOString()
    : new Date().toISOString();
  const version = typeof source.version === 'number' && Number.isInteger(source.version) && source.version > 0
    ? source.version
    : SCHEMA_VERSION.memory;
  const project = typeof source.project === 'string' && source.project.trim() ? source.project.trim() : 'default';
  const entries = Array.isArray(source.entries) ? source.entries.map(entry => normalizeMemoryEntry(entry)) : [];
  return { version, exportedAt, project, entries };
}

/** 记忆包 → 随任务携带的文本（墨枢派发前缀用；紧凑 Markdown 列表，墨忆预览同源渲染）。 */
export function memoryPackToText(pack: MemoryPack): string {
  const lines: string[] = [
    `项目: ${pack.project}`,
    `导出: ${pack.exportedAt.slice(0, 19).replace('T', ' ')}（${pack.entries.length} 条）`,
    '',
  ];
  for (const entry of pack.entries) {
    const content = entry.content.replace(/\s+/g, ' ').trim();
    lines.push(`- [${entry.confidence}] (${entry.software} · ${entry.time.slice(0, 10)}) ${content}`);
  }
  return lines.join('\n');
}
