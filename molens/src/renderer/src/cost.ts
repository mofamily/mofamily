// 成本展示（多币种）：不同币种规则不同，绝不相加——按用户选择的币种取对应合计，或分币种并列。
import { fmtCost } from './format.ts';

export type CostCurrencyChoice = 'all' | 'CNY' | 'USD' | 'points';

/** 币种选择器的选项（设置里存的就是这些值）。 */
export const COST_CURRENCY_OPTIONS: Array<{ label: string; value: CostCurrencyChoice }> = [
  { label: '分币种并列', value: 'all' },
  { label: '人民币 ¥', value: 'CNY' },
  { label: '美元 $', value: 'USD' },
  { label: '积分 points', value: 'points' },
];

/** 按币种 → 金额表里，取「用户选定币种」的合计；'all' 且只有一个币种时返回该币种合计，多币种时返回 null（不合并）。 */
export function costValueOf(byCurrency: Record<string, number> | undefined | null, choice: CostCurrencyChoice): number | null {
  if (!byCurrency) return null;
  if (choice !== 'all') return byCurrency[choice] ?? null;
  const keys = Object.keys(byCurrency);
  if (keys.length === 1) return byCurrency[keys[0]];
  return null;
}

/** 成本合计的展示文案：单币种直接带符号；多币种按币种并列（绝不相加）；无数据返回 '—'。 */
export function costText(byCurrency: Record<string, number> | undefined | null, choice: CostCurrencyChoice): string {
  if (!byCurrency) return '—';
  if (choice !== 'all') {
    const value = byCurrency[choice];
    return value === undefined ? '—' : fmtCost(value, choice);
  }
  const keys = Object.keys(byCurrency).sort();
  if (!keys.length) return '—';
  return keys.map(k => fmtCost(byCurrency[k], k)).join(' · ');
}

/** 多币种并列时，用于图表纵轴/柱高换算的「主币种」（金额最大的那个；单币种就是它本身）。 */
export function dominantCurrency(byCurrency: Record<string, number> | undefined | null): string | null {
  if (!byCurrency) return null;
  let best: string | null = null;
  let bestValue = -Infinity;
  for (const [key, value] of Object.entries(byCurrency)) {
    if (value > bestValue) { best = key; bestValue = value; }
  }
  return best;
}
