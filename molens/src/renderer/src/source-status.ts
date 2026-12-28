// 来源表四列状态（适配 / 用量 / 接入 / 采集）的判定纯函数。
// 从 SettingsExtras.vue 拆出：模板里每个单元格都要调，判定口径集中一处，便于单测与复用。
import type { SettingsView, SourceView } from './api.ts';

export type SourceStatusTagType = 'success' | 'warning' | 'default' | 'info' | 'error';
export interface SourceStatusTag { label: string; type: SourceStatusTagType }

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
  if (s.enabled || s.adapterImplemented) return { label: '已适配', type: 'success' };
  if (ctx.detailPaths.get(s.id)?.length || s.noUsage) return { label: '已发现 · 未适配', type: 'warning' };
  return { label: '未发现', type: 'default' };
}

/** ② 用量状态：本机是否落盘可读取的消耗记录及口径。 */
export function usageStatus(s: SourceView): SourceStatusTag {
  if (s.usageKind === 'exact') return { label: '精确记录', type: 'success' };
  if (s.usageKind === 'estimated') return { label: '估算记录', type: 'warning' };
  return { label: '本机无记录', type: 'default' };
}

/** ③ 接入状态：是否已连上/检测到本机可用数据源。 */
export function accessStatus(s: SourceView, ctx: SourceStatusContext): SourceStatusTag {
  const st = ctx.states[s.id];
  const recent = ctx.lastIngest?.adapters?.find(a => a.id === s.id);
  return (s.enabled || st || recent) ? { label: '已接入', type: 'success' } : { label: '未接入', type: 'default' };
}

/**
 * ④ 采集状态：最近一轮采集的结果。
 * 口径（2026-12-27 修正）：**不能拿「本轮新增 > 0」当「采过」**——
 * 稳态下每轮都没有新数据（增量游标已追平），旧口径会永远显示「未采集」，
 * 而实际上这个源早就有几十年的历史数据。改成看「这一轮跑没跑过 / 采到没采到」。
 */
export function collectStatus(s: SourceView, ctx: SourceStatusContext): SourceStatusTag {
  const st = ctx.states[s.id];
  if (st?.status === 'collecting') return { label: '采集中', type: 'info' };
  if (st?.status === 'failed') return { label: '采集失败', type: 'error' };
  const recent = ctx.lastIngest?.adapters?.find(a => a.id === s.id);
  if (st?.status === 'collected') {
    if (st.skipped) return { label: '源未变化', type: 'default' };
    if (st.inserted > 0) return { label: `已采集 +${st.inserted}`, type: 'success' };
    return { label: '已采集（无新增）', type: 'success' };
  }
  if (recent) {
    if (recent.inserted > 0) return { label: `已采集 +${recent.inserted}`, type: 'success' };
    return { label: '已采集（无新增）', type: 'success' };
  }
  if (s.enabled || s.adapterImplemented) return { label: '未采集', type: 'default' };
  return { label: '—', type: 'default' };
}
