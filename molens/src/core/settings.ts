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
  /** 默认价目模式：builtin=内置默认价目优先；missing=不套用默认价目、缺价目如实显示。 */
  defaultPricingMode: 'builtin' | 'missing';
  /** 来源导航布局：left=左侧来源导航；top=顶部来源胶囊。 */
  sourceNavLayout: 'left' | 'top';
  /** 单价显示口径：per1K（默认）/ per1M（每百万，仅展示换算）。 */
  priceUnit: 'per1K' | 'per1M';
  /** 时间范围精度：day（到日）/ minute（到时分）。 */
  timePrecision: 'day' | 'minute';
  /** 结束时间是否跟随当前时刻（仅 minute 模式生效）。 */
  followCurrentTime: boolean;
  /** 自动采集周期（秒）：15 / 60 / 300。 */
  ingestIntervalSec: 15 | 60 | 300;
  /** 是否在 KPI 中显示延迟 P50/P95。 */
  showLatency: boolean;
}

export function clampPricingMode(value: unknown): MolensSettings['defaultPricingMode'] {
  return value === 'missing' ? 'missing' : 'builtin';
}

export function clampSourceNavLayout(value: unknown): MolensSettings['sourceNavLayout'] {
  return value === 'top' ? 'top' : 'left';
}

export function clampPriceUnit(value: unknown): MolensSettings['priceUnit'] {
  return value === 'per1M' ? 'per1M' : 'per1K';
}

export function clampTimePrecision(value: unknown): MolensSettings['timePrecision'] {
  return value === 'minute' ? 'minute' : 'day';
}

export function clampIngestInterval(value: unknown): MolensSettings['ingestIntervalSec'] {
  return value === 60 || value === 300 ? value : 15;
}

export function clampRetentionDays(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return RETENTION_DEFAULT;
  return Math.min(RETENTION_MAX, Math.max(RETENTION_MIN, n));
}

export function settingsFileOf(dataDir: string): string {
  return path.join(dataDir, 'settings.json');
}

export function defaultSettings(): MolensSettings {
  return {
    retentionDays: RETENTION_DEFAULT, defaultPricingMode: 'builtin', sourceNavLayout: 'left',
    priceUnit: 'per1K', timePrecision: 'day', followCurrentTime: false, ingestIntervalSec: 15, showLatency: true,
  };
}

/** 读设置；缺文件/坏 JSON/缺字段一律回默认——设置永远可用，不让用户卡在启动。 */
export async function loadSettings(dataDir: string): Promise<MolensSettings> {
  const raw = await fs.readFile(settingsFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return defaultSettings();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      retentionDays: clampRetentionDays(parsed.retentionDays),
      defaultPricingMode: clampPricingMode(parsed.defaultPricingMode),
      sourceNavLayout: clampSourceNavLayout(parsed.sourceNavLayout),
      priceUnit: clampPriceUnit(parsed.priceUnit),
      timePrecision: clampTimePrecision(parsed.timePrecision),
      followCurrentTime: parsed.followCurrentTime === true,
      ingestIntervalSec: clampIngestInterval(parsed.ingestIntervalSec),
      showLatency: parsed.showLatency !== false,
    };
  } catch {
    return defaultSettings();
  }
}

export async function saveSettings(dataDir: string, settings: MolensSettings): Promise<MolensSettings> {
  const normalized: MolensSettings = {
    retentionDays: clampRetentionDays(settings.retentionDays),
    defaultPricingMode: clampPricingMode(settings.defaultPricingMode),
    sourceNavLayout: clampSourceNavLayout(settings.sourceNavLayout),
    priceUnit: clampPriceUnit(settings.priceUnit),
    timePrecision: clampTimePrecision(settings.timePrecision),
    followCurrentTime: settings.followCurrentTime === true,
    ingestIntervalSec: clampIngestInterval(settings.ingestIntervalSec),
    showLatency: settings.showLatency !== false,
  };
  await atomicWrite(settingsFileOf(dataDir), JSON.stringify(normalized, null, 2));
  return normalized;
}
