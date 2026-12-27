// 内置默认价目（2026-12-24 优化）：只为常见/本机已出现模型提供可覆盖的参考单价，
// 未命中时仍显示「缺价目」不猜数；用户可在设置中切换 defaultPricingMode=missing 完全关闭默认价目。
// 单价单位：每 1K tokens，币种 CNY；带 (默认) 口径，不伪装成实付。

import type { PricingDoc, PriceRule } from './pricing.ts';
import { BUILTIN_MODEL_PRICING } from './builtin-model-pricing.ts';

const BASE = '2020-01-01';

function rule(upstream: string, model: string, inputPer1K: number, outputPer1K: number, currency = 'CNY'): PriceRule {
  return { upstream, model, effectiveFrom: BASE, currency, inputPer1K, outputPer1K };
}

export const DEFAULT_PRICING_RULES: PriceRule[] = [
  // 免费档：明确 0 价，不再误报缺价目
  rule('opencode', 'opencode/hy4-flash-free', 0, 0),
  rule('opencode', 'opencode/beam-free', 0, 0),
  rule('opencode', 'opencode/deepseek-v4.1-flash-free', 0, 0),
  rule('opencode', 'opencode/nemotron-3.5-super-vl-free', 0, 0),
  rule('*', '*free*', 0, 0),
  // 本机已出现的付费/计费模型（参考默认价，可由用户规则覆盖）
  rule('atomcode', 'glm5.3-flash', 0.002, 0.006),
  rule('atomcode', 'Qwen4-35B-A3B', 0.002, 0.006),
  rule('atomcode', 'qwen3.8-27b', 0.002, 0.006),
  rule('opencode', 'opencode/big-pickle', 0.002, 0.006),
  rule('opencode', 'opencode/deepseek-v4.1-flash', 0.001, 0.004),
  rule('deepseek-official', 'deepseek-v4-flash', 0.001, 0.004),
  rule('mofang', 'sensenova-6.8-flash', 0.002, 0.006),
  ...BUILTIN_MODEL_PRICING,
];

export function defaultPricingDoc(): PricingDoc {
  return { version: 1, rules: DEFAULT_PRICING_RULES.map(r => ({ ...r })) };
}

/** builtin 模式：用户规则优先（score 与生效期排序均胜出），默认规则兜底。 */
export function mergePricing(user: PricingDoc, mode: 'builtin' | 'missing'): PricingDoc {
  if (mode === 'missing') return { version: user.version, rules: [...user.rules] };
  return { version: user.version, rules: [...user.rules, ...DEFAULT_PRICING_RULES.map(r => ({ ...r }))] };
}
