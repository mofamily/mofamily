<script setup lang="ts">
// 活跃日历（2026-12-24 v1.1）：固定 4×3 / 6×2 月块、每块标准 7 列月历、
// 按月放大横向铺开、深色离散色阶、始终渲染（无数据年份可切回）、年份同步整页。

import { ref, computed, watch, onMounted } from 'vue';
import { NButton, NSelect, NEmpty } from 'naive-ui';
import { molensApi, fmtTokens, fmtCost, type SummaryView } from '../api.ts';
import { MIN_YEAR, MAX_YEAR, MIN_DATE } from '../composables/useUsageFilter.ts';

const props = defineProps<{ year: number; firstEventDay?: string | null; source?: string }>();
const emit = defineEmits<{
  (e: 'update:year', year: number): void;
  (e: 'select-day', day: string): void;
  (e: 'select-month', year: number, month: number): void;
  (e: 'select-range', from: string, to: string): void;
}>();
const selectedRange = ref<[string, string] | null>(null);

function onDayClick(day: string, event: MouseEvent): void {
  if (event.shiftKey && selectedRange.value) {
    const [a, b] = selectedRange.value;
    selectedRange.value = [a < day ? a : day, a < day ? day : a];
  } else {
    selectedRange.value = [day, day];
  }
}

const barMetric = ref<'tokens' | 'calls'>('tokens');

const rangeRows = computed(() => {
  if (!selectedRange.value || !yearSummary.value) return [];
  const [from, to] = selectedRange.value;
  return yearSummary.value.byDay
    .filter(d => d.key >= from && d.key <= to)
    .slice(0, 90)
    .map(d => ({ key: d.key, calls: d.calls, tokens: d.tokensIn + d.tokensOut }));
});

const maxRangeValue = computed(() => Math.max(1, ...rangeRows.value.map(r => barMetric.value === 'tokens' ? r.tokens : r.calls)));
const useLineChart = computed(() => rangeRows.value.length > 16);
const hoverIdx = ref<number | null>(null);
const metricOf = (r: { tokens: number; calls: number }) => barMetric.value === 'tokens' ? r.tokens : r.calls;
const lineX = (i: number) => rangeRows.value.length <= 1 ? 500 : (i / (rangeRows.value.length - 1)) * 1000;
const lineY = (r: { tokens: number; calls: number }) => 76 - (metricOf(r) / maxRangeValue.value) * 64;
const linePoints = computed(() => rangeRows.value.map((r, i) => `${lineX(i).toFixed(1)},${lineY(r).toFixed(1)}`).join(' '));
const areaPoints = computed(() => `0,80 ${linePoints.value} 1000,80`);
const axisLabels = computed(() => {
  const rows = rangeRows.value;
  if (rows.length <= 8) return rows;
  const step = Math.ceil((rows.length - 1) / 7);
  const out = [];
  for (let i = 0; i < rows.length; i += step) out.push(rows[i]);
  if (out[out.length - 1] !== rows[rows.length - 1]) out.push(rows[rows.length - 1]);
  return out;
});

const rangeSummary = computed(() => {
  if (!selectedRange.value || !yearSummary.value) return null;
  const [from, to] = selectedRange.value;
  const rows = yearSummary.value.byDay.filter(d => d.key >= from && d.key <= to);
  return {
    from, to, days: rows.length,
    calls: rows.reduce((s, r) => s + r.calls, 0),
    tokens: rows.reduce((s, r) => s + r.tokensIn + r.tokensOut, 0),
    cost: rows.reduce((s, r) => s + r.costTotal, 0),
    cache: rows.reduce((s, r) => s + r.cacheTokens, 0),
  };
});

const yearSummary = ref<SummaryView | null>(null);
const zoomMonth = ref<number | null>(null);
const loading = ref(false);
const pad = (n: number) => String(n).padStart(2, '0');
const dayKey = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const maxCalls = computed(() => Math.max(1, ...(yearSummary.value?.byDay.map(d => d.calls) ?? [1])));

async function loadYear(): Promise<void> {
  loading.value = true;
  const from = props.year === MIN_YEAR ? MIN_DATE : `${props.year}-01-01`;
  const to = props.year === MAX_YEAR ? dayKey(props.year, new Date().getMonth() + 1, new Date().getDate()) : `${props.year}-12-31`;
  try { yearSummary.value = await molensApi.summary({ from, to, fillDays: true, source: props.source || undefined }); }
  catch { yearSummary.value = null; }
  finally { loading.value = false; }
}

