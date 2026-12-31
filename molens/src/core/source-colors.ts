// 设备级统一色板注册表（2026-12-26 v2.1）：颜色-软件稳定绑定，不随日期/时间窗口跳变。
// 槽位 1..8 对应 --viz-series-1..8；槽位 9（"其他"）对应 --viz-series-9。
// 浅/深色由宿主语义变量自动适配，不硬编码色值；每色必配单字标识，不只靠颜色区分。

export const MAX_SOURCE_SLOTS = 8;
/** 「其他」聚合槽位（未注册且超出 Top8 的来源都归到这一档）。 */
export const OTHER_SLOT = 9;

/** 9 个色位的可读颜色名（下标 0..8 对应 --viz-series-1..9），供 UI 选色使用，不暴露内部槽位编号。 */
export const SLOT_COLOR_NAMES = ['墨青', '湖蓝', '陶橙', '紫罗兰', '玫红', '琥珀', '青绿', '朱红', '其他'] as const;

/**
 * 单字标识（2026-12-30 统一规则）：**一律取显示名称的第一个字符**（英文首字母大写、中文取首字）。
 * 旧版为避免同首字母撞车曾人工指定第二词首字母/拼音（Codex→X、AtomCode→T、Qoder→R 等），
 * 规则不统一且仍有撞车（X/M/L 各两个）。现每款已有独立个性色，角标回归「所见即所得」，
 * 同字符由色块颜色区分。
 */
export const SOURCE_BADGES: Record<string, string> = {
  workbuddy: 'W', bridge: '墨', mofang: '墨', dsh: 'D',
  claude: 'C', codex: 'C', atomcode: 'A', qoder: 'Q', 'qoder-cn': 'Q',
  codearts: 'C', qwen: '千', qianwen: '千', zcode: 'Z', minimax: 'M',
  lingxi: 'W', xiaohuanxiong: '商', autoclaw: 'A', cagent: 'C', marvis: 'M',
  lingma: '灵', pi: 'P', iflow: 'I', teleagent: 'T', trae: 'T', deveco: '华',
};

/** 首次自动分配顺序（按本机实测占比排序），之后由注册表固化，永不自动重排。 */
export const DEFAULT_SLOT_ORDER = [
  'workbuddy', 'codearts', 'minimax', 'qwen', 'lingxi', 'claude', 'atomcode', 'codex',
  'codex', 'mofang', 'dsh', 'bridge', 'cagent', 'zcode', 'autoclaw', 'qoder', 'qoder-cn',
  'teleagent', 'pi', 'iflow', 'trae', 'qianwen', 'deveco',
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

/**
 * 24 款已适配来源的默认个性色（2026-12-30 确认）：
 * 读时兜底，**不写入 colorSlots 持久化**；未适配来源统一灰 OTHER。
 * 优先级：用户手选 hex > 默认个性色 > 历史自动分配的数字槽位 > 其他灰。
 * 数字槽位是 ensureColorSlots 自动分配的旧值，不代表用户手选，故让位给默认个性色。
 */
export const DEFAULT_SOURCE_COLORS: Record<string, string> = {
  workbuddy: '#2E7D6B', bridge: '#06B6D4', mofang: '#6D28D9', dsh: '#9333EA',
  claude: '#D97706', codex: '#475569', atomcode: '#2563EB', qoder: '#6366F1',
  'qoder-cn': '#4338CA', codearts: '#1D4ED8', qwen: '#C026D3', qianwen: '#A21CAF',
  zcode: '#059669', minimax: '#F59E0B', lingxi: '#E11D48', xiaohuanxiong: '#EA580C',
  autoclaw: '#0891B2', cagent: '#EC4899', marvis: '#DB2777', lingma: '#0284C7',
  pi: '#65A30D', iflow: '#84CC16', teleagent: '#0D9488', trae: '#10B981', deveco: '#0EA5E9',
};

/** 默认色：已适配取个性色，未适配统一「其他」灰。 */
export function defaultSourceColor(id: string): string {
  return DEFAULT_SOURCE_COLORS[id] ?? SLOT_HEX_LIGHT[OTHER_SLOT - 1];
}

/** 来源展示色：用户手选 hex 优先，其次默认个性色，再回落历史槽位 CSS 变量。 */
export function sourceColorVar(id: string, colorSlots: ColorSlots): string {
  const registered = colorSlots[id];
  if (typeof registered === 'string' && HEX.test(registered)) return registered;
  if (DEFAULT_SOURCE_COLORS[id]) return DEFAULT_SOURCE_COLORS[id];
  if (typeof registered === 'number' && registered >= 1 && registered <= MAX_SOURCE_SLOTS) {
    return `var(--viz-series-${registered})`;
  }
  return `var(--viz-series-${OTHER_SLOT})`;
}

/** 供 NColorPicker 使用的当前 hex 值：手选 hex > 默认个性色 > 历史槽位（按主题解析）。 */
export function resolveColorHex(id: string, colorSlots: ColorSlots, dark = false): string {
  const registered = colorSlots[id];
  if (typeof registered === 'string' && HEX.test(registered)) return registered;
  if (DEFAULT_SOURCE_COLORS[id]) return DEFAULT_SOURCE_COLORS[id];
  const palette = dark ? SLOT_HEX_DARK : SLOT_HEX_LIGHT;
  const slot = typeof registered === 'number' && registered >= 1 && registered <= MAX_SOURCE_SLOTS
    ? registered : sourceSlot(id, colorSlots);
  return palette[slot - 1];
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
