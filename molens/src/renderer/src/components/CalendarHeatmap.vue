<script setup lang="ts">
// 活跃日历 v2.1（2026-12-26）：多软件分色与联动
// 年度总览：总热度底色 + 月份主导色点行 + 日期格 Top3 微色点；单来源切片；跟随时间窗口淡化
// 按月放大：替换式 500px 滚动，固定席位 1 / 2×2 / 3×3 / 更多+N 子格矩阵，4 档强度默认按 Tokens
// 来源矩阵：来源行 × 日期列紧凑热力矩阵；区间汇总：≤16 天堆叠柱，>16 天多折线（图例可显隐）

import { ref, computed, inject, watch, onMounted } from 'vue';
import { NButton, NDatePicker } from 'naive-ui';
import { molensApi, fmtTokens, fmtCost, type SummaryView, type DimAggregateView } from '../api.ts';
import { MIN_YEAR, MAX_YEAR, MIN_DATE, useUsageFilter } from '../composables/useUsageFilter.ts';
import {
  sourceColorVar, sourceBadge, ensureColorSlots, intensityOpacity, intensityTextVar, OTHER_SLOT,
} from '../../../core/source-colors.ts';
import { sourceLabel } from '../../../core/source-labels.ts';
import { costText, costValueOf, dominantCurrency, type CostCurrencyChoice } from '../cost.ts';

const props = defineProps<{
  year: number;
  /** 月视图 / 来源矩阵当前查看的月（1–12），由父层唯一持有；切年时保留。 */
  month: number;
  firstEventDay?: string | null;
  source?: string;
  winFrom?: string | null;
  winTo?: string | null;
}>();
const emit = defineEmits<{
  (e: 'update:year', year: number): void;
  (e: 'select-day', day: string): void;
  (e: 'update:month', year: number, month: number): void;
  (e: 'select-range', from: string, to: string): void;
  /** 只切换日历查看的月份（「N 次」按钮），不改主筛选；要按该月筛选请用年月控件，或选中区间后点「应用到主筛选」。 */
  (e: 'zoom-month', month: number): void;
}>();
const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;

const SOURCE_ORDER = ['workbuddy', 'codearts', 'minimax', 'qwen', 'lingxi', 'claude', 'atomcode', 'codex'];
const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

const yearSummary = ref<SummaryView | null>(null);
const loading = ref(false);
const view = ref<'year' | 'month' | 'matrix'>('year');
const selectedRange = ref<[string, string] | null>(null);
const barMetric = ref<'tokens' | 'calls' | 'cost'>('tokens');
const hoverIdx = ref<number | null>(null);
const hiddenLines = ref<Set<string>>(new Set());
const hoverTip = ref<{ x: number; y: number; title: string; rows: Array<{ color: string; badge: string; label: string; calls: number; tokens: number }> } | null>(null);

const slots = computed(() => f.settings.value?.colorSlots ?? {});
const colorOf = (id: string) => sourceColorVar(id, slots.value);
const badgeOf = (id: string) => sourceBadge(id);
const calendarMetric = computed(() => f.settings.value?.calendarIntensityMetric ?? 'tokens');
const costChoice = computed<CostCurrencyChoice>(() => f.settings.value?.costCurrency ?? 'all');
/** 图表纵轴/柱高用的成本数：选定币种优先；「分币种并列」时取金额最大的主币种（不同币种绝不相加）。 */
function costNumber(byCurrency: Record<string, number> | undefined): number {
  const picked = costValueOf(byCurrency, costChoice.value);
  if (picked !== null) return picked;
  const dom = dominantCurrency(byCurrency);
  return dom && byCurrency ? (byCurrency[dom] ?? 0) : 0;
}
const followWindow = computed(() => f.settings.value?.calendarFollowWindow === true);

function sourceSlotOf(id: string): number {
  const v = slots.value[id];
  if (typeof v === 'number' && v >= 1 && v <= 8) return v;
  const idx = SOURCE_ORDER.indexOf(id);
  return idx >= 0 ? idx + 1 : OTHER_SLOT;
}

/** 计量口径：兼容两种行形状——按日聚合（tokensIn/tokensOut）与按来源聚合（tokens 合计）。
 *  成本按用户选择的币种取数（多币种绝不合并；分币种并列时取主币种）。 */
const metricOfRow = (r: { calls: number; tokens?: number; tokensIn?: number; tokensOut?: number; costTotal?: number; costByCurrency?: Record<string, number> }) =>
  calendarMetric.value === 'tokens' ? (r.tokens ?? ((r.tokensIn ?? 0) + (r.tokensOut ?? 0)))
    : calendarMetric.value === 'cost' ? (r.costByCurrency ? costNumber(r.costByCurrency) : (r.costTotal ?? 0)) : r.calls;

const metricOfDay = (d: DimAggregateView) => metricOfRow(d);

async function loadYear(): Promise<void> {
  loading.value = true;
  const from = props.year === MIN_YEAR ? MIN_DATE : `${props.year}-01-01`;
  const to = props.year === MAX_YEAR ? dayKey(props.year, new Date().getMonth() + 1, new Date().getDate()) : `${props.year}-12-31`;
  try {
    const s = await molensApi.summary({ from, to, fillDays: true, source: props.source || undefined, breakdownBySource: true });
    yearSummary.value = s;
    const next = ensureColorSlots((s.bySource ?? []).map(d => d.key), slots.value);
    if (JSON.stringify(next) !== JSON.stringify(slots.value)) {
      const saved = await molensApi.settingsSave({ colorSlots: next });
      if (f.settings.value) Object.assign(f.settings.value, saved);
    }
  } catch { yearSummary.value = null; }
  finally { loading.value = false; }
}
onMounted(loadYear);
watch(() => [props.year, props.source], loadYear);
// 换年/换月后旧的日期区间不再属于当前视图：清掉，避免区间汇总显示另一段时间的 0 次空图。
watch(() => [props.year, props.month], () => { selectedRange.value = null; });

const dayMap = computed(() => {
  const map = new Map<string, DimAggregateView>();
  for (const d of yearSummary.value?.byDay ?? []) map.set(d.key, d);
  return map;
});
// 年度总览的格子热度与月视图同口径（tokens / calls / cost 跟随「强度按…」设置）
const maxMetric = computed(() => Math.max(1, ...(yearSummary.value?.byDay.map(d => metricOfDay(d)) ?? [1])));
function level(value: number): number {
  if (!value) return 0;
  const ratio = value / maxMetric.value;
  return ratio > 0.66 ? 3 : ratio > 0.33 ? 2 : 1;
}

