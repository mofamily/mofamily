// 渲染层**展示格式化**（纯函数）：百分比 / token 数 / 延迟 / 本地时间 / 金额。
// 从 api.ts 拆出：api.ts 只管「类型 + window.molens 桥」，格式化单独一处、可被任意组件直接引用与单测。

/** 展示辅助：百分比 / token 数 / 延迟 / 金额。 */
export function fmtPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export type TokenNumberUnit = 'cn' | 'si';

/** 国际单位（k/M/B，与 cc-switch 等外部工具同口径）。 */
export function fmtTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/** 中文量级（万/亿/万亿）：「亿 / 万」自带数量级语义，避免 B/M 混用造成的量级错觉。 */
export function fmtTokensCn(value: number): string {
  if (value >= 1e12) return `${(value / 1e12).toFixed(2)}万亿`;
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
  return String(value);
}

/** 按用户偏好选择展示单位（默认中文量级）。 */
export function fmtTokensByUnit(value: number, unit: TokenNumberUnit = 'cn'): string {
  return unit === 'cn' ? fmtTokensCn(value) : fmtTokens(value);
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
