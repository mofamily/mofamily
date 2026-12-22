// Trae 记忆源适配器（V17 多源，调研 R2 实探定案）：
//   数据根：~/.trae-cn/memory/projects/<项目slug>--p2-<hash>/
//     ├─ <yyyyMMdd>/session_memory_<sid>.jsonl   每行一个 JSON：
//     │    { intent, actions[], outcome, learned[], message_summary_time:"yyyy-MM-dd HH:mm:ss", message_id }
//     │    —— intent 即正文，message_summary_time 即时间，learned 是本轮学到的记忆
//     └─ project_memory.md                        项目级摘要（一条）
//   项目标识：目录名形如 "-g-1-java-back-0-study-ai-jzWorkBuddy--p2-9449791b..."，
//   取 --p2- 之前的路径 slug 做项目名（可读）；不符合该模式则用目录名前 8 位兜底。
//   ⚠️ 该目录是 TraeCode 运行时正在写的活目录——只读、逐文件读、坏行跳过；
//   幂等键 id = source_path + message_id（无则整行 sha1）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { mtimeIso, shortHash, sourceRoot, throwIfAborted, type MomemoCollector } from './collector.ts';

/** Trae 记忆根（projects 目录）。 */
export function traeProjectsRoot(homeDir?: string): string {
  return sourceRoot('trae', ['.trae-cn', 'memory', 'projects'], homeDir);
}

/** 项目目录名 → 项目标识（--p2- 前的 slug；不符合模式用前 8 位）。 */
export function traeProjectName(dirName: string): string {
  const match = /^-(.*)--p2-/.exec(dirName);
  return match ? match[1] : dirName.slice(0, 8);
}

interface TraeLine {
  intent?: unknown;
  learned?: unknown;
  message_summary_time?: unknown;
  message_id?: unknown;
}

/** "yyyy-MM-dd HH:mm:ss"（Trae 本地时区）→ ISO；非法返回 null。 */
export function traeTimeToIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = new Date(value.trim().replace(' ', 'T'));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** 单行 → MemoryEntry；坏行/空行/无正文返回 null（宁可少读不读脏）。 */
export function traeLineToEntry(line: string, sourcePath: string, project: string): MemoryEntry | null {
  if (!line.trim()) return null;
  let parsed: TraeLine;
  try {
    parsed = JSON.parse(line) as TraeLine;
  } catch {
    return null;
  }
  const intent = typeof parsed.intent === 'string' ? parsed.intent.trim() : '';
  const learned = Array.isArray(parsed.learned)
    ? parsed.learned.filter((v): v is string => typeof v === 'string' && !!v.trim())
    : [];
  if (!intent && !learned.length) return null;

  const parts = [intent];
  if (learned.length) parts.push(`学到：\n- ${learned.join('\n- ')}`);
  const time = traeTimeToIso(parsed.message_summary_time);
  const key = typeof parsed.message_id === 'string' && parsed.message_id.trim()
    ? parsed.message_id.trim()
    : shortHash(line);
  return normalizeMemoryEntry({
    id: `trae:${sourcePath}#${key}`,
    software: 'trae',
    project,
    content: parts.filter(Boolean).join('\n\n'),
    time: time ?? new Date().toISOString(),
    collected_at: new Date().toISOString(),
    confidence: 'high',
    tags: ['trae', 'session'],
    source_path: sourcePath,
    owner: 'momemo',
  });
}

/** 单个项目目录（<hash>/）→ 记忆条目：日期目录下的 session_memory_*.jsonl + project_memory.md。 */
async function collectProjectDir(projectDir: string, projectName: string, signal?: AbortSignal): Promise<MemoryEntry[]> {
  const entries: MemoryEntry[] = [];
  let children: string[];
  try {
    children = (await fs.readdir(projectDir, { withFileTypes: true })).map(d => d.name);
  } catch {
    return entries;
  }
  for (const child of children) {
    throwIfAborted(signal);
    const childPath = path.join(projectDir, child);
    if (child === 'project_memory.md') {
      // 项目级摘要：整文件一条，time 取 mtime（文件重写=同 id upsert 更新）
      try {
        const text = await fs.readFile(childPath, 'utf8');
        if (text.trim()) {
          entries.push(normalizeMemoryEntry({
            id: `trae:${childPath}#project`,
            software: 'trae',
            project: projectName,
            content: text,
            time: (await mtimeIso(childPath)) ?? new Date().toISOString(),
            collected_at: new Date().toISOString(),
            confidence: 'high',
            tags: ['trae', 'project'],
            source_path: childPath,
            owner: 'momemo',
          }));
        }
      } catch { /* 单文件损坏跳过 */ }
      continue;
    }
    let files: string[];
    try {
      files = (await fs.readdir(childPath, { withFileTypes: true }))
        .filter(d => d.isFile() && d.name.startsWith('session_memory_') && d.name.endsWith('.jsonl'))
        .map(d => d.name);
    } catch {
      continue; // 非目录（散文件）跳过
    }
    for (const name of files) {
      throwIfAborted(signal);
      const filePath = path.join(childPath, name);
      try {
        const text = await fs.readFile(filePath, 'utf8');
        for (const line of text.split('\n')) {
          throwIfAborted(signal);
          const entry = traeLineToEntry(line, filePath, projectName);
          if (entry) entries.push(entry);
        }
      } catch { /* 单文件损坏跳过 */ }
    }
  }
  return entries;
}

/** 采集 Trae 全部记忆：projects 下每个项目目录扫一遍。坏目录跳过不抛错。 */
export async function collectTraeMemory(root: string = traeProjectsRoot(), signal?: AbortSignal): Promise<MemoryEntry[]> {
  let dirs: string[];
  try {
    dirs = (await fs.readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name);
  } catch {
    return []; // 未装 Trae 或根不存在——静默旁观
  }
  const entries: MemoryEntry[] = [];
  for (const dirName of dirs) {
    throwIfAborted(signal);
    entries.push(...await collectProjectDir(path.join(root, dirName), traeProjectName(dirName), signal));
  }
  return entries;
}

/** Trae 采集器（SPI）：根目录可被 MOMEMO_SRC_TRAE 覆盖。 */
export function createTraeCollector(root: string = traeProjectsRoot()): MomemoCollector {
  return {
    id: 'trae',
    async probe() {
      try {
        const dirs = await fs.readdir(root, { withFileTypes: true });
        return dirs.length > 0;
      } catch {
        return false;
      }
    },
    collect: signal => collectTraeMemory(root, signal),
  };
}