const dayMap = computed(() => {
  const map = new Map<string, number>();
  for (const d of yearSummary.value?.byDay ?? []) map.set(d.key, d.calls);
  return map;
});

interface MonthBlock {
  month: number;
  label: string;
  total: number;
  cells: Array<{ day: string; calls: number } | null>;
}

const months = computed<MonthBlock[]>(() => {
  const blocks: MonthBlock[] = [];
  for (let m = 1; m <= 12; m++) {
    if (props.year === MIN_YEAR && m < 11) continue;
    if (props.year === MAX_YEAR && m > new Date().getMonth() + 1) continue;
    const daysInMonth = new Date(props.year, m, 0).getDate();
    const firstDow = (new Date(props.year, m - 1, 1).getDay() + 6) % 7;
    const cells: Array<{ day: string; calls: number } | null> = [];
    for (let i = 0; i < firstDow; i++) cells.push(null);
    let total = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const key = dayKey(props.year, m, d);
      const calls = dayMap.value.get(key) ?? 0;
      total += calls;
      cells.push({ day: key, calls });
    }
    blocks.push({ month: m, label: `${props.year}-${pad(m)}`, total, cells });
  }
  return blocks;
});

const gridSlots = computed(() => {
  const slots: Array<MonthBlock | null> = [...months.value];
  while (slots.length % 12 !== 0) slots.push(null);
  return slots;
});

/** 离散 4 档色阶：避免 opacity 影响文字对比度（深色模式可读）。 */
function level(calls: number): number {
  if (!calls) return 0;
  const ratio = calls / maxCalls.value;
  return ratio > 0.66 ? 3 : ratio > 0.33 ? 2 : 1;
}

function prevYear(): void { if (props.year > MIN_YEAR) { zoomMonth.value = null; emit('update:year', props.year - 1); } }
function nextYear(): void { if (props.year < MAX_YEAR) { zoomMonth.value = null; emit('update:year', props.year + 1); } }

watch(() => [props.year, props.source], loadYear);
onMounted(loadYear);
</script>

