// 内置默认价目（2026-12-27）：**默认价目表是唯一真源**——`core/pricing/defaults-table.json`
// （molens-pricing/v1 schema：可校验、可导出、可导入、随仓库版本化）。
//
// · 初始化向导「一键生成」直接导入本表；
// · 「导出默认模板」导出的就是本表（可分发给别人导入）；
// · 运行时不读任何外部软件的库、不联网、不上传——表就在墨镜自己的仓库里。
//
// 表里既有内置参考单价（每 1K tokens，USD 为主），也有本机常用档位（CNY）与免费档（0 价）。
// 未命中时仍显示「缺价目」不猜数；用户可在设置中切换 defaultPricingMode=missing 完全关闭默认价目。

import type { PricingDoc, PriceRule } from './pricing.ts';
import table from './pricing/defaults-table.json' with { type: 'json' };

interface TableRule {
  upstream: string;
  model: string;
  software?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  currency: string;
  inputPer1K: number;
  outputPer1K: number;
  cacheReadPer1K?: number | null;
  cacheWritePer1K?: number | null;
  reasoningPer1K?: number | null;
  pointsPer1K?: number | null;
}

interface DefaultsTable {
  schema: string;
  version: number;
  unit: string;
  currency: string;
  exportedAt?: string;
  scope: string;
  note?: string;
  rules: TableRule[];
}

const DEFAULTS_TABLE = table as unknown as DefaultsTable;

/** 表 → 内部规则（null 的可选价目字段按「未填」处理，不当 0）。 */
export const DEFAULT_PRICING_RULES: PriceRule[] = DEFAULTS_TABLE.rules.map(r => ({
  upstream: r.upstream,
  model: r.model,
  ...(r.software ? { software: r.software } : {}),
  effectiveFrom: r.effectiveFrom || '2020-01-01',
  ...(r.effectiveTo ? { effectiveTo: r.effectiveTo } : {}),
  currency: r.currency || DEFAULTS_TABLE.currency,
  inputPer1K: r.inputPer1K,
  outputPer1K: r.outputPer1K,
  ...(r.cacheReadPer1K !== null && r.cacheReadPer1K !== undefined ? { cacheReadPer1K: r.cacheReadPer1K } : {}),
  ...(r.cacheWritePer1K !== null && r.cacheWritePer1K !== undefined ? { cacheWritePer1K: r.cacheWritePer1K } : {}),
  ...(r.reasoningPer1K !== null && r.reasoningPer1K !== undefined ? { reasoningPer1K: r.reasoningPer1K } : {}),
  ...(r.pointsPer1K !== null && r.pointsPer1K !== undefined ? { pointsPer1K: r.pointsPer1K } : {}),
}));

/** 内置默认价目文档（规则逐条浅拷贝，调用方修改不会污染模块级常量）。 */
export function defaultPricingDoc(): PricingDoc {
  return { version: 1, rules: DEFAULT_PRICING_RULES.map(r => ({ ...r })) };
}

/** builtin 模式：用户规则优先（score 与生效期排序均胜出），默认规则兜底。 */
export function mergePricing(user: PricingDoc, mode: 'builtin' | 'missing'): PricingDoc {
  if (mode === 'missing') return { version: user.version, rules: [...user.rules] };
  return { version: user.version, rules: [...user.rules, ...DEFAULT_PRICING_RULES.map(r => ({ ...r }))] };
}
