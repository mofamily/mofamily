// 墨镜本地设置（T2.4）：settings.json 原子持久化。范围克制——只有账本相关的几个值，
// 不做通用设置框架（家族纪律：少抽象，等第二个用例出现再说）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

export const RETENTION_DEFAULT = 180;
export const RETENTION_MIN = 30;
export const RETENTION_MAX = 720;

export interface MolensSettings {
  /** events 明细保留天数（默认 180，30~720）；清理只删明细——聚合按需重算，无独立留存。 */
  retentionDays: number;
}

export function clampRetentionDays(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return RETENTION_DEFAULT;
  return Math.min(RETENTION_MAX, Math.max(RETENTION_MIN, n));
}

export function settingsFileOf(dataDir: string): string {
  return path.join(dataDir, 'settings.json');
}

/** 读设置；缺文件/坏 JSON/缺字段一律回默认——设置永远可用，不让用户卡在启动。 */
export async function loadSettings(dataDir: string): Promise<MolensSettings> {
  const raw = await fs.readFile(settingsFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return { retentionDays: RETENTION_DEFAULT };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return { retentionDays: clampRetentionDays(parsed.retentionDays) };
  } catch {
    return { retentionDays: RETENTION_DEFAULT };
  }
}

export async function saveSettings(dataDir: string, settings: MolensSettings): Promise<MolensSettings> {
  const normalized: MolensSettings = { retentionDays: clampRetentionDays(settings.retentionDays) };
  await atomicWrite(settingsFileOf(dataDir), JSON.stringify(normalized, null, 2));
  return normalized;
}
