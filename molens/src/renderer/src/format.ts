// 渲染层**展示格式化**（纯函数）：百分比 / token 数 / 延迟 / 本地时间 / 金额。
// 从 api.ts 拆出：api.ts 只管「类型 + window.molens 桥」，格式化单独一处、可被任意组件直接引用与单测。

/** 展示辅助：百分比 / token 数 / 延迟 / 金额。 */
export function fmtPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function fmtTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

export function fmtInt(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

export function fmtLatency(value: number | null): string {
  return value === null ? '—' : `${value}ms`;
}

export function fmtTime(iso: string): string {
  // 本地时间显示（账本按日本地聚合，明细页必须同口径）
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function fmtCost(amount: number | null, currency?: string | null): string {
  if (amount === null) return '—';
  const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : currency === 'points' ? '' : `${currency ?? ''} `;
  return `${symbol}${amount.toFixed(amount < 1 ? 4 : 2)}`;
}