<template>
  <section class="section-card heatmap-view">
    <div class="view-head">
      <h3 class="seg-title" style="margin: 0">活跃日历 <span class="seg-count">完整自然年 · 按月分块</span></h3>
      <div class="head-actions">
        <NButton size="tiny" quaternary :disabled="year <= MIN_YEAR" title="最早 2022-11-30" @click="prevYear">‹</NButton>
        <span class="mono year-label">{{ year }} 年</span>
        <NButton size="tiny" quaternary :disabled="year >= MAX_YEAR" @click="nextYear">›</NButton>
        <NButton size="tiny" quaternary @click="zoomMonth = zoomMonth ? null : months[months.length - 1]?.month ?? null">
          {{ zoomMonth ? '年总览' : '按月放大' }}
        </NButton>
      </div>
    </div>
    <p class="note heat-hint">
      每格 = 本地自然日（周一~周日），年度总览不受顶部时间窗口限制，受来源筛选影响；单击某日看汇总、Shift 选区间、点「应用到主筛选」收窄整页。最早可回溯 {{ MIN_DATE }}。
      <span v-if="year === MIN_YEAR" class="limit-hint">已到最早可选年份。</span>
    </p>
    <p v-if="!loading && yearSummary && !yearSummary.calls" class="empty-year">
      {{ year }} 年暂无调用记录（当前账本最早为 {{ firstEventDay || '—' }}）
      <NButton v-if="firstEventDay" size="tiny" quaternary @click="emit('update:year', Number(firstEventDay.slice(0, 4)))">
        回到 {{ firstEventDay.slice(0, 4) }} 年
      </NButton>
    </p>

    <div v-if="zoomMonth" class="zoom-view">
      <div class="zoom-head">
        <NSelect :value="zoomMonth" size="tiny" style="width: 112px"
          :options="months.map(b => ({ label: `${b.month} 月`, value: b.month }))"
          @update:value="(v: number) => zoomMonth = v" />
        <span class="note">{{ months.find(b => b.month === zoomMonth)?.label }} · 共 {{ months.find(b => b.month === zoomMonth)?.total }} 次 · 点击某日同步筛选整页</span>
      </div>
      <div class="zoom-weekdays"><span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span></div>
      <div class="zoom-grid">
        <template v-for="(cell, idx) in months.find(b => b.month === zoomMonth)?.cells ?? []" :key="cell?.day ?? `blank-${idx}`">
          <div v-if="!cell" class="zoom-cell blank" />
          <button v-else class="zoom-cell" :class="`lv-${level(cell.calls)}`"
            :title="`${cell.day} · ${cell.calls} 次（Shift 点击选区间）`" @click="onDayClick(cell.day, $event)">
            <span class="zoom-day">{{ Number(cell.day.slice(8)) }}</span>
            <small v-if="cell.calls">{{ cell.calls }}</small>
          </button>
        </template>
      </div>
    </div>

    <div v-else class="month-grid">
      <template v-for="(b, i) in gridSlots" :key="b ? b.label : `empty-${i}`">
        <div v-if="b" class="month-block">
          <div class="month-head">
            <span class="mono">{{ b.label }}</span>
            <NButton size="tiny" quaternary @click="emit('select-month', year, b.month)">{{ b.total }} 次</NButton>
          </div>
          <div class="weekdays"><span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span></div>
          <div class="week-grid">
            <div v-for="(cell, idx) in b.cells" :key="cell?.day ?? `blank-${idx}`"
              class="day-cell" :class="[`lv-${level(cell?.calls ?? 0)}`, cell?.calls ? 'has-data' : '']"
              :title="cell ? `${cell.day} · ${cell.calls} 次` : ''"
              @click="cell && onDayClick(cell.day, $event)" />
          </div>
        </div>
        <div v-else class="month-block placeholder" aria-hidden="true" />
      </template>
    </div>

    <div v-if="rangeSummary" class="range-summary">
      <div class="range-info">
        <b>{{ rangeSummary.from === rangeSummary.to ? rangeSummary.from : `${rangeSummary.from} ~ ${rangeSummary.to}` }}</b>
        <span>调用 {{ rangeSummary.calls }} · Tokens {{ fmtTokens(rangeSummary.tokens) }} · 缓存 {{ fmtTokens(rangeSummary.cache) }} · 成本 {{ rangeSummary.cost ? fmtCost(rangeSummary.cost) : '—' }}</span>
        <span class="note">按住 Shift 点击另一日可选区间</span>
      </div>
      <div class="head-actions">
        <NButton size="tiny" quaternary :type="barMetric === 'tokens' ? 'primary' : 'default'" @click="barMetric = 'tokens'">Tokens</NButton>
        <NButton size="tiny" quaternary :type="barMetric === 'calls' ? 'primary' : 'default'" @click="barMetric = 'calls'">调用</NButton>
        <NButton size="tiny" type="primary" @click="emit('select-range', rangeSummary.from, rangeSummary.to)">应用到主筛选</NButton>
        <NButton size="tiny" quaternary @click="selectedRange = null">清除</NButton>
      </div>
      <div v-if="rangeRows.length && !useLineChart" class="range-bars">
        <div v-for="d in rangeRows" :key="d.key" class="range-bar-item"
          :title="`${d.key} · ${d.calls} 次 · ${fmtTokens(d.tokens)} Tokens`"
          @click="selectedRange = [d.key, d.key]">
          <span class="bar-num">{{ barMetric === 'tokens' ? fmtTokens(d.tokens) : d.calls }}</span>
          <span class="bar-track"><span class="bar-fill" :style="{ height: `${Math.max(4, (metricOf(d) / maxRangeValue) * 100)}%` }" /></span>
          <span class="bar-label">{{ d.key.slice(5) }}</span>
        </div>
      </div>
      <div v-else-if="useLineChart" class="range-line" @mouseleave="hoverIdx = null">
        <div class="line-tip-slot">
          <span v-if="hoverIdx !== null && rangeRows[hoverIdx]">{{ rangeRows[hoverIdx].key }} · {{ rangeRows[hoverIdx].calls }} 次 · {{ fmtTokens(rangeRows[hoverIdx].tokens) }} Tokens</span>
          <span v-else class="note">超过 16 天自动折线 · 悬浮查看每日数值，点击切到单日</span>
        </div>
        <svg viewBox="0 0 1000 80" preserveAspectRatio="none" class="line-svg">
          <polygon :points="areaPoints" class="line-area" />
          <polyline :points="linePoints" class="line-path" fill="none" vector-effect="non-scaling-stroke" />
          <circle v-for="(d, i) in rangeRows" :key="d.key" :cx="lineX(i)" :cy="lineY(d)" r="3"
            class="line-dot" :class="{ active: hoverIdx === i }" vector-effect="non-scaling-stroke"
            @mouseenter="hoverIdx = i" @click="selectedRange = [d.key, d.key]" />
        </svg>
        <div class="line-axis"><span v-for="d in axisLabels" :key="d.key" @click="selectedRange = [d.key, d.key]">{{ d.key.slice(5) }}</span></div>
      </div>
    </div>
  </section>
