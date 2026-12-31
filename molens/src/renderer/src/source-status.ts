// 来源表四列状态（适配 / 用量 / 接入 / 采集）的**统一字典 + 判定纯函数**。
// 单一真源：渲染、状态筛选下拉、状态关键词都从这里取，避免同一状态在多个文件维护多份文案。
// ⚠️ 仅覆盖「来源表四列状态」；其它模块里同名字符串（如通知通道的「已接入」、日志的「已采集」）
// 语义不同，不属于本字典，不要全局替换。
import type { SettingsView, SourceView } from './api.ts';

export type SourceStatusTagType = 'success' | 'warning' | 'default' | 'info' | 'error';
export interface SourceStatusTag { label: string; type: SourceStatusTagType }

/** 四列状态的唯一字典（列 → 状态枚举 → 展示文案与 tag 类型）。 */
export const SOURCE_STATUS_DICT = {
  adapter: {
    adapted: { label: '已适配', type: 'success' },
    discovered: { label: '已发现 · 未适配', type: 'warning' },
    missing: { label: '未发现', type: 'default' },
  },
  usage: {
    exact: { label: '精确记录', type: 'success' },
    estimated: { label: '估算记录', type: 'warning' },
    none: { label: '本机无记录', type: 'default' },
  },
  access: {
    connected: { label: '已接入', type: 'success' },
    disconnected: { label: '未接入', type: 'default' },
  },
  collect: {
    collecting: { label: '采集中', type: 'info' },
    failed: { label: '采集失败', type: 'error' },
    changed: { label: '已采集', type: 'success' },       // 动态后缀 ` +N`
    unchanged: { label: '已采集（无新增）', type: 'success' },
    skipped: { label: '源未变化', type: 'info' },
    pending: { label: '未采集', type: 'default' },
    none: { label: '—', type: 'default' },
  },
} as const satisfies Record<string, Record<string, SourceStatusTag>>;

export type SourceStatusColumn = keyof typeof SOURCE_STATUS_DICT;
export type SourceStatusKey<C extends SourceStatusColumn> = keyof typeof SOURCE_STATUS_DICT[C];

/** 四列状态的中文列名（单一真源，用于各列独立筛选下拉的占位文案）。 */
export const STATUS_COLUMN_LABELS: Record<SourceStatusColumn, string> = {
  adapter: '适配状态', usage: '用量状态', access: '接入状态', collect: '采集状态',
};

/** 单列状态筛选选项（值 = `列:状态键`，与渲染共用字典）。 */
export function statusOptionsOf(col: SourceStatusColumn): Array<{ label: string; value: string }> {
  return Object.entries(SOURCE_STATUS_DICT[col]).map(([key, tag]) => ({
    label: tag.label, value: `${col}:${key}`,
  }));
}

/** 兼容旧分组选项（如需要单一混合下拉时可用）。 */
export const SOURCE_STATUS_FILTER_OPTIONS = (Object.keys(SOURCE_STATUS_DICT) as SourceStatusColumn[]).map(col => ({
  type: 'group' as const,
  label: STATUS_COLUMN_LABELS[col],
  children: statusOptionsOf(col),
}));

/** 主进程回写的单来源采集状态（`sourceStates`）。 */
export interface SourceState {
  status: 'collecting' | 'collected' | 'failed';
  at: string;
  inserted: number;
  skipped?: boolean;
  error?: string;
}

/** 判定四列状态所需的上下文（由组件从 detailMap / sourceStates / settings 组装）。 */
export interface SourceStatusContext {
  /** 本机只读扫描命中的路径（id → paths）。 */
  detailPaths: ReadonlyMap<string, readonly string[]>;
  states: Readonly<Record<string, SourceState>>;
  /** 最近一轮采集的适配器回显（可能为 null）。 */
  lastIngest: SettingsView['lastIngest'] | null;
}

/** ① 适配状态：是否有专用适配器/内置接入（enabled 也算已适配）。 */
export function adapterStatus(s: SourceView, ctx: SourceStatusContext): SourceStatusTag {
  if (s.enabled || s.adapterImplemented) return SOURCE_STATUS_DICT.adapter.adapted;
  if (ctx.detailPaths.get(s.id)?.length || s.noUsage) return SOURCE_STATUS_DICT.adapter.discovered;
  return SOURCE_STATUS_DICT.adapter.missing;
}

/** ② 用量状态：本机是否落盘可读取的消耗记录及口径。 */
export function usageStatus(s: SourceView): SourceStatusTag {
  if (s.usageKind === 'exact') return SOURCE_STATUS_DICT.usage.exact;
  if (s.usageKind === 'estimated') return SOURCE_STATUS_DICT.usage.estimated;
  return SOURCE_STATUS_DICT.usage.none;
}

