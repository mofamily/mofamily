// 采集报告（纯函数）：把一轮「全部采集」的结果摊平成「逐来源 + 汇总」的报表。
// 主进程回给 UI（用量页采集报告面板）与通知中心文案共用同一份口径——
// 用户点「全部采集」后必须知道：采了哪些来源、各新增多少、跳过多少、失败的是什么。

import { sourceLabel } from './source-labels.ts';

/** 单个来源这一轮的采集结果。 */
export interface IngestSourceLine {
  id: string;
  label: string;
  kind: 'bridge' | 'mofang' | 'dsh' | 'custom' | 'adapter';
  ok: boolean;
  /** 本轮新入账条数。 */
  inserted: number;
  /** 本轮读到的记录/行数（非适配器通道没有行数口径时为 0）。 */
  rows: number;
  /** 源没变化（指纹门控跳过，没读文件）。 */
  skipped: boolean;
  error?: string;
}

export interface IngestReport {
  totalInserted: number;
  totalDuplicates: number;
  totalBadLines: number;
  /** 参与本轮采集的来源数（含没新增的）。 */
  sourceCount: number;
  failed: number;
  sources: IngestSourceLine[];
}

/** 主进程 IngestSummary 的最小形状（只取报告需要的字段）。 */
export interface IngestReportInput {
  inserted: number;
  duplicates: number;
  badLines: number;
  mofang?: { ok: boolean; inserted?: number; rows?: number; error?: string };
  dsh?: { ok: boolean; inserted?: number; rows?: number; error?: string };
  custom?: {
    inserted: number;
    duplicates: number;
    badLines: number;
    errors: Array<{ id: string; error: string }>;
    perSource: Array<{ id: string; inserted: number; error?: string }>;
  };
  adapters?: Array<{ id: string; ok: boolean; inserted: number; rows: number; skipped?: boolean; error?: string }>;
}

/** 一轮采集结果 → 逐来源报表。顺序固定：墨桥 → 墨坊 → DSH → 自定义 → 适配器。 */
export function buildIngestReport(result: IngestReportInput): IngestReport {
  const sources: IngestSourceLine[] = [];
  sources.push({ id: 'bridge', label: sourceLabel('bridge'), kind: 'bridge', ok: true, inserted: result.inserted, rows: 0, skipped: false });

  if (result.mofang) {
    const m = result.mofang;
    sources.push({
      id: 'mofang', label: sourceLabel('mofang'), kind: 'mofang', ok: m.ok !== false,
      inserted: m.inserted ?? 0, rows: m.rows ?? 0, skipped: false,
      ...(m.error ? { error: m.error } : {}),
    });
  }
  if (result.dsh) {
    const d = result.dsh;
    sources.push({
      id: 'dsh', label: sourceLabel('dsh'), kind: 'dsh', ok: d.ok !== false,
      inserted: d.inserted ?? 0, rows: d.rows ?? 0, skipped: false,
      ...(d.error ? { error: d.error } : {}),
    });
  }
  const customErrors = new Map((result.custom?.errors ?? []).map(e => [e.id, e.error]));
  for (const one of result.custom?.perSource ?? []) {
    const error = one.error ?? customErrors.get(one.id);
    sources.push({
      id: one.id, label: sourceLabel(one.id), kind: 'custom', ok: !error,
      inserted: one.inserted, rows: 0, skipped: false,
      ...(error ? { error } : {}),
    });
  }
  for (const [id, error] of customErrors) {
    if ((result.custom?.perSource ?? []).some(one => one.id === id)) continue;
    sources.push({ id, label: sourceLabel(id), kind: 'custom', ok: false, inserted: 0, rows: 0, skipped: false, error });
  }
  for (const a of result.adapters ?? []) {
    sources.push({
      id: a.id, label: sourceLabel(a.id), kind: 'adapter', ok: a.ok,
      inserted: a.inserted, rows: a.rows, skipped: a.skipped === true,
      ...(a.error ? { error: a.error } : {}),
    });
  }

  const custom = result.custom;
  return {
    totalInserted: result.inserted
      + (result.mofang?.inserted ?? 0)
      + (result.dsh?.inserted ?? 0)
      + (custom?.inserted ?? 0)
      + (result.adapters ?? []).reduce((sum, a) => sum + a.inserted, 0),
    totalDuplicates: result.duplicates + (custom?.duplicates ?? 0),
    totalBadLines: result.badLines + (custom?.badLines ?? 0),
    sourceCount: sources.length,
    failed: sources.filter(s => !s.ok).length,
    sources,
  };
}

/** 通知中心/提示条用的一句话摘要（保留「新增」字样，通知中心按它合并同类事件）。 */
export function ingestReportDetail(report: IngestReport): string {
  const changed = report.sources.filter(s => s.inserted > 0);
  const top = changed.slice(0, 5).map(s => `${s.label} +${s.inserted}`).join(' · ');
  const more = changed.length > 5 ? ` 等 ${changed.length} 个来源` : '';
  const failed = report.sources.filter(s => !s.ok).map(s => s.label);
  const parts = [
    `新增 ${report.totalInserted} 条${top ? `（${top}${more}）` : ''}`,
    `重放跳过 ${report.totalDuplicates} 条`,
    `坏行 ${report.totalBadLines} 条`,
    `扫描 ${report.sourceCount} 个来源`,
  ];
  if (failed.length) parts.push(`失败 ${failed.length} 个：${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' 等' : ''}`);
  return parts.join(' · ');
}
