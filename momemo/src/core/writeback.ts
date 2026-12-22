// 写回适配器（T5.1）：把墨忆条目写回源软件的记忆文件——产出"写回后源工具能正常读取"。
// P0 设计约束（设计文档第五节）：**绝不整文件覆盖**，区块化追加——
//   <!-- mokernel:owner=momemo begin --> ... <!-- mokernel:owner=momemo end -->
// 写回 = 替换同 owner 的既有区块（幂等快照语义，重跑不堆积）或文件尾追加新区块；
// 区块外内容（源工具自己写的）永不触碰；首次修改前备份 .bak（仅首次——保真最初版本）。
//
// 写回范围：WorkBuddy 使用 Markdown owner 区块；墨坊使用 sessions.db 的
// user_profile 表事务 upsert。两条通道都只追加墨忆拥有的数据，不覆盖外部内容。
//
// 并发（实现指南 7）：设计要求写回前 probe 目标进程——v1 不做进程探测（进程名不可靠，
// 误报更糟），改为写失败（EPERM/EBUSY——目标持有锁）时如实报"目标可能正在运行"。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { MemoryEntry } from '@mofamily/kernel';

export const OWNER_TAG = 'momemo';
export const BLOCK_BEGIN = `<!-- mokernel:owner=${OWNER_TAG} begin -->`;
export const BLOCK_END = `<!-- mokernel:owner=${OWNER_TAG} end -->`;

export interface WritebackResult {
  ok: boolean;
  error?: string;
  /** 成功写回的文件（绝对路径）。 */
  files: string[];
  /** 每文件写入的条目数。 */
  entryCount: number;
  skipped: Array<{ id: string; reason: string }>;
  backedUp: string[];
}

/** 构造 owner 区块内容（确定性：不含时间戳——同条目集重跑产出逐字节相同的块，幂等替换才有意义）。 */
export function buildOwnerBlock(entries: MemoryEntry[]): string {
  const lines = [BLOCK_BEGIN];
  for (const entry of entries) {
    const oneLine = entry.content.replace(/\s+/g, ' ').trim();
    lines.push(`- [${entry.time.slice(0, 10)}] (${entry.project}/${entry.software}) ${oneLine}`);
    lines.push(`  <!-- momemo:entry=${entry.id} -->`);
  }
  lines.push(BLOCK_END);
  return lines.join('\n');
}

/** 定位文件中 owner 区块（含首尾标记）的 [start, end) 区间；无区块返回 null。 */
export function ownerBlockRange(text: string, begin = BLOCK_BEGIN, end = BLOCK_END): { start: number; end: number } | null {
  const start = text.indexOf(begin);
  if (start < 0) return null;
  const endIdx = text.indexOf(end, start + begin.length);
  if (endIdx < 0) return null;
  return { start, end: endIdx + end.length };
}

/** 单文件写回：替换既有 owner 区块（幂等）或尾部追加；首次修改前备份 .bak。 */
export async function writebackToFile(file: string, entries: MemoryEntry[], opts: { now?: Date } = {}): Promise<{ backedUp: boolean }> {
  const current = await fs.readFile(file, 'utf8');
  const block = buildOwnerBlock(entries);
  const range = ownerBlockRange(current);
  let next: string;
  if (range) {
    next = current.slice(0, range.start) + block + current.slice(range.end);
  } else {
    const sep = current.endsWith('\n') || current.trim() === '' ? '' : '\n';
    next = `${current}${sep}\n${block}\n`;
  }
  if (next === current) return { backedUp: false }; // 内容没变（幂等重跑）——不写不备份

  const bak = `${file}.bak`;
  let backedUp = false;
  if (!await fs.stat(bak).catch(() => null)) {
    await fs.copyFile(file, bak);
    backedUp = true;
  }
  await atomicWrite(file, next);
  return { backedUp };
}

/** 写回一批条目到 WorkBuddy。只接受 software=workbuddy 且 source_path 存在的条目。 */
export async function writebackToWorkbuddy(opts: {
  entries: MemoryEntry[];
  workbuddyHome?: string; // 测试注入（默认 ~/.workbuddy）
  now?: Date;
}): Promise<WritebackResult> {
  const result: WritebackResult = { ok: true, files: [], entryCount: 0, skipped: [], backedUp: [] };
  const home = opts.workbuddyHome ?? path.join((process.env.USERPROFILE || process.env.HOME || ''), '.workbuddy');
  const homeResolved = path.resolve(home);

  const byFile = new Map<string, MemoryEntry[]>();
  for (const entry of opts.entries) {
    if (entry.software !== 'workbuddy') {
      result.skipped.push({ id: entry.id, reason: 'v1 只写回 WorkBuddy（墨坊格式待定）' });
      continue;
    }
    if (!entry.source_path) {
      result.skipped.push({ id: entry.id, reason: '无 source_path' });
      continue;
    }
    const resolved = path.resolve(entry.source_path);
    const relative = path.relative(homeResolved, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      result.skipped.push({ id: entry.id, reason: 'source_path 不在 ~/.workbuddy 内（越界防护）' });
      continue;
    }
    const list = byFile.get(resolved) ?? [];
    list.push(entry);
    byFile.set(resolved, list);
  }

  for (const [file, entries] of byFile) {
    try {
      const stat = await fs.stat(file).catch(() => null);
      if (!stat) {
        for (const e of entries) result.skipped.push({ id: e.id, reason: `源文件不存在：${file}` });
        continue;
      }
      if (!stat.isFile()) {
        for (const e of entries) result.skipped.push({ id: e.id, reason: `不是常规文件（可能是目录）：${file}` });
        continue;
      }
      const { backedUp } = await writebackToFile(file, entries, { now: opts.now });
      result.files.push(file);
      result.entryCount += entries.length;
      if (backedUp) result.backedUp.push(`${file}.bak`);
    } catch (error) {
      const message = (error as Error).message;
      const hint = /EPERM|EBUSY|EACCES/i.test(message)
        ? `目标可能正在运行（文件被占用），请关闭 WorkBuddy 后重试：${message}`
        : `写回失败：${message}`;
      result.ok = false;
      result.error = result.error ? `${result.error}；${hint}` : hint;
      for (const e of entries) result.skipped.push({ id: e.id, reason: hint });
    }
  }
  return result;
}
