// 墨镜本地设置（T2.4）：settings.json 原子持久化。范围克制——只有账本相关的几个值，
// 不做通用设置框架（家族纪律：少抽象，等第二个用例出现再说）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

/** 明细保留天数默认值与允许范围（设置页滑块 30~720 天）。 */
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
  /** 设备级颜色槽位注册表：source id → --viz-series-N（稳定不自动重排）。 */
  colorSlots: Record<string, number | string>;
  /** 年度总览是否跟随顶部时间窗口淡化窗口外日期。 */
  calendarFollowWindow: boolean;
  /** 日历子格强度指标：tokens（默认，与 KPI 主口径一致）/ calls / cost。 */
  calendarIntensityMetric: 'tokens' | 'calls' | 'cost';
  /** 左侧来源导航排序：calls（按量降序，默认）/ name（按名称）。 */
  sourceSort: 'calls' | 'name';
  /** 左侧来源栏宽度（px，140~280，可拖动）。 */
  sourceRailWidth: number;
  /**
   * 关闭窗口的行为（墨桥踩坑手册 E-07 的家族实现）：
   * tray=最小化到托盘，后台继续自动采集（墨镜是常驻记账型，默认这个）；
   * quit=关窗即退出软件（托盘图标缺失时自动降级为退出，避免"窗口没了、进程还在、用户找不到"）。
   */
  closeBehavior: 'tray' | 'quit';
  /** 界面字号缩放（0.85~1.35，默认 1，对应整软件字号/间距）。 */
  uiScale: number;
  /** health 降级阈值（成功率低于此值标 degraded，默认 0.9）。 */
  healthDegradedThreshold: number;
  /**
   * 是否在账本里保留**原始负载**（源文件那一行原文，截断 16KB）。
   * 默认 true：**明细以墨镜自己的库为准**——原始行留在这里，用户随时能看、能溯源，不用回源文件现查。
   * 代价：原始负载占账本大头（实测 189.6MB / 271.2MB），且每次入账都要全量重写整个库
   * ⇒ 想省空间时可在「设置 → 关于 → 账本管理」里一次性瘦身（先备份账本）。
   */
  keepRawPayload: boolean;
  /** 首启引导是否已完成（跑过一次首启引导：回填历史说明 + 一键导入内置价目表）。 */
  onboarded: boolean;
}

/** 设置项取值净化：非法/缺省输入一律回落默认值，保证读盘结果始终是合法联合类型。 */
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

/** 关闭行为只认两个值，其余一律按默认（最小化到托盘）。 */
export function clampCloseBehavior(value: unknown): MolensSettings['closeBehavior'] {
  return value === 'quit' ? 'quit' : 'tray';
}

function clampHealthThreshold(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) return 0.9;
  return Math.round(n * 100) / 100;
}

function clampRailWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(280, Math.max(140, Math.round(value))) : 158;
}

export function clampUiScale(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(1.35, Math.max(0.85, Math.round(n * 100) / 100));
}

function normalizeColorSlots(value: unknown): Record<string, number | string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number | string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 8) out[k] = v;
    else if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) out[k] = v.toLowerCase();
  }
  return out;
}

export function clampRetentionDays(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return RETENTION_DEFAULT;
  return Math.min(RETENTION_MAX, Math.max(RETENTION_MIN, n));
}

/** 设置落盘路径（dataDir/settings.json）。 */
export function settingsFileOf(dataDir: string): string {
  return path.join(dataDir, 'settings.json');
}

/** 首次启动（无 settings.json）时的默认设置。 */
export function defaultSettings(): MolensSettings {
  return {
    retentionDays: RETENTION_DEFAULT, defaultPricingMode: 'builtin', sourceNavLayout: 'left',
    priceUnit: 'per1K', timePrecision: 'day', followCurrentTime: false, ingestIntervalSec: 15, showLatency: true,
    colorSlots: {}, calendarFollowWindow: false, calendarIntensityMetric: 'tokens',
    sourceSort: 'calls', sourceRailWidth: 158, closeBehavior: 'tray',
    uiScale: 1,
    healthDegradedThreshold: 0.9,
    keepRawPayload: true, onboarded: false,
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
      colorSlots: normalizeColorSlots(parsed.colorSlots),
      calendarFollowWindow: parsed.calendarFollowWindow === true,
      calendarIntensityMetric: parsed.calendarIntensityMetric === 'calls' || parsed.calendarIntensityMetric === 'cost'
        ? parsed.calendarIntensityMetric : 'tokens',
      sourceSort: parsed.sourceSort === 'name' ? 'name' : 'calls',
      sourceRailWidth: clampRailWidth(parsed.sourceRailWidth),
      closeBehavior: clampCloseBehavior(parsed.closeBehavior),
      uiScale: clampUiScale(parsed.uiScale),
      healthDegradedThreshold: clampHealthThreshold(parsed.healthDegradedThreshold),
      keepRawPayload: parsed.keepRawPayload === true,
      onboarded: parsed.onboarded === true,
    };
  } catch {
    return defaultSettings();
  }
}

/** 写设置（净化后落盘），返回实际写入的设置。 */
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
    colorSlots: normalizeColorSlots(settings.colorSlots),
    calendarFollowWindow: settings.calendarFollowWindow === true,
    calendarIntensityMetric: settings.calendarIntensityMetric === 'calls' || settings.calendarIntensityMetric === 'cost'
      ? settings.calendarIntensityMetric : 'tokens',
    sourceSort: settings.sourceSort === 'name' ? 'name' : 'calls',
    sourceRailWidth: clampRailWidth(settings.sourceRailWidth),
    closeBehavior: clampCloseBehavior(settings.closeBehavior),
    uiScale: clampUiScale(settings.uiScale),
    healthDegradedThreshold: clampHealthThreshold(settings.healthDegradedThreshold),
    keepRawPayload: settings.keepRawPayload === true,
    onboarded: settings.onboarded === true,
  };
  await atomicWrite(settingsFileOf(dataDir), JSON.stringify(normalized, null, 2));
  return normalized;
}
