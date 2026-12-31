// 全局统一筛选状态（2026-12-24 v1.1 优化）：一份状态驱动 KPI / 日历 / 榜单 / 明细。
// 新增：全部范围、来源导航（左侧/顶部可切换）、多选下钻（仅作用于明细）、默认价目口径。

import { ref, computed } from 'vue';
import { molensApi, type SummaryView, type SummaryFilterView, type EventRowView, type EventFilterView, type StatsView, type SettingsView, type IngestProgressView, type IngestReportView } from '../api.ts';
import { ingestReportDetail } from '../../../core/ingest-report.ts';
import { friendlyError } from '../errors.ts';
import { formatLocalDateTime, naturalDayRange, shouldFollowQuery } from '../../../core/ledger-time.ts';
import { createRequestGuard } from '../../../core/request-seq.ts';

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

function nowSecond(): string {
  return formatLocalDateTime(new Date());
}

export function clampMinDate(value: string): string {
  return value && value < MIN_DATE ? MIN_DATE : value;
}

export function useUsageFilter() {
  const mode = ref<'quick' | 'custom' | 'all'>('quick');
  const days = ref<number>(7);
  const _initialQuick = naturalDayRange(7);
  const from = ref<string>(_initialQuick.from);
  const to = ref<string>(_initialQuick.to);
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
  /** 查询序号守卫：快速改筛选/切来源/自动刷新并发时，先发后到的旧响应不得覆盖最新结果。 */
  const refreshGuard = createRequestGuard();

  const filterPayload = computed<SummaryFilterView>(() => {
    const base: SummaryFilterView = {
      source: source.value || undefined,
      upstream: upstream.value || undefined,
      software: software.value || undefined,
      model: model.value || undefined,
      status: status.value,
      fillDays: true,
      cacheMode: settings.value?.cacheHitRateMode ?? 'all',
    };
    if (mode.value === 'all') return { ...base, days: 0 };
    if (mode.value === 'custom') return { ...base, from: clampMinDate(from.value) || MIN_DATE, to: to.value || todayLocal() };
    // 快捷范围 = 自然日窗口：refresh 前 syncQuickRange 已写入 from/to（今天 00:00:00 ~ 当前时刻 / 近 N 天含今天）
    if (from.value && to.value) return { ...base, from: from.value, to: to.value };
    return { ...base, days: days.value };
  });

  const eventFilter = computed<EventFilterView>(() => ({
    ...filterPayload.value,
    days: filterPayload.value.days ?? 0,
    status: status.value,
    limit: 0, // 0 = 不截断，与 summary 聚合口径一致，保证下钻命中全部明细
  }));

  let followTimer: ReturnType<typeof setInterval> | null = null;
  let followLastQueryAt = 0;
  function stopFollowTimer(): void {
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
  }
  function isFollowingCurrent(): boolean {
    return mode.value === 'custom' && Boolean(settings.value?.followCurrentTime) && settings.value?.timePrecision === 'minute';
  }
  function syncFollowTimer(): void {
    stopFollowTimer();
    if (isFollowingCurrent()) {
      // P2-10：显示时间（to）每秒更新；聚合/明细查询按 FOLLOW_QUERY_THROTTLE_MS（5s）节流，
      // 避免每秒都全量加载 events(limit:0) + summary + stats 把主进程与渲染层打满。
      if (!followLastQueryAt) followLastQueryAt = Date.now();
      followTimer = setInterval(() => {
        to.value = nowSecond();
        if (!shouldFollowQuery(Date.now(), followLastQueryAt, loading.value || ingesting.value)) return;
        followLastQueryAt = Date.now();
        void refresh();
      }, 1_000);
    } else {
      followLastQueryAt = 0;
    }
  }

  /** 快捷按钮 → 自然日范围（近 N 天含今天：今天往前 N-1 天 00:00:00 ~ 当前时刻）；同步给日期控件显示。 */
  function syncQuickRange(now: Date = new Date()): void {
    if (mode.value !== 'quick') return;
    if (!days.value) { from.value = ''; to.value = ''; return; }
    const range = naturalDayRange(days.value, now);
    from.value = range.from;
    to.value = range.to;
  }

  /** 加载 + 自动阶梯扩窗（只在快捷范围、窗口零调用且无附加筛选/未抑制时触发）。 */
  async function refresh(): Promise<void> {
    const seq = refreshGuard.begin();
    syncFollowTimer();
    if (isFollowingCurrent()) followLastQueryAt = Date.now();
    syncQuickRange();
    loading.value = true;
    error.value = '';
    try {
      let s = await molensApi.summary(filterPayload.value);
      if (!refreshGuard.isLatest(seq)) return;
      let noticeText: string | null = null;
      if (mode.value === 'quick' && !suppressAutoExpand.value && s.calls === 0 && status.value === 'all'
        && !source.value && !upstream.value && !software.value && !model.value) {
        const originalDays = days.value;
        const start = LADDER.findIndex(d => d > days.value);
        let expanded = false;
        for (let i = Math.max(0, start); start >= 0 && i < LADDER.length; i++) {
          const candidate = LADDER[i];
          if (candidate === days.value) continue;
          days.value = candidate;
          syncQuickRange();
          s = await molensApi.summary(filterPayload.value);
          if (!refreshGuard.isLatest(seq)) return;
          if (s.calls > 0) {
            // 记「用户原来选的窗口」（如 今天=1 天），恢复按钮才是「恢复近 1 天」
            autoExpandedFrom.value = originalDays;
            noticeText = `近 ${originalDays} 天无数据，已自动扩展到近 ${candidate} 天`;
            expanded = true;
            break;
          }
        }
        if (!expanded) noticeText = '近 1 年内仍无调用记录，请点「立即采集」或接入更多来源';
      }
      const globalFilter = { ...filterPayload.value, source: undefined };
      const [eventRows, nextStats, nextGlobal] = await Promise.all([
        molensApi.events(eventFilter.value),
        molensApi.stats(),
        molensApi.summary(globalFilter).catch(() => null),
      ]);
      if (!refreshGuard.isLatest(seq)) return;
      summary.value = s;
      rows.value = eventRows;
      stats.value = nextStats;
      if (nextGlobal) globalSummary.value = nextGlobal;
      if (noticeText !== null) notice.value = noticeText;
    } catch (e) {
      if (refreshGuard.isLatest(seq)) error.value = friendlyError(e);
    } finally {
      if (refreshGuard.isLatest(seq)) loading.value = false;
    }
  }

  /** keepSuppressed：恢复原窗口时保持「不再自动扩窗」，否则零数据窗口会被立刻再次扩窗（恢复按钮等于没按）。 */
  function setQuickDays(value: number, opts?: { keepSuppressed?: boolean }): void {
    if (value === 0) { mode.value = 'all'; days.value = 0; from.value = ''; to.value = ''; }
    else { mode.value = 'quick'; days.value = value; }
    autoExpandedFrom.value = null;
    if (!opts?.keepSuppressed) suppressAutoExpand.value = false;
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
    const original = autoExpandedFrom.value;
    if (original === null) return;
    suppressAutoExpand.value = true;
    setQuickDays(original, { keepSuppressed: true });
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
      if (!result.ok) { error.value = `采集失败：${friendlyError(result.error ?? '未知')}`; return; }
      // 逐来源报告（采了哪些来源、各新增多少、跳过/失败多少、账本总数）——点按钮必须知道结果
      ingestReport.value = result.report ?? null;
      ledgerTotal.value = typeof result.ledgerTotal === 'number' ? result.ledgerTotal : null;
      lastRunId.value = typeof result.runId === 'string' ? result.runId : null;
      notice.value = result.report
        ? `采集完成：${ingestReportDetail(result.report)}`
        : `采集完成：新入账 ${result.inserted ?? 0} 条 · 重放跳过 ${result.duplicates ?? 0} 条 · 坏行 ${result.badLines ?? 0} 条`;
      await refresh();
    } catch (e) {
      error.value = friendlyError(e);
    } finally {
      ingesting.value = false;
    }
  }

  // ── 采集进度（2026-12-27）：首启全量回填时给 UI 实时反馈 ──
  // 首启要把本机 agent 的历史一次读进来（实测 5 万条 / 几十秒），用户不该面对空白等待——
  // 这里把主进程推送的进度挂成全局状态，用量页显示「回填到第几款适配器、已入账多少条」。
  const ingestProgress = ref<IngestProgressView | null>(null);
  let stopProgress: (() => void) | undefined;
  /** 最近一次手动「全部采集」的逐来源报告与采集后的账本总数（null = 还没点过）。 */
  const ingestReport = ref<IngestReportView | null>(null);
  const ledgerTotal = ref<number | null>(null);
  /** 最近一次手动采集在采集历史里的 run id（点「查看详情」跳转用）。 */
  const lastRunId = ref<string | null>(null);

  function startProgressWatch(): void {
    if (stopProgress) return;
    stopProgress = molensApi.onIngestProgress(payload => {
      ingestProgress.value = payload;
      // 2026-12-28：自动采集一轮结束时**顺带刷新用量页**。
      // 旧口径只在「手动全部采集 / 点刷新 / 改筛选」时重算 ⇒ 自动采集（默认 15 秒一轮）采到的东西
      // 一直不显示：实测账本从 55,397 涨到 55,457，界面仍停在 55,397，用户会以为「没在采」；
      // 新来源第一次采到数据时，左栏来源导航也不出现（要等手动刷新）。
      // 只在**这一轮真入了新数据**时刷新，避免每 15 秒白重算一次全量聚合。
      if (payload.phase === 'done' && payload.inserted > 0) void refresh();
    });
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
    setDownshift, restoreRange, loadSettings, toggleSourceNavLayout, doIngest, stopFollowTimer, nowSecond,
    ingestProgress, startProgressWatch, stopProgressWatch, ingestReport, ledgerTotal, lastRunId,
  };
}
