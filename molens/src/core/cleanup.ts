// 清理策略（T4.2）：events 明细按保留天数清理；已消费且过期的 inbound JSONL 尝试删除。
// 两处偏差说明（与设计文档 T4.2 原文对照）：
//  1) 没有 daily_agg（落地偏差：聚合内存重算）——所以"聚合表保留全量"自然成立，无需动作；
//  2) "archive 移动"在 Windows 上不可靠（墨桥可能正持有写句柄，rename/删除会 EBUSY）——
//     已消费的旧文件尝试 fs.rm，失败静默跳过（下轮清理重试），绝不影响采集与转发。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import type { Ledger } from './ledger.ts';
import { inboundRootOf, readCursorFile, withInboundLock, type Cursor } from './ingest.ts';

export interface CleanupResult {
  removedEvents: number;
  removedFiles: string[];
  skippedFiles: string[];
}

/** events 明细清理：time < cutoff 的行删除。 */
export async function pruneEvents(ledger: Ledger, retentionDays: number): Promise<number> {
  const cutoff = cleanupCutoff(retentionDays);
  return ledger.pruneBefore(cutoff);
}

export interface CleanupPlan {
  files: string[];
}

/** 保留期截止点：now 往前推 retentionDays 天的 ISO 时刻（早于它的已消费明细进入清理候选）。 */
export function cleanupCutoff(retentionDays: number, now = Date.now()): string {
  return new Date(now - retentionDays * 24 * 60 * 60 * 1000).toISOString();
}

/** 预览与执行共用同一候选规则，避免“确认 10 个、实际删 20 个”的契约漂移。
 * consumedOlderThanDays 生产调用必须传用户设置的保留天数（main cleanupOnce/cleanup-preview）；
 * 默认 7 仅供测试夹具使用。 */
export async function planInboundCleanup(dataDir: string, consumedOlderThanDays = 7, now = Date.now()): Promise<CleanupPlan> {
  const cursor: Cursor = await readCursorFile(dataDir);
  const files: string[] = [];
  const roots = await fs.readdir(inboundRootOf(dataDir), { withFileTypes: true }).catch(() => []);
  for (const entry of roots) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(inboundRootOf(dataDir), entry.name);
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl'));
    for (const name of names) {
      const key = `${entry.name}/${name}`;
      const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
      if (!stat?.isFile()) continue;
      if ((cursor.files[key] ?? 0) >= stat.size && now - stat.mtimeMs >= consumedOlderThanDays * 24 * 60 * 60 * 1000) files.push(key);
    }
  }
  return { files };
}

/**
 * inbound 缓冲文件清理：只删「游标已消费到底 + 文件超过保留天数」的 JSONL。
 * 未消费到底的文件（墨桥可能还在写）永不删除——缓冲区是数据源的安全垫。
 * 保留天数由调用方传入（生产 = 用户设置，与 events 明细同一条规则）。
 */
export async function pruneInboundFiles(dataDir: string, consumedOlderThanDays = 7): Promise<CleanupResult> {
  return withInboundLock(dataDir, async () => {
    const result: CleanupResult = { removedEvents: 0, removedFiles: [], skippedFiles: [] };
    const plan = await planInboundCleanup(dataDir, consumedOlderThanDays);
    const cursor: Cursor = await readCursorFile(dataDir);
    const now = Date.now();
    for (const key of plan.files) {
      const separator = key.indexOf('/');
      const file = path.join(inboundRootOf(dataDir), key.slice(0, separator), key.slice(separator + 1));
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || (cursor.files[key] ?? 0) < stat.size
          || now - stat.mtimeMs < consumedOlderThanDays * 24 * 60 * 60 * 1000) {
          result.skippedFiles.push(key);
          continue;
        }
        await fs.rm(file);
        delete cursor.files[key];
        result.removedFiles.push(key);
      } catch {
        result.skippedFiles.push(key);
      }
    }
    if (result.removedFiles.length) {
      await atomicWrite(path.join(dataDir, 'cursor.json'), JSON.stringify(cursor, null, 2));
    }
    return result;
  });
}
