// 记忆包导出（M3/T3.1）：勾选条目 / 按项目 → MemoryPack（kernel schema 归一化）→ 原子落盘。
// 落盘位置：%APPDATA%\MoFamily\momemo\exports\<时间戳>-<项目>.json——墨枢 T4.1 按此目录发现并随附。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite, normalizeMemoryPack, SCHEMA_VERSION } from '@mofamily/kernel';
import type { MemoryStore } from './store.ts';

/** 导出目录（dataDir = productDir('momemo')）。 */
export function exportsDir(dataDir: string): string {
  return path.join(dataDir, 'exports');
}

export interface ExportResult {
  file: string;
  project: string;
  count: number;
}

/** Windows 文件名非法字符 → 下划线（项目名来自目录尾段，通常安全，防御式处理）。 */
function safeNamePart(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
}

/**
 * 导出记忆包：ids 勾选优先（精确取条目），否则按 project 全量（不含归档）。
 * 返回落盘文件与统计——空集时抛错（导出空包没有意义，调用方给用户明确提示）。
 */
export async function exportMemoryPack(
  store: MemoryStore,
  dataDir: string,
  opts: { ids?: string[]; project?: string } = {},
): Promise<ExportResult> {
  const entries = opts.ids?.length
    ? store.getEntries(opts.ids)
    : store.list({ project: opts.project, includeArchived: false, limit: 100_000 });
  if (!entries.length) {
    throw new Error(opts.project ? `项目「${opts.project}」没有可导出的记忆` : '没有勾选任何记忆条目');
  }
  const project = opts.project?.trim() || entries[0].project;
  const pack = normalizeMemoryPack({
    version: SCHEMA_VERSION.memory,
    exportedAt: new Date().toISOString(),
    project,
    entries,
  });
  const dir = exportsDir(dataDir);
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(dir, `${stamp}-${safeNamePart(project)}.json`);
  await atomicWrite(file, Buffer.from(JSON.stringify(pack, null, 2), 'utf8'));
  return { file, project, count: pack.entries.length };
}

export interface PackSummary {
  file: string;
  name: string;
  project: string;
  count: number;
  exportedAt: string;
}

/** 列出最近的导出包（新到旧；损坏包跳过——不拖垮列表）。 */
export async function listExportPacks(dataDir: string, limit = 20): Promise<PackSummary[]> {
  const dir = exportsDir(dataDir);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  const picked = names.filter(name => name.endsWith('.json')).sort().reverse().slice(0, limit);
  const out: PackSummary[] = [];
  for (const name of picked) {
    try {
      const raw = await fs.readFile(path.join(dir, name), 'utf8');
      const pack = normalizeMemoryPack(JSON.parse(raw));
      out.push({
        file: path.join(dir, name),
        name,
        project: pack.project,
        count: pack.entries.length,
        exportedAt: pack.exportedAt,
      });
    } catch { /* 损坏包跳过 */ }
  }
  return out;
}