</template>

<style>
.heatmap-view .year-label { font-size: 13px; min-width: 56px; text-align: center; }
.heatmap-view .heat-hint { font-size: 11px; margin: 0 0 12px; }
.heatmap-view .limit-hint { color: var(--danger); }
.heatmap-view .empty-year { font-size: 12px; color: var(--muted); margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
.heatmap-view .month-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 1300px) { .heatmap-view .month-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (max-width: 960px) { .heatmap-view .month-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.heatmap-view .month-block { border: 1px solid var(--border-soft); border-radius: 10px; padding: 8px 10px; background: var(--panel); min-width: 0; }
.heatmap-view .month-block.placeholder { visibility: hidden; }
.heatmap-view .month-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 11px; }
.heatmap-view .weekdays, .heatmap-view .zoom-weekdays { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; font-size: 10px; color: var(--muted); text-align: center; margin-bottom: 3px; }
.heatmap-view .week-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 3px; }
.heatmap-view .day-cell { height: 12px; width: 100%; border-radius: 2px; border: 1px solid transparent; }
.heatmap-view .day-cell.has-data { cursor: pointer; }
.heatmap-view .lv-0 { background: var(--primary-weak); border-color: var(--border-soft); }
.heatmap-view .lv-1 { background: var(--primary); opacity: .55; }
.heatmap-view .lv-2 { background: var(--primary); opacity: .78; }
.heatmap-view .lv-3 { background: var(--primary); opacity: 1; }
.heatmap-view .zoom-head { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.heatmap-view .zoom-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 6px; width: 100%; }
.heatmap-view .zoom-cell { width: 100%; min-height: 68px; border: 1px solid var(--border-soft); border-radius: 8px; display: flex; flex-direction: column;
  align-items: center; justify-content: center; font-size: 13px; color: var(--ink); cursor: pointer; gap: 2px; }
.heatmap-view .zoom-cell.blank { background: transparent; border-color: transparent; cursor: default; }
.heatmap-view .zoom-cell small { font-size: 11px; color: var(--ink); font-weight: 500; }
.heatmap-view .zoom-cell.lv-0 { background: var(--primary-weak); }
.heatmap-view .zoom-cell.lv-1 { background: var(--primary-weak); border: 1.5px solid var(--primary); }
.heatmap-view .zoom-cell.lv-2 { background: var(--primary-hover); color: var(--ink); border-color: var(--primary-hover); }
.heatmap-view .zoom-cell.lv-3 { background: var(--primary); color: var(--card-foreground); border-color: var(--primary); }
.heatmap-view .range-summary { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  margin-top: 12px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--primary); background: var(--primary-weak); font-size: 12px; }
.heatmap-view .range-info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.heatmap-view .range-bars { width: 100%; display: flex; align-items: flex-end; gap: 3px; padding-top: 8px; border-top: 1px solid var(--border-soft); }
.heatmap-view .range-bar-item { flex: 1 1 0; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer; }
.heatmap-view .bar-num { font-size: 10px; color: var(--muted-foreground); white-space: nowrap; }
.heatmap-view .bar-track { width: 100%; height: 72px; display: flex; align-items: flex-end; background: var(--panel); border-radius: 4px; }
.heatmap-view .bar-fill { width: 100%; background: var(--primary); border-radius: 4px 4px 0 0; }
.heatmap-view .bar-label { font-size: 10px; color: var(--muted-foreground); }
.heatmap-view .range-line { width: 100%; padding-top: 8px; border-top: 1px solid var(--border-soft); }
.heatmap-view .line-tip-slot { min-height: 18px; font-size: 11px; color: var(--ink); margin-bottom: 2px; }
.heatmap-view .line-svg { width: 100%; height: 80px; display: block; background: var(--panel); border-radius: 6px; }
.heatmap-view .line-area { fill: var(--primary-weak); }
.heatmap-view .line-path { stroke: var(--primary); stroke-width: 2; }
.heatmap-view .line-dot { fill: var(--panel); stroke: var(--primary); stroke-width: 1.5; cursor: pointer; }
.heatmap-view .line-dot.active { fill: var(--primary); }
.heatmap-view .line-axis { display: flex; justify-content: space-between; font-size: 10px; color: var(--muted-foreground); margin-top: 3px; }
.heatmap-view .line-axis span { cursor: pointer; }
</style>
