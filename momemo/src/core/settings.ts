// 墨忆运行设置（M2）：采集调度开关与间隔。
// 与墨桥 settings.ts 同一模式：默认值 + 归一化（脏数据回落默认，绝不抛错卡启动）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

/** V17 多源：采集源清单（= collector.id）。CodeARTS/ZCode/DSH 待调研，暂不进开关。 */
export const COLLECT_SOURCE_IDS = ['workbuddy', 'trae', 'qoder', 'mofang'] as const;
export type CollectSourceId = (typeof COLLECT_SOURCE_IDS)[number];
export type CollectSources = Record<CollectSourceId, boolean>;

/** 默认值：30 分钟一轮采集（WorkBuddy 记忆写入频率低，30 分钟足够新鲜）。
 * 源开关默认只开 workbuddy（存量已验证）；trae/qoder/mofang 在设置里手动开启。 */
export const MOMEMO_SETTINGS_DEFAULTS = {
  /** 启动后是否自动周期采集（手动采集按钮始终可用）。 */
  autoCollect: true,
  /** 采集间隔（分钟）。下限 5：WorkBuddy 的 memory 文件是秒级 mtime，5 分钟内重复采集全靠幂等键去重，白跑。 */
  collectIntervalMinutes: 30,
  /** 双写墨库：采集后同步写入墨库（分片索引），墨忆自己的 memory.db 保留副本+操作日志。 */
  mokbDualWrite: false,
} as const;

const COLLECT_SOURCE_DEFAULTS: CollectSources = { workbuddy: true, trae: false, qoder: false, mofang: false };

export type MomemoSettings = {
  autoCollect: boolean;
  collectIntervalMinutes: number;
  collectSources: CollectSources;
  mokbDualWrite: boolean;
};

const LIMITS = { collectIntervalMinutes: { min: 5, max: 1440 } } as const;

function toBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return null;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 任意输入 → 合法设置（缺失/非法回落默认）。 */
export function normalizeMomemoSettings(input: unknown = {}): MomemoSettings {
  const source = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const autoCollect = toBool(source.autoCollect);
  const interval = toNumber(source.collectIntervalMinutes);
  const mokbDualWrite = toBool(source.mokbDualWrite);
  // 源开关逐键归一：未知键忽略，脏值回落默认（旧 settings.json 无 collectSources → 全默认）
  const rawSources = (source.collectSources && typeof source.collectSources === 'object' && !Array.isArray(source.collectSources)
    ? source.collectSources : {}) as Record<string, unknown>;
  const collectSources = {} as CollectSources;
  for (const id of COLLECT_SOURCE_IDS) {
    const v = toBool(rawSources[id]);
    collectSources[id] = v ?? COLLECT_SOURCE_DEFAULTS[id];
  }
  return {
    autoCollect: autoCollect ?? MOMEMO_SETTINGS_DEFAULTS.autoCollect,
    collectIntervalMinutes: interval === null
      ? MOMEMO_SETTINGS_DEFAULTS.collectIntervalMinutes
      : Math.min(LIMITS.collectIntervalMinutes.max, Math.max(LIMITS.collectIntervalMinutes.min, Math.round(interval))),
    collectSources,
    mokbDualWrite: mokbDualWrite ?? MOMEMO_SETTINGS_DEFAULTS.mokbDualWrite,
  };
}

/** 设置文件路径：%APPDATA%\MoFamily\momemo\settings.json。 */
export function momemoSettingsFile(dataDir: string): string {
  return path.join(dataDir, 'settings.json');
}

export async function readMomemoSettings(file: string): Promise<MomemoSettings> {
  try {
    return normalizeMomemoSettings(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`[momemo] 设置文件无法读取，已回退默认值：${file}`, error);
    }
    return { ...MOMEMO_SETTINGS_DEFAULTS, collectSources: { ...COLLECT_SOURCE_DEFAULTS } };
  }
}

export async function writeMomemoSettings(file: string, settings: MomemoSettings): Promise<void> {
  await atomicWrite(file, JSON.stringify(normalizeMomemoSettings(settings), null, 2));
}
