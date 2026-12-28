// 设备级统一色板注册表（2026-12-26 v2.1）：颜色-软件稳定绑定，不随日期/时间窗口跳变。
// 槽位 1..8 对应 --viz-series-1..8；槽位 9（"其他"）对应 --viz-series-9。
// 浅/深色由宿主语义变量自动适配，不硬编码色值；每色必配单字标识，不只靠颜色区分。

export const MAX_SOURCE_SLOTS = 8;
/** 「其他」聚合槽位（未注册且超出 Top8 的来源都归到这一档）。 */
export const OTHER_SLOT = 9;

/** 9 个色位的可读颜色名（下标 0..8 对应 --viz-series-1..9），供 UI 选色使用，不暴露内部槽位编号。 */
export const SLOT_COLOR_NAMES = ['墨青', '湖蓝', '陶橙', '紫罗兰', '玫红', '琥珀', '青绿', '朱红', '其他'] as const;

/** 默认单字标识（未知来源取名称首字母大写）。 */
export const SOURCE_BADGES: Record<string, string> = {
  workbuddy: 'W', codearts: 'A', minimax: 'M', qwen: 'Q',
  lingxi: 'L', claude: 'C', atomcode: 'T', codex: 'X', mofang: 'F',
  dsh: 'D', bridge: 'B', cagent: 'E', zcode: 'Z', autoclaw: 'U', qoder: 'R', 'qoder-cn': 'N',
};

/** 首次自动分配顺序（按本机实测占比排序），之后由注册表固化，永不自动重排。 */
export const DEFAULT_SLOT_ORDER = [
  'workbuddy', 'codearts', 'minimax', 'qwen', 'lingxi', 'claude', 'atomcode', 'codex',
  'codex', 'mofang', 'dsh', 'bridge', 'cagent', 'zcode', 'autoclaw', 'qoder', 'qoder-cn',
];

/** 来源单字标识（未登记来源取 id 首字母大写，自定义来源去掉 custom- 前缀）。 */
export function sourceBadge(id: string): string {
  return SOURCE_BADGES[id] ?? (id.replace(/^custom-/, '').trim().charAt(0).toUpperCase() || 'O');
}

export type ColorSlots = Record<string, number | string>;
const HEX = /^#[0-9a-fA-F]{6}$/;

/** 与 App.vue 的 --viz-series-1..9 浅/深两套色板保持一致，用于 NColorPicker 回显当前颜色。 */
export const SLOT_HEX_LIGHT = ['#2E7D6B', '#3B82F6', '#E07A5F', '#8B5CF6', '#EC4899', '#D97706', '#16A34A', '#DC2626', '#94A3B8'] as const;
/** 9 个槽位的深色主题 hex 值（与 App.vue 的 --viz-series-* 深色变量保持一致）。 */
export const SLOT_HEX_DARK = ['#4FB3A0', '#60A5FA', '#F0947A', '#A78BFA', '#F472B6', '#FBBF24', '#4ADE80', '#F87171', '#94A3B8'] as const;

/** 来源槽位：已注册槽位（1..8）优先，其次按 DEFAULT_SLOT_ORDER 顺序分配，其余归「其他」。 */
export function sourceSlot(id: string, colorSlots: ColorSlots): number {
  const registered = colorSlots[id];
  if (typeof registered === 'number' && registered >= 1 && registered <= MAX_SOURCE_SLOTS) return registered;
  const idx = DEFAULT_SLOT_ORDER.indexOf(id);
  if (idx >= 0 && idx < MAX_SOURCE_SLOTS) return idx + 1;
  return OTHER_SLOT;
}

/** 来源展示色：已注册自定义 hex 直接用，否则取槽位 CSS 变量。 */
export function sourceColorVar(id: string, colorSlots: ColorSlots): string {
  const registered = colorSlots[id];
  if (typeof registered === 'string' && HEX.test(registered)) return registered;
  return `var(--viz-series-${sourceSlot(id, colorSlots)})`;
}

/** 供 NColorPicker 使用的当前 hex 值（自定义色直接返回，槽位色按主题解析）。 */
export function resolveColorHex(id: string, colorSlots: ColorSlots, dark = false): string {
  const registered = colorSlots[id];
  if (typeof registered === 'string' && HEX.test(registered)) return registered;
  const palette = dark ? SLOT_HEX_DARK : SLOT_HEX_LIGHT;
  return palette[sourceSlot(id, colorSlots) - 1];
}

/** 首次按全量占比顺序分配 Top8；已注册槽位保持不变，永不自动重排。 */
export function ensureColorSlots(idsByWeight: string[], existing: ColorSlots): ColorSlots {
  const next: ColorSlots = { ...existing };
  const used = new Set(Object.values(next).filter((v): v is number => typeof v === 'number'));
  for (const id of idsByWeight) {
    if (next[id] !== undefined) continue;
    if (used.size >= MAX_SOURCE_SLOTS) break;
    let slot = 1;
    while (used.has(slot) && slot <= MAX_SOURCE_SLOTS) slot++;
    if (slot <= MAX_SOURCE_SLOTS) { next[id] = slot; used.add(slot); }
  }
  return next;
}

/** 4 档离散强度（按当天相对用量）；深色下下限提高，避免色块沉入深色背景。 */
export function intensityOpacity(value: number, max: number): number {
  if (max <= 0 || value <= 0) return 0.5;
  const ratio = value / max;
  if (ratio >= 0.75) return 1;
  if (ratio >= 0.5) return 0.85;
  if (ratio >= 0.25) return 0.7;
  return 0.5;
}

/** 强档用浅字，弱档用深字，保证子格内单字标识对比度。 */
export function intensityTextVar(opacity: number): string {
  return opacity >= 0.7 ? 'var(--card-foreground)' : 'var(--foreground)';
}