interface MonthCell { day: string; calls: number; tokens: number; metric: number; bySource: Array<{ key: string; calls: number; tokens: number; costTotal: number }> }
interface MonthBlock { month: number; label: string; total: number; cells: Array<MonthCell | null> }

const months = computed<MonthBlock[]>(() => {
  const blocks: MonthBlock[] = [];
  for (let m = 1; m <= 12; m++) {
    if (props.year === MIN_YEAR && m < 11) continue;
    if (props.year === MAX_YEAR && m > new Date().getMonth() + 1) continue;
    const daysInMonth = new Date(props.year, m, 0).getDate();
    const firstDow = (new Date(props.year, m - 1, 1).getDay() + 6) % 7;
    const cells: Array<MonthCell | null> = [];
    for (let i = 0; i < firstDow; i++) cells.push(null);
    let total = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const key = dayKey(props.year, m, d);
      const row = dayMap.value.get(key);
      const calls = row?.calls ?? 0;
      total += calls;
      cells.push({ day: key, calls, tokens: (row?.tokensIn ?? 0) + (row?.tokensOut ?? 0), metric: row ? metricOfDay(row) : 0,
        bySource: (row?.bySource ?? []).map(s => ({ key: s.key, calls: s.calls,
          tokens: s.tokensIn + s.tokensOut, costTotal: costNumber(s.costByCurrency) })) });
    }
    blocks.push({ month: m, label: `${props.year}-${pad(m)}`, total, cells });
  }
  return blocks;
});
const gridSlots = computed(() => {
  const list: Array<MonthBlock | null> = [...months.value];
  while (list.length % 12 !== 0) list.push(null);
  return list;
});
const zoomData = computed(() => months.value.find(m => m.month === props.month) ?? null);

/** 固定席位排序：槽位 1 永远在左上，未用席位留空。 */
function sourcesOfDay(day: string) {
  const row = dayMap.value.get(day);
  if (!row?.bySource?.length) return [];
  return row.bySource.map(s => ({
    key: s.key, calls: s.calls, tokens: s.tokensIn + s.tokensOut, costTotal: costNumber(s.costByCurrency),
    color: colorOf(s.key), badge: badgeOf(s.key), slot: sourceSlotOf(s.key),
  })).sort((a, b) => a.slot - b.slot);
}
function topSourcesOfDay(day: string, n: number) {
  return [...sourcesOfDay(day)].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls).slice(0, n);
}
function monthTopSources(month: number, n: number) {
  const prefix = `${props.year}-${pad(month)}`;
  const map = new Map<string, { key: string; calls: number; tokens: number }>();
  for (const d of yearSummary.value?.byDay ?? []) {
    if (!d.key.startsWith(prefix)) continue;
    for (const s of d.bySource ?? []) {
      const cur = map.get(s.key) ?? { key: s.key, calls: 0, tokens: 0 };
      cur.calls += s.calls; cur.tokens += s.tokensIn + s.tokensOut; map.set(s.key, cur);
    }
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens).slice(0, n)
    .map(s => ({ ...s, color: colorOf(s.key), badge: badgeOf(s.key) }));
}
const legendSources = computed(() => props.year && Object.keys(slots.value).length
  ? Object.entries(slots.value).sort((a, b) => Number(a[1]) - Number(b[1])).map(([key, slot]) => ({ key, slot, color: colorOf(key), badge: badgeOf(key) }))
  : SOURCE_ORDER.slice(0, 8).map((key, i) => ({ key, slot: i + 1, color: colorOf(key), badge: badgeOf(key) })));

function inWindow(day: string): boolean {
  if (!followWindow.value) return true;
  // 窗口边界可能带时分秒（如 2026-12-29T00:00:00 / 10:45:03）；日历按自然日比较，统一截到日期位
  const from = props.winFrom?.slice(0, 10);
  const to = props.winTo?.slice(0, 10);
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}
function cellBgBySource(day: string): Record<string, string> {
  const src = sourcesOfDay(day);
  const max = Math.max(1, ...src.map(s => metricOfRow(s)));
  const top = [...src].sort((a, b) => metricOfRow(b) - metricOfRow(a))[0];
  return top ? { background: top.color, opacity: String(intensityOpacity(metricOfRow(top), max)) } : {};
}
function setCalendarMetric(m: 'tokens' | 'calls' | 'cost'): void {
  void molensApi.settingsSave({ calendarIntensityMetric: m }).then(saved => {
    if (f.settings.value) Object.assign(f.settings.value, saved);
  });
}

/** 固定席位子格矩阵：1 / 2×2 / 3×3 / 更多+N。 */
interface SubCell { key: string; badge: string; calls: number; tokens: number; costTotal: number; color: string; opacity: number; text: string }
function dayMatrix(day: string): { cells: SubCell[]; isSingle: boolean; isQuad: boolean } {
  const src = sourcesOfDay(day);
  const val = (x: { calls: number; tokens: number; costTotal: number }) =>
    calendarMetric.value === 'tokens' ? x.tokens : calendarMetric.value === 'cost' ? x.costTotal : x.calls;
  const maxVal = Math.max(1, ...src.map(val));
  const cells: SubCell[] = src.slice(0, 8).map(x => {
    const op = intensityOpacity(val(x), maxVal);
    return { ...x, opacity: op, text: intensityTextVar(op) };
  });
  const rest = src.slice(8);
  if (rest.length) cells.push({ key: '__more__', badge: `+${rest.length}`,
    calls: rest.reduce((s, x) => s + x.calls, 0), tokens: rest.reduce((s, x) => s + x.tokens, 0),
    costTotal: rest.reduce((s, x) => s + x.costTotal, 0), color: 'var(--secondary)', opacity: 1, text: 'var(--foreground)' });
  return { cells: cells.slice(0, 9), isSingle: src.length <= 1, isQuad: src.length > 1 && src.length <= 4 };
}

function showTip(event: MouseEvent, day: string, metric: 'tokens' | 'calls' | 'cost' = calendarMetric.value): void {
  const row = dayMap.value.get(day);
  if (!row) return;
  const total = metric === 'calls' ? `${row.calls} 次`
    : metric === 'cost' ? costText(row.costByCurrency, costChoice.value)
      : `${fmtTokens(row.tokensIn + row.tokensOut)} Tokens`;
  hoverTip.value = {
    x: Math.min(event.clientX + 14, window.innerWidth - 270),
    y: Math.min(event.clientY + 14, window.innerHeight - 240),
    title: `${day} · ${total}`,
    rows: [...sourcesOfDay(day)].sort((a, b) => b.tokens - a.tokens).map(s => ({
      color: s.color, badge: s.badge, label: sourceLabel(s.key), calls: s.calls, tokens: s.tokens,
    })),
  };
}
function hideTip(): void { hoverTip.value = null; }
function onDayClick(day: string, event: MouseEvent): void {
  if (event.shiftKey && selectedRange.value) {
    const [a] = selectedRange.value;
    selectedRange.value = [a < day ? a : day, a < day ? day : a];
  } else selectedRange.value = [day, day];
}