/** ③ 接入状态：是否已连上/检测到本机可用数据源。 */
export function accessStatus(s: SourceView, ctx: SourceStatusContext): SourceStatusTag {
  const st = ctx.states[s.id];
  const recent = ctx.lastIngest?.adapters?.find(a => a.id === s.id);
  return (s.enabled || st || recent) ? SOURCE_STATUS_DICT.access.connected : SOURCE_STATUS_DICT.access.disconnected;
}

/**
 * ④ 采集状态：最近一轮采集的结果。
 * 口径（2026-12-27 修正）：**不能拿「本轮新增 > 0」当「采过」**——
 * 稳态下每轮都没有新数据（增量游标已追平），旧口径会永远显示「未采集」。
 */
export function collectStatus(s: SourceView, ctx: SourceStatusContext): SourceStatusTag {
  const st = ctx.states[s.id];
  if (st?.status === 'collecting') return SOURCE_STATUS_DICT.collect.collecting;
  if (st?.status === 'failed') return SOURCE_STATUS_DICT.collect.failed;
  const recent = ctx.lastIngest?.adapters?.find(a => a.id === s.id);
  if (st?.status === 'collected') {
    // 「源未变化」= 指纹门控判定源文件一个字节都没变 ⇒ 跳过读取（历史数据仍在账本里）。
    if (st.skipped) return SOURCE_STATUS_DICT.collect.skipped;
    if (st.inserted > 0) return { ...SOURCE_STATUS_DICT.collect.changed, label: `${SOURCE_STATUS_DICT.collect.changed.label} +${st.inserted}` };
    return SOURCE_STATUS_DICT.collect.unchanged;
  }
  if (recent) {
    if (recent.inserted > 0) return { ...SOURCE_STATUS_DICT.collect.changed, label: `${SOURCE_STATUS_DICT.collect.changed.label} +${recent.inserted}` };
    return SOURCE_STATUS_DICT.collect.unchanged;
  }
  if (s.enabled || s.adapterImplemented) return SOURCE_STATUS_DICT.collect.pending;
  return SOURCE_STATUS_DICT.collect.none;
}

/** 按 `列:状态键` 筛选单条来源；与四列渲染共用同一判定函数，口径不会漂移。 */
export function matchesStatusFilter(s: SourceView, ctx: SourceStatusContext, filter: string | null): boolean {
  if (!filter) return true;
  const [col, key] = filter.split(':') as [SourceStatusColumn, string];
  if (!col || !key) return true;
  if (col === 'adapter') return adapterStatus(s, ctx).label === SOURCE_STATUS_DICT.adapter[key as keyof typeof SOURCE_STATUS_DICT.adapter]?.label;
  if (col === 'usage') return usageStatus(s).label === SOURCE_STATUS_DICT.usage[key as keyof typeof SOURCE_STATUS_DICT.usage]?.label;
  if (col === 'access') return accessStatus(s, ctx).label === SOURCE_STATUS_DICT.access[key as keyof typeof SOURCE_STATUS_DICT.access]?.label;
  if (col === 'collect') {
    const expected = SOURCE_STATUS_DICT.collect[key as keyof typeof SOURCE_STATUS_DICT.collect]?.label;
    if (!expected) return true;
    const actual = collectStatus(s, ctx).label;
    return key === 'changed' ? actual.startsWith(`${expected} +`) : actual === expected;
  }
  return true;
}

/** 采集中脉冲标识（避免模板里硬编码中文与字典脱节）。 */
export function isCollecting(s: SourceView, ctx: SourceStatusContext): boolean {
  return collectStatus(s, ctx).label === SOURCE_STATUS_DICT.collect.collecting.label;
}

/**
 * 采集状态的补充说明（tooltip 用）：把「什么时候采的 / 为什么失败 / 跳过了什么」讲清楚。
 */
export function collectStatusHint(s: SourceView, ctx: SourceStatusContext): string {
  const st = ctx.states[s.id];
  if (!st) return '';
  const when = st.at ? new Date(st.at).toLocaleString('zh-CN', { hour12: false }) : '';
  if (st.status === 'collecting') return `正在采集${when ? `（${when} 开始）` : ''}`;
  if (st.status === 'failed') return `采集失败${when ? `（${when}）` : ''}${st.error ? `：${st.error}` : ''}`;
  if (st.status === 'collected') {
    if (st.skipped) return `源文件一个字节都没变 ⇒ 这一轮跳过了读取（历史数据仍在账本里）· ${when}`;
    if (st.inserted > 0) return `这一轮新入账 ${st.inserted} 条 · ${when}`;
    return `这一轮读了源文件但没有新数据 · ${when}`;
  }
  return '';
}
