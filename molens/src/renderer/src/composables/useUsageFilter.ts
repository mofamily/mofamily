// 全局统一筛选状态（2026-12-24 v1.1 优化）：一份状态驱动 KPI / 日历 / 榜单 / 明细。
// 新增：全部范围、来源导航（左侧/顶部可切换）、多选下钻（仅作用于明细）、默认价目口径。

import { ref, computed } from 'vue';
import { molensApi, type SummaryView, type SummaryFilterView, type EventRowView, type EventFilterView, type StatsView, type SettingsView, type IngestProgressView } from '../api.ts';

export const MIN_DATE = '2022-11-30';
export const MIN_YEAR = 2022;
export const MAX_YEAR = new Date().getFullYear();
export const LADDER = [7, 30, 90, 180, 365] as const;
export const QUICK_OPTIONS = [
  { label: '今天', days: 1 },
  { label: '近 7 天', days: 7 },
  { label: '近 30 天', days: 30 },
  { label: '近 90 天', days: 90 },
  { label: '近 180 天', days: 180 },
  { label: '近 1 年', days: 365 },
  { label: '全部', days: 0 },
] as const;

function todayLocal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function nowMinute(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function clampMinDate(value: string): string {
  return value && value < MIN_DATE ? MIN_DATE : value;
}

export function useUsageFilter() {
  const mode = ref<'quick' | 'custom' | 'all'>('quick');
  const days = ref<number>(7);
  const from = ref<string>('');
  const to = ref<string>('');
  const source = ref<string>('');
  const upstream = ref<string>('');
  const software = ref<string>('');
  const model = ref<string>('');
  const status = ref<'all' | 'ok' | 'failed'>('all');
  const dimension = ref<'model' | 'upstream' | 'software' | 'day' | 'source'>('model');
  const calendarYear = ref<number>(MAX_YEAR);
  /** 日历当前查看的月（1–12）：月视图与来源矩阵共用。切年不清空，越界月按空数据处理。 */
  const calendarMonth = ref<number>(new Date().getMonth() + 1);
  const downshift = ref<string[]>([]);
  const sourceNavLayout = ref<'left' | 'top'>('left');
  const autoExpandedFrom = ref<number | null>(null);
  const suppressAutoExpand = ref(false);
  const notice = ref<string>('');
  const error = ref<string>('');
  const loading = ref(false);
  const ingesting = ref(false);
  const summary = ref<SummaryView | null>(null);
  /** 不受来源筛选影响的汇总，仅用于左侧来源导航角标（避免切来源后「全部」数量漂移）。 */
  const globalSummary = ref<SummaryView | null>(null);
  const rows = ref<EventRowView[]>([]);
  const stats = ref<StatsView | null>(null);
  const settings = ref<SettingsView | null>(null);

  const filterPayload = computed<SummaryFilterView>(() => {
    const base: SummaryFilterView = {
      source: source.value || undefined,
      upstream: upstream.value || undefined,
      software: software.value || undefined,
      model: model.value || undefined,
      status: status.value,
      fillDays: true,
    };
    if (mode.value === 'all') return { ...base, days: 0 };
    if (mode.value === 'custom') return { ...base, from: clampMinDate(from.value) || MIN_DATE, to: to.value || todayLocal() };
    return { ...base, days: days.value };
  });

  const eventFilter = computed<EventFilterView>(() => ({
    ...filterPayload.value,
    days: mode.value === 'all' ? 0 : mode.value === 'custom' ? 3650 : days.value,
    status: status.value,
    limit: 0, // 0 = 不截断，与 summary 聚合口径一致，保证下钻命中全部明细
  }));

  async function loadRows(): Promise<void> {
    rows.value = await molensApi.events(eventFilter.value);
  }

  async function loadStats(): Promise<void> {
    stats.value = await molensApi.stats();
  }

  let followTimer: ReturnType<typeof setInterval> | null = null;
  function stopFollowTimer(): void {
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
  }
  function syncFollowTimer(): void {
    stopFollowTimer();
    if (mode.value === 'custom' && settings.value?.followCurrentTime && settings.value?.timePrecision === 'minute') {
      followTimer = setInterval(() => { to.value = nowMinute(); void refresh(); }, 60_000);
    }
  }

  /** 加载 + 自动阶梯扩窗（只在快捷范围、窗口零调用且无附加筛选/未抑制时触发）。 */
  async function refresh(): Promise<void> {
    syncFollowTimer();
    loading.value = true;
    error.value = '';
    try {
      let s = await molensApi.summary(filterPayload.value);
      if (mode.value === 'quick' && !suppressAutoExpand.value && s.calls === 0 && status.value === 'all'
        && !source.value && !upstream.value && !software.value && !model.value) {
        const start = LADDER.findIndex(d => d > days.value);
        let expanded = false;
        for (let i = Math.max(0, start); start >= 0 && i < LADDER.length; i++) {
          const candidate = LADDER[i];
          if (candidate === days.value) continue;
          days.value = candidate;
          s = await molensApi.summary(filterPayload.value);
          if (s.calls > 0) {
            autoExpandedFrom.value = LADDER[start];
            notice.value = `近 ${autoExpandedFrom.value} 天无数据，已自动扩展到近 ${candidate} 天`;
            expanded = true;
            break;
          }
        }
        if (!expanded) notice.value = '近 1 年内仍无调用记录，请点「立即采集」或接入更多来源';
      }
      summary.value = s;
      const globalFilter = { ...filterPayload.value, source: undefined };
      await Promise.all([
        loadRows(), loadStats(),
        molensApi.summary(globalFilter).then(g => { globalSummary.value = g; }).catch(() => {}),
      ]);
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
  }

  function setQuickDays(value: number): void {
    if (value === 0) { mode.value = 'all'; days.value = 0; }
    else { mode.value = 'quick'; days.value = value; }
    autoExpandedFrom.value = null;
    suppressAutoExpand.value = false;
    downshift.value = [];
    calendarYear.value = MAX_YEAR;
    calendarMonth.value = new Date().getMonth() + 1;
    notice.value = '';
    void refresh();
  }

  function setCustomRange(start: string, end: string): void {
    const safeStart = clampMinDate(start);
    if (start && safeStart !== start) notice.value = `最早只支持 ${MIN_DATE}（本地 AI Agent 用量起点）`;
    else notice.value = '';
    mode.value = 'custom';
    from.value = safeStart;
    to.value = end >= safeStart ? end : todayLocal();
    autoExpandedFrom.value = null;
    downshift.value = [];
    const endYear = Number(to.value.slice(0, 4));
    if (endYear >= MIN_YEAR && endYear <= MAX_YEAR) calendarYear.value = endYear;
    const endMonth = Number(to.value.slice(5, 7));
    if (endMonth >= 1 && endMonth <= 12) calendarMonth.value = endMonth;
    void refresh();
  }

  function setCalendarYear(year: number): void {
    if (year < MIN_YEAR || year > MAX_YEAR) return;
    calendarYear.value = year;
    mode.value = 'custom';
    from.value = `${year}-01-01`;
    to.value = year === MAX_YEAR ? todayLocal() : `${year}-12-31`;
    autoExpandedFrom.value = null;
    notice.value = year === MIN_YEAR ? '已到最早可选年份（2022-11 之前无本地 AI Agent 用量）' : '';
    void refresh();
  }

  function selectDay(day: string): void {
    if (day < MIN_DATE) return;
    mode.value = 'custom';
    from.value = day;
    to.value = day;
    autoExpandedFrom.value = null;
    notice.value = '';
    void refresh();
  }

  function selectMonth(year: number, month: number): void {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return;
    const p = (n: number) => String(n).padStart(2, '0');
    const first = `${year}-${p(month)}-01`;
    const last = `${year}-${p(month)}-${p(new Date(year, month, 0).getDate())}`;
    if (last < MIN_DATE) { notice.value = `最早只支持 ${MIN_DATE}（本地 AI Agent 用量起点）`; return; }
    calendarYear.value = year;
    calendarMonth.value = month;
    mode.value = 'custom';
    from.value = first < MIN_DATE ? MIN_DATE : first;
    to.value = last;
    autoExpandedFrom.value = null;
    notice.value = '';
    void refresh();
  }

  function setSource(value: string): void {
    source.value = value;
    downshift.value = [];
    void refresh();
  }

  function setDownshift(keys: string[]): void {
    downshift.value = keys;
  }

  function restoreRange(): void {
    if (autoExpandedFrom.value) {
      suppressAutoExpand.value = true;
      setQuickDays(autoExpandedFrom.value);
    }
  }

  async function loadSettings(): Promise<void> {
    settings.value = await molensApi.settingsGet().catch(() => null);
    if (settings.value) sourceNavLayout.value = settings.value.sourceNavLayout;
  }

  async function toggleSourceNavLayout(): Promise<void> {
    sourceNavLayout.value = sourceNavLayout.value === 'left' ? 'top' : 'left';
    await molensApi.settingsSave({ sourceNavLayout: sourceNavLayout.value }).catch(() => {});
  }

  async function doIngest(): Promise<void> {
    ingesting.value = true;
    notice.value = '';
    error.value = '';
    try {
      const result = await molensApi.ingest();
      if (!result.ok) { error.value = `采集失败：${result.error ?? '未知'}`; return; }
      const customNote = result.custom?.inserted ? ` · 自定义来源 +${result.custom.inserted} 条` : '';
      notice.value = `采集完成：新入账 ${result.inserted ?? 0} 条 · 重放跳过 ${result.duplicates ?? 0} 条 · 坏行 ${result.badLines ?? 0} 条${customNote}`;
      await refresh();
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      ingesting.value = false;
    }
  }

  // ── 采集进度（2026-12-27）：首启全量回填时给 UI 实时反馈 ──
  // 首启要把本机 agent 的历史一次读进来（实测 5 万条 / 几十秒），用户不该面对空白等待——
  // 这里把主进程推送的进度挂成全局状态，用量页显示「回填到第几款适配器、已入账多少条」。
  const ingestProgress = ref<IngestProgressView | null>(null);
  let stopProgress: (() => void) | undefined;

  function startProgressWatch(): void {
    if (stopProgress) return;
    stopProgress = molensApi.onIngestProgress(payload => { ingestProgress.value = payload; });
    void molensApi.ingestProgressGet().then(p => { if (p) ingestProgress.value = p; }).catch(() => {});
  }
  function stopProgressWatch(): void {
    stopProgress?.();
    stopProgress = undefined;
  }

  return {
    mode, days, from, to, source, upstream, software, model, status, dimension, calendarYear, calendarMonth,
    downshift, sourceNavLayout, autoExpandedFrom, suppressAutoExpand, notice, error, loading, ingesting,
    summary, globalSummary, rows, stats, settings, filterPayload,
    refresh, setQuickDays, setCustomRange, setCalendarYear, selectDay, selectMonth, setSource,
    setDownshift, restoreRange, loadSettings, toggleSourceNavLayout, doIngest, stopFollowTimer, nowMinute,
    ingestProgress, startProgressWatch, stopProgressWatch,
  };
}