const rangeRows = computed(() => {
  if (!selectedRange.value || !yearSummary.value) return [];
  const [from, to] = selectedRange.value;
  // 不再静默截断 90 天：区间汇总与图表覆盖同一批日期（超过 90 天走折线图）
  return yearSummary.value.byDay.filter(d => d.key >= from && d.key <= to)
    .map(d => ({ key: d.key, calls: d.calls, tokens: d.tokensIn + d.tokensOut, cost: costNumber(d.costByCurrency),
      bySource: d.bySource ?? [] }));
});
const useLineChart = computed(() => rangeRows.value.length > 16);
/** 来源 ≤5 且 2~16 天：按「日期 × 来源」分组柱，每个 agent 一根独立色柱。 */
const useGroupedBars = computed(() =>
  rangeRows.value.length >= 2 && rangeRows.value.length <= 16
  && rangeSources.value.length > 0 && rangeSources.value.length <= 5);
const groupedSources = computed(() => rangeSources.value.filter(s => s.key !== '__other__'));
function sourceValueOf(d: { bySource: Array<{ key: string; calls: number; tokensIn: number; tokensOut: number; costTotal: number }> }, key: string): number {
  const s = d.bySource.find(x => x.key === key);
  return s ? metricOfSource(s) : 0;
}
const barMetricValue = (r: { tokens: number; calls: number; cost: number }) =>
  barMetric.value === 'tokens' ? r.tokens : barMetric.value === 'cost' ? r.cost : r.calls;
const maxRangeValue = computed(() => Math.max(1, ...rangeRows.value.map(barMetricValue)));
const metricOfSource = (s: { calls: number; tokensIn: number; tokensOut: number; costTotal: number }) =>
  barMetric.value === 'tokens' ? s.tokensIn + s.tokensOut : barMetric.value === 'cost' ? s.costTotal : s.calls;

/** 按固定色板槽位排序的全部来源（最多 8 槽 + 其他），不再截断 Top3。 */
function segmentsOf(bySource: Array<{ key: string; calls: number; tokensIn: number; tokensOut: number; costTotal: number }>, fallbackTotal = 0) {
  if (!bySource.length) {
    return fallbackTotal > 0 ? [{ key: '__other__', label: '其他', color: colorOf('__other__'), value: fallbackTotal }] : [];
  }
  const ordered = [...bySource].sort((a, b) => sourceSlotOf(a.key) - sourceSlotOf(b.key));
  const main = ordered.slice(0, OTHER_SLOT - 1);
  const rest = ordered.slice(OTHER_SLOT - 1);
  const list = rest.length
    ? [...main, { key: '__other__', calls: rest.reduce((s, x) => s + x.calls, 0),
      tokensIn: rest.reduce((s, x) => s + x.tokensIn, 0), tokensOut: rest.reduce((s, x) => s + x.tokensOut, 0),
      costTotal: rest.reduce((s, x) => s + x.costTotal, 0) }]
    : main;
  return list.map(s => ({ key: s.key, label: sourceLabel(s.key), color: colorOf(s.key), value: metricOfSource(s) }))
    .filter(s => s.value > 0);
}
function stackSegments(d: { tokens: number; calls: number; cost: number; bySource: Array<{ key: string; calls: number; tokensIn: number; tokensOut: number; costTotal: number }> }) {
  return segmentsOf(d.bySource, barMetricValue(d));
}
/** 区间内全部来源汇总（按固定槽位排序），驱动色点、单日占比条与折线图例。 */
const rangeSources = computed(() => {
  const map = new Map<string, { key: string; tokens: number; calls: number; cost: number }>();
  for (const r of rangeRows.value) for (const s of r.bySource) {
    const cur = map.get(s.key) ?? { key: s.key, tokens: 0, calls: 0, cost: 0 };
    cur.tokens += s.tokensIn + s.tokensOut; cur.calls += s.calls; cur.cost += costNumber(s.costByCurrency); map.set(s.key, cur);
  }
  const list = [...map.values()].sort((a, b) => sourceSlotOf(a.key) - sourceSlotOf(b.key))
    .map(s => ({ ...s, value: metricOfSource({ calls: s.calls, tokensIn: s.tokens, tokensOut: 0, costTotal: s.cost }),
      color: colorOf(s.key), badge: badgeOf(s.key), label: sourceLabel(s.key) }));
  const total = list.reduce((a, s) => a + s.value, 0) || 1;
  return list.map(s => ({ ...s, share: s.value / total }));
});
const rangeSummary = computed(() => {
  if (!selectedRange.value || !yearSummary.value) return null;
  const [from, to] = selectedRange.value;
  const rows = yearSummary.value.byDay.filter(d => d.key >= from && d.key <= to);
  const costByCurrency: Record<string, number> = {};
  for (const r of rows) for (const [cur, v] of Object.entries(r.costByCurrency ?? {})) costByCurrency[cur] = (costByCurrency[cur] ?? 0) + v;
  return { from, to, days: rows.length, calls: rows.reduce((s, r) => s + r.calls, 0),
    tokens: rows.reduce((s, r) => s + r.tokensIn + r.tokensOut, 0),
    costByCurrency, cache: rows.reduce((s, r) => s + r.cacheTokens, 0) };
});
const lineX = (i: number) => rangeRows.value.length <= 1 ? 500 : 20 + (i / (rangeRows.value.length - 1)) * 960;
const axisLabels = computed(() => {
  const rows = rangeRows.value;
  if (rows.length <= 8) return rows;
  const step = Math.ceil((rows.length - 1) / 7);
  const out = [];
  for (let i = 0; i < rows.length; i += step) out.push(rows[i]);
  if (out[out.length - 1] !== rows[rows.length - 1]) out.push(rows[rows.length - 1]);
  return out;
});
const lineSeries = computed(() => {
  const keys = new Set(rangeSources.value.filter(s => s.key !== '__other__').map(s => s.key));
  const list = rangeSources.value.length
    ? [...rangeSources.value.map(s => ({ key: s.key, label: s.label, color: s.color, badge: s.badge })),
      ...(keys.size <= OTHER_SLOT - 1 ? [] : [{ key: '__other__', label: '其他', color: colorOf('__other__'), badge: 'O' }])]
    : [{ key: '__other__', label: '其他', color: colorOf('__other__'), badge: 'O' }];
  return list.map(s => ({
    ...s,
    values: rangeRows.value.map(r => r.bySource.length
      ? r.bySource.filter(x => s.key === '__other__' ? !keys.has(x.key) : x.key === s.key)
        .reduce((sum, x) => sum + metricOfSource(x), 0)
      : (s.key === '__other__' ? barMetricValue(r) : 0)),
  }));
});
const visibleSeries = computed(() => lineSeries.value.filter(s => !hiddenLines.value.has(s.key)));
/** Y 轴刻度（2026-12-27）：上限取「整数档」（1/2/5×10^k），刻度值与左侧标签、网格线一一对应。
 *  例：峰值 199M Tokens → 刻度 0 / 100M / 200M；调用 145 次 → 0 / 100 / 200。 */
const yScale = computed(() => {
  const max = Math.max(1, maxRangeValue.value);
  const raw = max / 2;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push(Number(v.toFixed(6)));
  return { top, ticks };
});
/** Y 值 → SVG 纵坐标（0 在底部 150，刻度上限在 18）。 */
const lineYValue = (v: number) => 150 - (v / yScale.value.top) * 132;
/** 左侧刻度文字（跟随当前指标口径）。Tokens 去多余小数（1.00M → 1M、5.0k → 5k）。 */
function yTickLabel(v: number): string {
  if (v === 0) return '0';
  if (barMetric.value === 'tokens') return fmtTokens(v).replace(/(\.\d*?)0+(?=[A-Za-z]|$)/, '$1').replace(/\.(?=[A-Za-z]|$)/, '');
  if (barMetric.value === 'cost') return fmtCost(v);
  return String(Math.round(v));
}
function seriesPoints(s: { values: number[] }): string {
  return s.values.map((v, i) => `${lineX(i).toFixed(1)},${lineYValue(v).toFixed(1)}`).join(' ');
}
function toggleLine(key: string): void {
  const next = new Set(hiddenLines.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  hiddenLines.value = next;
}

/** P2 来源×日期矩阵（当前月份）。 */
const matrixRows = computed(() => {
  const data = months.value.find(m => m.month === props.month);
  if (!data) return [];
  const keys = new Set<string>();
  for (const c of data.cells) for (const s of c?.bySource ?? []) keys.add(s.key);
  const ordered = [...keys].sort((a, b) => sourceSlotOf(a) - sourceSlotOf(b));
  return ordered.map(k => {
    const vals = data.cells.map(c => {
      const s = c?.bySource.find(x => x.key === k);
      return s ? (calendarMetric.value === 'tokens' ? s.tokens : calendarMetric.value === 'cost' ? s.costTotal : s.calls) : 0;
    });
    const max = Math.max(1, ...vals);
    return {
      key: k, label: sourceLabel(k), color: colorOf(k), badge: badgeOf(k),
      cells: data.cells.map((c, i) => ({ day: c?.day ?? '', val: vals[i],
        opacity: vals[i] > 0 ? intensityOpacity(vals[i], max) : 0,
        calls: c?.bySource.find(x => x.key === k)?.calls ?? 0,
        tokens: c?.bySource.find(x => x.key === k)?.tokens ?? 0 })),
    };
  });
});

const monthValue = computed(() => new Date(props.year, props.month - 1, 1).getTime());
const yearValue = computed(() => new Date(props.year, 0, 1).getTime());
/** 年份范围：账本覆盖区间（MIN_YEAR–今年）。naive-ui 的 month/year 面板默认 yearRange 是 [1901, 2100]，
 *  年份列表是虚拟滚动 ⇒ 不限制的话 2026 下面还会滚出 2027~2100（用户反馈「12 月之后还有一堆滚动条」）。
 *  注意 naive-ui 的 yearArray 用 `range[1] - range[0]` 做循环次数（上界不含）⇒ 上界要 +1 才包含今年。 */
const yearRange = computed<[number, number]>(() => [MIN_YEAR, MAX_YEAR + 1]);
/** 年份控件只允许账本覆盖范围（2022–今年），避免选到必然空的远古/未来年份。 */
function yearDisabled(ts: number): boolean {
  const y = new Date(ts).getFullYear();
  return y < MIN_YEAR || y > MAX_YEAR;
}
/** 月份控件：早于账本起点、晚于本月置灰；其余月份可选，没数据就是空态。 */
function monthDisabled(ts: number): boolean {
  const d = new Date(ts);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return last < new Date(`${MIN_DATE}T00:00:00`) || d > new Date();
}
function pickYear(value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const y = new Date(value).getFullYear();
  if (y !== props.year) emit('update:year', y);
}
function pickMonth(value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const d = new Date(value);
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  if (y !== props.year || m !== props.month) emit('update:month', y, m);
}
/** 视图切换只换展示角度，不改查询；带 month 时表示「跳到该月」并查询。 */
function switchView(v: typeof view.value, month?: number): void {
  view.value = v;
  if (v === 'month' && month && month !== props.month) emit('update:month', props.year, month);
}
</script>

<template>
  <section class="section-card heatmap-view">
    <div class="view-head">
      <div>
        <h3 class="seg-title" style="margin: 0">活跃日历 <span class="seg-count">完整自然年 · 多软件分色</span></h3>
        <p class="note heat-hint">
          每格 = 本地自然日（周一~周日），颜色深浅表示当日用量，色点标识当天使用的软件。年度总览不受顶部时间窗口限制、受来源筛选影响；单击选日看汇总、Shift 选区间、点「应用到主筛选」收窄整页。最早可回溯 {{ MIN_DATE }}。
        </p>
      </div>
      <div class="head-actions view-switch">
        <NButton size="tiny" quaternary :type="view === 'year' ? 'primary' : 'default'" @click="switchView('year')">年总览</NButton>
        <NButton size="tiny" quaternary :type="view === 'month' ? 'primary' : 'default'" @click="switchView('month')">按月放大</NButton>
        <NButton size="tiny" quaternary :type="view === 'matrix' ? 'primary' : 'default'" @click="switchView('matrix')">来源矩阵</NButton>
        <NDatePicker type="year" size="small" :value="yearValue" format="yyyy 年"
          :year-range="yearRange" :clearable="false" :is-date-disabled="yearDisabled"
          style="width: 112px" @update:value="pickYear" />
      </div>
    </div>

    <p v-if="!loading && yearSummary && !yearSummary.calls" class="empty-year">
      {{ year }} 年暂无调用记录（当前账本最早为 {{ firstEventDay || '—' }}）
      <NButton v-if="firstEventDay" size="tiny" quaternary @click="emit('update:year', Number(firstEventDay.slice(0, 4)))">
        回到 {{ firstEventDay.slice(0, 4) }} 年
      </NButton>
    </p>

    <!-- 年总览 -->
    <div v-if="view === 'year'" class="month-grid">
      <template v-for="(b, i) in gridSlots" :key="b ? b.label : `empty-${i}`">
        <div v-if="b" class="month-block">
          <div class="month-head">
            <span class="mono">{{ b.label }}</span>
            <NButton size="tiny" quaternary title="点击按月放大（只切换日历视图，不改主筛选）" @click="switchView('month'); emit('zoom-month', b.month)">{{ b.total }} 次</NButton>
          </div>
          <div class="month-dots">
            <span v-for="s in monthTopSources(b.month, 5)" :key="s.key" class="mini-dot"
              :style="{ background: s.color }" :title="`${sourceLabel(s.key)} · ${fmtTokens(s.tokens)}`">{{ s.badge }}</span>
          </div>
          <div class="weekdays"><span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span></div>
          <div class="week-grid">
            <div v-for="(cell, idx) in b.cells" :key="cell?.day ?? `blank-${idx}`"
              :data-day="cell?.day ?? ''"
              class="day-cell" :class="[`lv-${level(cell?.metric ?? 0)}`, cell?.calls ? 'has-data' : '', cell && !inWindow(cell.day) ? 'out-window' : '']"
              :style="cell && props.source && cell.calls ? cellBgBySource(cell.day) : undefined"
              @mousemove="cell && showTip($event, cell.day)" @mouseleave="hideTip"
              @click="cell && onDayClick(cell.day, $event)">
              <div v-if="cell?.calls" class="day-subgrid"
                :class="dayMatrix(cell.day).isSingle ? 'single' : dayMatrix(cell.day).isQuad ? 'quad' : 'nine'">
                <span v-for="sc in dayMatrix(cell.day).cells" :key="sc.key" class="day-sub-cell"
                  :style="{ background: sc.color, opacity: sc.opacity, color: sc.text }">{{ sc.badge }}</span>
              </div>
            </div>
          </div>
        </div>
        <div v-else class="month-block placeholder" aria-hidden="true" />
      </template>
    </div>

    <!-- 按月放大：固定席位子格矩阵 -->
    <div v-else-if="view === 'month'" class="month-detail">
      <div class="detail-toolbar">
        <NDatePicker type="month" size="small" :value="monthValue" format="yyyy-MM" :update-value-on-close="true"
          :year-range="yearRange"
          :clearable="false" :is-date-disabled="monthDisabled" style="width: 122px" @update:value="pickMonth" />
        <span class="note">固定席位 · 强度按{{ calendarMetric === 'tokens' ? 'Tokens' : calendarMetric === 'cost' ? '成本' : '调用' }}（4 档）</span>
        <div class="metric-switch">
          <NButton v-for="m in (['tokens','calls','cost'] as const)" :key="m" size="tiny" quaternary
            :type="calendarMetric === m ? 'primary' : 'default'" @click="setCalendarMetric(m)">{{ m === 'tokens' ? 'Tokens' : m === 'calls' ? '调用' : '成本' }}</NButton>
        </div>
        <div class="legend">
          <span v-for="s in legendSources" :key="s.key" class="mini-dot" :style="{ background: s.color }"
            :title="`${sourceLabel(s.key)}（槽 ${s.slot}）`">{{ s.badge }}</span>
        </div>
      </div>
      <p v-if="!loading && yearSummary && (!zoomData || !zoomData.total)" class="empty-year">
        {{ year }}-{{ pad(month) }} 暂无调用记录
      </p>
      <div class="detail-scroll">
        <div class="zoom-weekdays"><span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span></div>
        <div class="zoom-grid">
          <template v-for="(cell, idx) in zoomData?.cells ?? []" :key="cell?.day ?? `blank-${idx}`">
            <div v-if="!cell" class="zoom-cell blank" />
            <div v-else class="zoom-cell" :class="selectedRange && cell.day >= selectedRange[0] && cell.day <= selectedRange[1] ? 'selected' : ''"
              @mousemove="showTip($event, cell.day)" @mouseleave="hideTip"
              @click="onDayClick(cell.day, $event)">
              <div class="zoom-cell-head"><span class="zoom-day">{{ Number(cell.day.slice(8)) }}</span><span class="note">{{ cell.calls }} 次</span></div>
              <div class="sub-grid" :class="dayMatrix(cell.day).isSingle ? 'single' : dayMatrix(cell.day).isQuad ? 'quad' : 'nine'">
                <div v-for="sc in dayMatrix(cell.day).cells" :key="sc.key" class="sub-cell"
                  :class="{ 'more-cell': sc.key === '__more__' }"
                  :style="{ background: sc.color, opacity: sc.opacity, color: sc.text, borderColor: sc.color }"
                  :title="`${sourceLabel(sc.key)} · ${sc.calls} 次 · ${fmtTokens(sc.tokens)}`">
                  <span>{{ sc.badge }}</span>
                  <small v-if="!dayMatrix(cell.day).isSingle && !dayMatrix(cell.day).isQuad">{{ sc.calls }}</small>
                </div>
              </div>
              <div class="zoom-cell-foot">
                <span v-for="s in topSourcesOfDay(cell.day, 3)" :key="s.key" class="mini-dot" :style="{ background: s.color }">{{ s.badge }}</span>
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 来源×日期矩阵 -->
    <div v-else class="matrix-view">
      <div class="detail-toolbar">
        <NDatePicker type="month" size="small" :value="monthValue" format="yyyy-MM" :update-value-on-close="true"
          :year-range="yearRange"
          :clearable="false" :is-date-disabled="monthDisabled" style="width: 122px" @update:value="pickMonth" />
        <span class="note">来源行 × 日期列 · 强度按{{ calendarMetric === 'tokens' ? 'Tokens' : calendarMetric === 'cost' ? '成本' : '调用' }}</span>
      </div>
      <div class="matrix-scroll">
        <div v-if="!matrixRows.length" class="note" style="padding: 20px">本月暂无已采集来源明细</div>
        <table v-else class="matrix-table">
          <thead><tr><th class="matrix-name">软件</th>
            <th v-for="c in months.find(m => m.month === month)?.cells ?? []" :key="c?.day ?? ''" class="matrix-day">{{ c ? c.day.slice(8) : '' }}</th>
          </tr></thead>
          <tbody>
            <tr v-for="r in matrixRows" :key="r.key">
              <td class="matrix-name"><span class="mini-dot" :style="{ background: r.color }">{{ r.badge }}</span> {{ r.label }}</td>
              <td v-for="(c, i) in r.cells" :key="i" class="matrix-cell"
                :style="c.val ? { background: r.color, opacity: c.opacity } : undefined"
                :title="c.day ? `${c.day} · ${sourceLabel(r.key)} · ${c.calls} 次 · ${fmtTokens(c.tokens)}` : ''" />
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- 区间汇总与自适应图表 -->
    <div v-if="rangeSummary" class="range-summary">
      <div class="range-info">
        <b>{{ rangeSummary.from === rangeSummary.to ? rangeSummary.from : `${rangeSummary.from} ~ ${rangeSummary.to}` }}</b>
        <span>调用 {{ rangeSummary.calls }} · Tokens {{ fmtTokens(rangeSummary.tokens) }} · 缓存 {{ fmtTokens(rangeSummary.cache) }} · 成本 {{ costText(rangeSummary.costByCurrency, costChoice) }}</span>
        <span class="range-top">
          <span v-for="s in rangeSources" :key="s.key" class="mini-dot" :style="{ background: s.color }"
            :title="`${s.label} · ${s.calls} 次 · ${fmtTokens(s.tokens)}`">{{ s.badge }}</span>
        </span>
        <span class="note">按住 Shift 点击另一日可选区间</span>
      </div>
      <div class="head-actions">
        <NButton v-for="m in (['tokens','calls','cost'] as const)" :key="m" size="tiny" quaternary
          :type="barMetric === m ? 'primary' : 'default'" @click="barMetric = m">{{ m === 'tokens' ? 'Tokens' : m === 'calls' ? '调用' : '成本' }}</NButton>
        <NButton size="tiny" type="primary" @click="emit('select-range', rangeSummary.from, rangeSummary.to)">应用到主筛选</NButton>
        <NButton size="tiny" quaternary @click="selectedRange = null">清除</NButton>
      </div>
      <!-- 单日：100% 来源占比条 + 完整来源明细，不再画一根无意义的横柱 -->
      <div v-if="rangeRows.length === 1 && rangeSources.length" class="day-breakdown">
        <div class="share-track">
          <span v-for="s in rangeSources" :key="s.key" class="share-seg"
            :style="{ width: `${s.share * 100}%`, background: s.color }"
            :title="`${s.label} · ${(s.share * 100).toFixed(1)}%`" />
        </div>
        <div class="share-list">
          <div v-for="s in rangeSources" :key="s.key" class="share-row">
            <span class="mini-dot" :style="{ background: s.color }">{{ s.badge }}</span>
            <span class="share-name">{{ s.label }}</span>
            <span class="mono">{{ s.calls }} 次</span>
            <span class="mono">{{ barMetric === 'tokens' ? fmtTokens(s.tokens) : barMetric === 'cost' ? fmtCost(s.cost) : s.calls }}</span>
            <span class="mono share-pct">{{ (s.share * 100).toFixed(1) }}%</span>
          </div>
        </div>
      </div>
      <!-- 来源 ≤5 且 2~16 天：按日期 × 来源分组柱，每个 agent 独立一根 -->
      <div v-else-if="useGroupedBars" class="grouped-bars">
        <div class="grouped-legend">
          <span v-for="s in groupedSources" :key="s.key" class="grouped-legend-item">
            <span class="mini-dot" :style="{ background: s.color }">{{ s.badge }}</span>{{ s.label }}
          </span>
          <span class="note">来源 ≤5 · 按日分组对比每个软件</span>
        </div>
        <div class="grouped-track">
          <div v-for="d in rangeRows" :key="d.key" class="group-day"
            :title="`${d.key} · ${d.calls} 次 · ${fmtTokens(d.tokens)} Tokens`"
            @click="selectedRange = [d.key, d.key]">
            <span class="bar-num">{{ barMetric === 'tokens' ? fmtTokens(d.tokens) : barMetric === 'cost' ? fmtCost(d.cost) : d.calls }}</span>
            <div class="group-cols">
              <div v-for="s in groupedSources" :key="s.key" class="group-col-slot">
                <span class="group-col" :style="{ height: `${(sourceValueOf(d, s.key) / maxRangeValue) * 100}%`, background: s.color }"
                  :title="`${s.label} · ${barMetric === 'tokens' ? fmtTokens(sourceValueOf(d, s.key)) : sourceValueOf(d, s.key)}`" />
              </div>
            </div>
            <span class="bar-label">{{ d.key.slice(5) }}</span>
          </div>
        </div>
      </div>
      <div v-else-if="!useLineChart" class="range-bars">
        <div v-for="d in rangeRows" :key="d.key" class="range-bar-item"
          :title="`${d.key} · ${d.calls} 次 · ${fmtTokens(d.tokens)} Tokens`"
          @click="selectedRange = [d.key, d.key]">
          <span class="bar-num">{{ barMetric === 'tokens' ? fmtTokens(d.tokens) : barMetric === 'cost' ? fmtCost(d.cost) : d.calls }}</span>
          <span class="bar-track">
            <span class="bar-stack" :style="{ height: `${(barMetricValue(d) / maxRangeValue) * 100}%` }">
              <span v-for="s in stackSegments(d)" :key="s.key" class="bar-fill"
                :style="{ height: `${(s.value / Math.max(1, barMetricValue(d))) * 100}%`, background: s.color }" />
            </span>
          </span>
          <span class="bar-label">{{ d.key.slice(5) }}</span>
        </div>
      </div>
      <div v-else class="range-line" @mouseleave="hoverIdx = null; hideTip()">
        <div class="line-legend">
          <button v-for="s in lineSeries" :key="s.key" class="line-legend-item" :class="{ off: hiddenLines.has(s.key) }"
            @click="toggleLine(s.key)"><span class="mini-dot" :style="{ background: s.color }">{{ s.badge }}</span>{{ s.label }}</button>
          <span class="note">超过 16 天自动折线 · 点击图例显隐 · 悬浮看当日</span>
        </div>
        <div class="line-plot">
          <!-- 左侧纵轴刻度：与 SVG 网格线同一套坐标（lineYValue 换算成百分比），一一对齐 -->
          <div class="line-yaxis">
            <span v-for="v in yScale.ticks" :key="`y-${v}`" class="y-tick"
              :style="{ top: `${(lineYValue(v) / 160) * 100}%` }">{{ yTickLabel(v) }}</span>
          </div>
          <svg viewBox="0 0 1000 160" class="line-svg">
            <line v-for="v in yScale.ticks" :key="`grid-${v}`" x1="0" :y1="lineYValue(v)" x2="1000" :y2="lineYValue(v)" class="line-grid" />
            <polyline v-for="s in visibleSeries" :key="s.key" :points="seriesPoints(s)" class="line-path"
              :style="{ stroke: s.color }" fill="none" vector-effect="non-scaling-stroke" />
            <template v-for="s in visibleSeries" :key="`dots-${s.key}`">
              <circle v-for="(v, i) in s.values" :key="`${s.key}-${i}`"
                :cx="lineX(i)" :cy="lineYValue(v)" r="3.5"
                class="line-dot" :class="{ active: hoverIdx === i }" :style="{ stroke: s.color, fill: s.color }"
                vector-effect="non-scaling-stroke"
                @mouseenter="hoverIdx = i" @mousemove="showTip($event, rangeRows[i].key, barMetric)" @mouseleave="hideTip"
                @click="selectedRange = [rangeRows[i].key, rangeRows[i].key]" />
            </template>
          </svg>
          <div class="line-axis" style="grid-column: 2"><span v-for="d in axisLabels" :key="d.key" @click="selectedRange = [d.key, d.key]">{{ d.key.slice(5) }}</span></div>
        </div>
      </div>
    </div>

    <div v-if="hoverTip" class="calendar-tip" :style="{ left: `${hoverTip.x}px`, top: `${hoverTip.y}px` }">
      <div class="tip-head">{{ hoverTip.title }}</div>
      <div v-for="r in hoverTip.rows" :key="r.label" class="tip-row">
        <span class="mini-dot" :style="{ background: r.color }">{{ r.badge }}</span>
        <span>{{ r.label }}</span><b class="mono">{{ r.calls }} 次 · {{ fmtTokens(r.tokens) }}</b>
      </div>
    </div>
  </section>
</template>

<style>
.heatmap-view .year-label { font-size: 13px; min-width: 56px; text-align: center; }
.heatmap-view .heat-hint { font-size: 11px; margin: 4px 0 12px; }
.heatmap-view .view-switch { gap: 4px; flex-wrap: wrap; }
.heatmap-view .empty-year { font-size: 12px; color: var(--muted); margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
/* 列数用 CSS 容器查询同步响应，避免 ResizeObserver 异步滞后导致列数与容器宽度错位 */
.heatmap-view { container-type: inline-size; }
.heatmap-view .month-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
@container (min-width: 1080px) { .heatmap-view .month-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@container (min-width: 1500px) { .heatmap-view .month-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); } }
.heatmap-view .day-cell { width: 100%; aspect-ratio: 1 / 1; height: auto; border-radius: 3px; border: 1px solid var(--line); position: relative; }
.heatmap-view .day-subgrid { width: 100%; height: 100%; display: none; gap: 1px; padding: 1px; }
.heatmap-view .day-subgrid.nine { grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr); }
.heatmap-view .day-subgrid.quad { grid-template-columns: repeat(2, 1fr); grid-template-rows: repeat(2, 1fr); }
.heatmap-view .day-subgrid.single { grid-template-columns: 1fr; }
/* 每日模型微色点：容器够宽（4 列及以上）就把日格改成 40px 横条并显示子格。
   4 列时每月块约 265px、日格约 38px，3×3 微色点（~12px/个）放得下；
   3 列（容器 <1080px）时日格只有 ~20px，确实放不下，仍只显示热力底色。 */
@container (min-width: 1080px) {
  .heatmap-view .day-cell.has-data { aspect-ratio: auto; height: 40px; display: flex; align-items: center; justify-content: center; }
  .heatmap-view .day-subgrid { display: grid; }
}
.heatmap-view .day-sub-cell { border-radius: 1px; display: flex; align-items: center; justify-content: center;
  font-size: 8px; font-weight: 600; overflow: hidden; }
.heatmap-view .month-block { border: 1px solid var(--border-soft); border-radius: 10px; padding: 8px 10px; background: var(--panel); min-width: 0; }
.heatmap-view .month-block.placeholder { visibility: hidden; }
.heatmap-view .month-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; font-size: 11px; }
.heatmap-view .month-dots { display: flex; gap: 3px; align-items: center; min-height: 16px; margin-bottom: 5px; }
.heatmap-view .weekdays, .heatmap-view .zoom-weekdays { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; font-size: 10px; color: var(--muted); text-align: center; margin-bottom: 3px; }
.heatmap-view .week-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; }
.heatmap-view .day-cell.has-data { cursor: pointer; }
.heatmap-view .day-cell.out-window { opacity: .22; }
.heatmap-view .lv-0 { background: var(--primary-weak); border-color: var(--line); }
.heatmap-view .lv-1 { background: var(--primary); opacity: .55; }
.heatmap-view .lv-2 { background: var(--primary); opacity: .78; }
.heatmap-view .lv-3 { background: var(--primary); opacity: 1; }
.heatmap-view .mini-dot { display: inline-flex; align-items: center; justify-content: center; width: 13px; height: 13px;
  border-radius: 3px; font-size: 9px; font-weight: 600; color: var(--card-foreground); flex-shrink: 0; }
.heatmap-view .month-detail, .heatmap-view .matrix-view { border: 1px solid var(--border-soft); border-radius: 10px; padding: 12px 14px; background: var(--panel); }
.heatmap-view .detail-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.heatmap-view .metric-switch { display: flex; gap: 2px; }
.heatmap-view .legend { display: flex; gap: 3px; margin-left: auto; }
.heatmap-view .detail-scroll { height: auto; overflow: visible; }
.heatmap-view .zoom-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; width: 100%; }
.heatmap-view .zoom-cell { min-height: 144px; border: 1px solid var(--line); border-radius: 8px; padding: 6px;
  display: flex; flex-direction: column; gap: 4px; cursor: pointer; background: var(--panel2); }
.heatmap-view .zoom-cell.blank { background: transparent; border-color: transparent; cursor: default; }
.heatmap-view .zoom-cell.selected { border-color: var(--primary); box-shadow: inset 0 0 0 1px var(--primary); }
.heatmap-view .zoom-cell-head { display: flex; justify-content: space-between; align-items: center; font-size: 11px; }
.heatmap-view .zoom-day { font-weight: 600; color: var(--ink); }
.heatmap-view .sub-grid { flex: 1; display: grid; gap: 3px; min-height: 0; }
.heatmap-view .sub-grid.nine { grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr); }
.heatmap-view .sub-grid.quad { grid-template-columns: repeat(2, 1fr); grid-template-rows: repeat(2, 1fr); }
.heatmap-view .sub-grid.single { grid-template-columns: 1fr; }
.heatmap-view .sub-cell { border-radius: 4px; border: 1px solid; display: flex; flex-direction: column; align-items: center; justify-content: center;
  font-size: 11px; font-weight: 600; overflow: hidden; }
.heatmap-view .sub-cell small { font-size: 9px; font-weight: 400; }
.heatmap-view .sub-cell.more-cell { border: 1px dashed var(--border); }
.heatmap-view .zoom-cell-foot { display: flex; gap: 3px; min-height: 13px; }
.heatmap-view .matrix-scroll { max-height: 440px; overflow: auto; }
/* 表格宽度用 auto（不铺满）：日期列是 22px 固定宽，width:100% 会把空白全摊进列间，最大化时特别宽 */
.heatmap-view .matrix-table { border-collapse: collapse; font-size: 11px; width: auto; }
.heatmap-view .matrix-table th, .heatmap-view .matrix-table td { border: 1px solid var(--border-soft); padding: 2px; }
/* 左侧「软件」列固定：固定宽度 + sticky（否则文字长短会让列宽跳动，sticky 也会抖） */
.heatmap-view .matrix-name { position: sticky; left: 0; background: var(--panel2); white-space: nowrap; padding-right: 8px; z-index: 2;
  min-width: 132px; max-width: 132px; overflow: hidden; text-overflow: ellipsis; }
.heatmap-view .matrix-table thead .matrix-name { z-index: 3; }
.heatmap-view .matrix-day { width: 22px; text-align: center; color: var(--muted); }
.heatmap-view .matrix-cell { width: 22px; height: 18px; }
.heatmap-view .range-summary { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; padding: 10px 12px;
  border-radius: 10px; border: 1px solid var(--primary); background: var(--primary-weak); font-size: 12px; }
.heatmap-view .range-info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.heatmap-view .range-top { display: inline-flex; gap: 3px; }
.heatmap-view .day-breakdown { width: 100%; padding-top: 8px; border-top: 1px solid var(--border-soft); display: flex; flex-direction: column; gap: 8px; }
.heatmap-view .share-track { width: 100%; height: 22px; display: flex; border-radius: 5px; overflow: hidden; background: var(--panel); }
.heatmap-view .share-seg { height: 100%; min-width: 2px; }
.heatmap-view .share-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 4px 12px; }
.heatmap-view .share-row { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--ink); }
.heatmap-view .share-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.heatmap-view .share-pct { color: var(--muted); min-width: 44px; text-align: right; }
.heatmap-view .grouped-bars { width: 100%; padding-top: 8px; border-top: 1px solid var(--border-soft); }
.heatmap-view .grouped-legend { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.heatmap-view .grouped-legend-item { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--ink); }
.heatmap-view .grouped-track { width: 100%; display: flex; align-items: flex-end; gap: 4px; }
.heatmap-view .group-day { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer; }
.heatmap-view .group-cols { width: 100%; height: 72px; display: flex; align-items: flex-end; gap: 1px; background: var(--panel); border-radius: 4px; padding: 0 2px; }
.heatmap-view .group-col-slot { flex: 1 1 0; height: 100%; display: flex; align-items: flex-end; justify-content: center; }
.heatmap-view .group-col { width: 100%; min-height: 0; border-radius: 2px 2px 0 0; }
.heatmap-view .range-bars { width: 100%; display: flex; align-items: flex-end; gap: 3px; padding-top: 8px; border-top: 1px solid var(--border-soft); }
.heatmap-view .range-bar-item { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer; }
.heatmap-view .bar-num { font-size: 10px; color: var(--muted-foreground); white-space: nowrap; }
.heatmap-view .bar-track { width: 100%; height: 72px; display: flex; flex-direction: column; justify-content: flex-end; background: var(--panel); border-radius: 4px; overflow: hidden; }
.heatmap-view .bar-stack { width: 100%; display: flex; flex-direction: column; justify-content: flex-end; }
.heatmap-view .bar-fill { width: 100%; display: block; }
.heatmap-view .bar-label { font-size: 10px; color: var(--muted-foreground); }
.heatmap-view .range-line { width: 100%; padding-top: 12px; border-top: 1px solid var(--border-soft); }
.heatmap-view .line-legend { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
.heatmap-view .line-legend-item { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent;
  color: var(--ink); font-size: 11px; cursor: pointer; padding: 2px 4px; border-radius: 4px; }
.heatmap-view .line-legend-item.off { opacity: .35; }
/* 折线图：左侧纵轴刻度 + 绘图区（网格线与刻度共用 lineYValue，百分比对齐） */
.heatmap-view .line-plot { display: grid; grid-template-columns: 58px minmax(0, 1fr); align-items: stretch; }
.heatmap-view .line-yaxis { position: relative; }
.heatmap-view .y-tick { position: absolute; right: 8px; transform: translateY(-50%);
  font-size: 10px; color: var(--muted-foreground); white-space: nowrap; }
.heatmap-view .line-svg { width: 100%; height: auto; display: block; background: var(--panel); border-radius: 6px; }
.heatmap-view .line-grid { stroke: var(--line); stroke-width: 1; stroke-dasharray: 3 4; vector-effect: non-scaling-stroke; }
.heatmap-view .line-path { stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round; }
.heatmap-view .line-dot { fill: var(--panel); stroke: var(--primary); stroke-width: 1.5; cursor: pointer; }
.heatmap-view .line-dot.active { fill: var(--primary); }
.heatmap-view .line-axis { display: flex; justify-content: space-between; font-size: 10px; color: var(--muted-foreground); margin-top: 3px; }
.heatmap-view .line-axis span { cursor: pointer; }
.heatmap-view .calendar-tip { position: fixed; z-index: 60; min-width: 210px; max-width: 280px; padding: 8px 10px;
  border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); font-size: 11px; pointer-events: none; }
.heatmap-view .tip-head { font-weight: 600; color: var(--primary); border-bottom: 1px solid var(--line); padding-bottom: 5px; margin-bottom: 5px; }
.heatmap-view .tip-row { display: flex; align-items: center; gap: 6px; margin: 3px 0; }
.heatmap-view .tip-row b { margin-left: auto; font-weight: 500; }
</style>
