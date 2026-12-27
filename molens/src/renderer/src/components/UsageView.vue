<script setup lang="ts">
// 用量单页（2026-12-24 v1.1）：左/顶来源导航可切换、sticky 筛选、日期控件、KPI 滚动压缩、
// 活跃日历始终渲染、主数据区分段切换 + 固定表高分页 + 多选下钻（仅作用于明细）。

import { ref, computed, inject, watch, onMounted, onUnmounted } from 'vue';
import { NButton, NSelect, NTag, NEmpty, NDatePicker, NCheckbox, NTooltip } from 'naive-ui';
import { molensApi, fmtPercent, fmtTokens, fmtInt, fmtLatency, fmtCost, fmtTime, type DimAggregateView } from '../api.ts';
import { QUICK_OPTIONS, MIN_DATE, type useUsageFilter } from '../composables/useUsageFilter.ts';
import { normalizeSoftware } from '../../../core/software.ts';
import { sourceColorVar, sourceBadge } from '../../../core/source-colors.ts';
import CalendarHeatmap from './CalendarHeatmap.vue';

const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;
function todayLocal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const openSettings = inject('openSettings', (_action?: string) => {});

const SECTIONS = [
  { key: 'logs', label: '请求日志' },
  { key: 'upstream', label: '供应商 / 渠道' },
  { key: 'model', label: '模型' },
  { key: 'software', label: '接出方' },
  { key: 'day', label: '按日' },
] as const;
type SectionKey = typeof SECTIONS[number]['key'];
const section = ref<SectionKey>('logs');
const downshiftOrigin = ref<SectionKey>('upstream');
const expandedRow = ref<string | null>(null);
const page = ref(1);
const pageSize = ref<15 | 50 | 100 | 200 | 500 | 1000>(15);
const compact = ref(false);
const showAllDays = ref(false);
const dateRange = ref<[string, string] | null>(null);
let scrollEl: HTMLElement | null = null;

const SOURCE_LABEL: Record<string, string> = {
  bridge: '墨桥', mofang: '墨坊', dsh: 'DSH',
};

const sourceList = computed(() => {
  const base = f.globalSummary.value ?? f.summary.value;
  const counts = new Map((base?.bySource ?? []).map(s => [s.key, s.calls]));
  const slots = f.settings.value?.colorSlots ?? {};
  const list = (f.stats.value?.sources ?? []).map(s => ({
    id: s, label: SOURCE_LABEL[s] ?? (s.startsWith('custom-') ? `自定义：${s}` : s),
    calls: counts.get(s) ?? 0, badge: sourceBadge(s), color: sourceColorVar(s, slots),
  }));
  const sorted = f.settings.value?.sourceSort === 'name'
    ? [...list].sort((a, b) => a.label.localeCompare(b.label))
    : [...list].sort((a, b) => b.calls - a.calls || a.label.localeCompare(b.label));
  return [{ id: '', label: '全部', calls: base?.calls ?? 0, badge: '', color: '' }, ...sorted];
});

function setSourceSort(sort: 'calls' | 'name'): void {
  void molensApi.settingsSave({ sourceSort: sort }).then(saved => {
    if (f.settings.value) Object.assign(f.settings.value, saved);
  });
}

function startRailResize(event: MouseEvent): void {
  event.preventDefault();
  const startX = event.clientX;
  const startW = f.settings.value?.sourceRailWidth ?? 158;
  const onMove = (e: MouseEvent) => {
    const w = Math.min(280, Math.max(140, startW + e.clientX - startX));
    if (f.settings.value) f.settings.value.sourceRailWidth = w;
  };
  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    void molensApi.settingsSave({ sourceRailWidth: f.settings.value?.sourceRailWidth ?? 158 });
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

const CATEGORY_LABEL: Record<string, string> = {
  timeout: '超时', ratelimit: '限流', rejected: '拒绝', network: '网络', other: '其他',
};

const rankRows = computed<DimAggregateView[]>(() => {
  const s = f.summary.value;
  if (!s) return [];
  const map: Record<string, DimAggregateView[]> = {
    model: s.byModel, upstream: s.byUpstream, software: s.bySoftware, day: s.byDay, source: s.bySource,
  };
  const key = section.value === 'logs' ? 'model' : section.value;
  return [...(map[key] ?? [])]
    .filter(r => r.key && (key !== 'day' || showAllDays.value || r.calls > 0))
    .sort((a, b) => key === 'day' ? a.key.localeCompare(b.key) : b.calls - a.calls);
});

const maxRankCalls = computed(() => Math.max(1, ...rankRows.value.map(r => r.calls)));
const downshiftSet = computed(() => new Set(f.downshift.value));

const isDownshiftActive = (key: string) => downshiftSet.value.has(`${section.value}:${key}`);

function toggleDownshift(key: string, switchToLogs = false): void {
  const tag = `${section.value}:${key}`;
  const set = new Set(f.downshift.value);
  if (set.has(tag)) set.delete(tag);
  else {
    if (!set.size) downshiftOrigin.value = section.value;
    set.add(tag);
  }
  f.setDownshift([...set]);
  page.value = 1;
  if (switchToLogs) section.value = 'logs';
}

const filteredRows = computed(() => {
  const rows = f.rows.value;
  if (!downshiftSet.value.size) return rows;
  return rows.filter(row => {
    for (const tag of downshiftSet.value) {
      const [dim, ...rest] = tag.split(':');
      const value = rest.join(':');
      if (dim === 'model' && row.model === value) return true;
      if (dim === 'upstream' && row.upstream === value) return true;
      if (dim === 'software' && normalizeSoftware(row.software, row.upstream, row.source) === value) return true;
      if (dim === 'day' && row.time.slice(0, 10) === value) return true;
      if (dim === 'source' && row.source === value) return true;
    }
    return false;
  });
});

const pagedRows = computed(() => filteredRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value));
const pagedRankRows = computed(() => rankRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value));
const activeCount = computed(() => section.value === 'logs' ? filteredRows.value.length : rankRows.value.length);
const totalPages = computed(() => Math.max(1, Math.ceil(activeCount.value / pageSize.value)));
const showRaw = ref<string | null>(null);

const basisText = computed(() => {
  const s = f.summary.value;
  if (!s) return '';
  const parts = Object.entries(s.costBasis).map(([k, v]) => `${k} ${v} 条`);
  return parts.length ? `成本口径：${parts.join(' · ')}` : `缺价目 ${s.missingCost} 条`;
});

const compactKpi = computed(() => {
  const s = f.summary.value;
  if (!s) return '';
  return `${s.calls} 次 · 成功率 ${fmtPercent(s.successRate)} · ${fmtTokens(s.tokensIn)}/${fmtTokens(s.tokensOut)} Tokens · 成本 ${s.costTotal ? fmtCost(s.costTotal) : '—'}`;
});

const isMinute = computed(() => f.settings.value?.timePrecision === 'minute');

function fmtRangeValue(value: number | string): string {
  const d = new Date(value);
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return isMinute.value ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
}

function onDateRange(value: [number | string, number | string] | null): void {
  if (!value || !value[0] || !value[1]) return;
  f.setCustomRange(fmtRangeValue(value[0]).replace(' ', 'T'), fmtRangeValue(value[1]).replace(' ', 'T'));
}

watch(() => [f.mode.value, f.from.value, f.to.value, isMinute.value], () => {
  if (f.mode.value === 'custom' && f.from.value && f.to.value) {
    const norm = (s: string) => isMinute.value ? s.replace('T', ' ').slice(0, 16) : s.slice(0, 10);
    dateRange.value = [norm(f.from.value), norm(f.to.value)];
  } else dateRange.value = null;
}, { immediate: true });

async function setTimePrecision(value: 'day' | 'minute'): Promise<void> {
  await molensApi.settingsSave({ timePrecision: value }).catch(() => {});
  if (f.settings.value) f.settings.value.timePrecision = value;
  dateRange.value = null;
  f.notice.value = value === 'minute' ? '已切到时分精度，可选择具体时刻或勾选结束跟随当前' : '已切回到日精度';
}

async function setFollowCurrent(value: boolean): Promise<void> {
  await molensApi.settingsSave({ followCurrentTime: value }).catch(() => {});
  if (f.settings.value) f.settings.value.followCurrentTime = value;
  if (value && isMinute.value) {
    f.from.value = f.from.value || f.nowMinute();
    f.to.value = f.nowMinute();
    f.setCustomRange(f.from.value, f.to.value);
  }
}

function clearFilters(): void {
  f.upstream.value = '';
  f.software.value = '';
  f.model.value = '';
  f.source.value = '';
  f.status.value = 'all';
  f.setDownshift([]);
  void f.refresh();
}

function onScroll(): void {
  if (!scrollEl) return;
  compact.value = scrollEl.scrollTop > 12;
}

onMounted(() => {
  scrollEl = document.querySelector('.usage-main');
  scrollEl?.addEventListener('scroll', onScroll, { passive: true });
});
onUnmounted(() => scrollEl?.removeEventListener('scroll', onScroll));
</script>

<template>
  <div class="usage-view" :style="{ '--rail-w': `${f.settings.value?.sourceRailWidth ?? 158}px` }">
    <aside v-if="f.sourceNavLayout.value === 'left'" class="source-rail">
      <div class="source-rail-title">
        <span>采集来源</span>
        <button class="sort-toggle" :title="f.settings.value?.sourceSort === 'calls' ? '当前按调用量排序，点击切按名称' : '当前按名称排序，点击切按调用量'"
          @click="setSourceSort(f.settings.value?.sourceSort === 'calls' ? 'name' : 'calls')">
          {{ f.settings.value?.sourceSort === 'calls' ? '量 ⇄' : '名 ⇄' }}
        </button>
      </div>
      <button v-for="s in sourceList" :key="s.id" class="source-item"
        :class="{ active: f.source.value === s.id }" @click="f.setSource(s.id)">
        <span class="source-name" :title="s.label">
          <span v-if="s.id" class="source-dot" :style="{ background: s.color }">{{ s.badge }}</span>
          <span class="source-label">{{ s.label }}</span>
        </span>
        <span class="source-count mono">{{ s.calls }}</span>
      </button>
      <p class="note source-foot">点击来源筛选整页 · 可拖右侧边调整宽度</p>
    </aside>
    <div v-if="f.sourceNavLayout.value === 'left'" class="rail-resizer" title="拖动调整来源栏宽度" @mousedown="startRailResize" />

    <div class="usage-main">
      <div v-if="f.sourceNavLayout.value === 'top'" class="source-pills">
        <NButton v-for="s in sourceList" :key="s.id" size="tiny" quaternary
          :type="f.source.value === s.id ? 'primary' : 'default'" @click="f.setSource(s.id)">
          <span v-if="s.id" class="source-dot" :style="{ background: s.color }">{{ s.badge }}</span>
          {{ s.label }} <span class="mono">{{ s.calls }}</span>
        </NButton>
      </div>

      <div class="filter-head">
        <div class="filter-row">
          <NButton v-for="opt in QUICK_OPTIONS" :key="opt.days" size="tiny"
            :type="f.mode.value === 'all' ? (opt.days === 0 ? 'primary' : 'default') : (f.mode.value === 'quick' && f.days.value === opt.days ? 'primary' : 'default')"
            quaternary @click="f.setQuickDays(opt.days)">{{ opt.label }}</NButton>
          <span class="filter-sep" />
          <!-- dateRange 是字符串元组（value-format 决定），naive-ui 的 Value 类型不含字符串元组 → 这里做一次窄化 -->
          <NDatePicker v-model:value="dateRange as never" :type="isMinute ? 'datetimerange' : 'daterange'" size="small" clearable separator="至"
            :value-format="isMinute ? 'yyyy-MM-dd HH:mm' : 'yyyy-MM-dd'" :format="isMinute ? 'yyyy-MM-dd HH:mm' : 'yyyy-MM-dd'"
            :style="`width: ${isMinute ? 330 : 248}px`" placeholder="选择起止日期" @update:value="onDateRange" />
          <NButton size="tiny" quaternary :title="isMinute ? '切换为到日筛选' : '切换为到时分筛选'"
            @click="setTimePrecision(isMinute ? 'day' : 'minute')">{{ isMinute ? '时分' : '到日' }} ⇄</NButton>
          <label v-if="isMinute" class="follow-check"><input type="checkbox"
            :checked="f.settings.value?.followCurrentTime === true"
            @change="setFollowCurrent(($event.target as HTMLInputElement).checked)" /> 结束跟随当前</label>
          <NSelect :value="f.status.value" size="tiny" style="width: 106px"
            :options="[{ label: '全部状态', value: 'all' }, { label: '仅成功', value: 'ok' }, { label: '仅失败', value: 'failed' }]"
            @update:value="(v: 'all' | 'ok' | 'failed') => { f.status.value = v; void f.refresh(); }" />
          <NButton size="tiny" quaternary @click="clearFilters">清空筛选</NButton>
          <span class="note win-label">
            {{ f.mode.value === 'all' ? '账本全部' : f.mode.value === 'custom'
              ? `自然范围 ${f.from.value || MIN_DATE} ~ ${f.settings.value?.followCurrentTime && isMinute ? '跟随当前' : (f.to.value || '今天')}` : `滚动窗口 · 近 ${f.days.value} 天` }}
          </span>
        </div>
        <div v-if="compact" class="compact-kpi" @click="scrollEl?.scrollTo({ top: 0, behavior: 'smooth' })">
          <span>{{ compactKpi }}</span><span class="note">↑ 返回顶部</span>
        </div>
        <p v-if="f.notice.value" class="notice-line">
          {{ f.notice.value }}
          <NButton v-if="f.autoExpandedFrom.value" size="tiny" quaternary @click="f.restoreRange()">恢复近 {{ f.autoExpandedFrom.value }} 天</NButton>
        </p>
        <p v-if="f.error.value" class="error">
          {{ f.error.value }}
          <NButton size="tiny" quaternary @click="f.refresh()">重试</NButton>
        </p>
      </div>

      <div class="usage-body">
        <!-- 采集进度（首启全量回填 / 每轮采集）：实时反馈，别让用户对着空白等待 -->
        <div v-if="f.ingestProgress.value && f.ingestProgress.value.phase !== 'done'" class="ingest-progress" data-role="ingest-progress">
          <div class="ip-head">
            <span class="ip-title">
              {{ f.ingestProgress.value.backfill ? '首次回填本机历史' : '正在采集' }}
              · 适配器 {{ f.ingestProgress.value.done }}/{{ f.ingestProgress.value.total }}
            </span>
            <span class="ip-count">已入账 {{ fmtInt(f.ingestProgress.value.inserted) }} 条</span>
          </div>
          <div class="ip-bar">
            <div class="ip-fill" :style="{ width: `${Math.min(100, Math.round((f.ingestProgress.value.done / Math.max(1, f.ingestProgress.value.total)) * 100))}%` }" />
          </div>
          <p class="ip-hint">首次运行会把本机各 agent 的历史调用一次读进来（数据不会丢，边读边入账）</p>
        </div>
        <!-- 已有数据时的刷新：顶部细进度条（不整页闪白） -->
        <div v-if="f.loading.value && f.summary.value" class="refresh-bar" aria-hidden="true" />
        <p v-if="f.stats.value" class="stats-line mono">
          ledger.db：{{ f.stats.value.events }} 条事件 · 渠道 {{ f.stats.value.upstreams.length }} 个 · 来源 {{ f.stats.value.sources.length }} 个
          · 调用数 = 已接入来源的 API 请求数（非对话数）
        </p>

        <!-- 首屏骨架：只在「首次加载且还没有任何数据」时出现（纯 CSS 动画，不引依赖）；
             与空状态互斥——有骨架不显示 NEmpty，两者都空才显示空态。 -->
        <div v-if="f.loading.value && !f.summary.value" class="skeleton-wrap" aria-busy="true" aria-label="加载中">
          <div class="metrics">
            <div v-for="i in 4" :key="`sk-card-${i}`" class="metric-card sk-card">
              <span class="sk-line w38" /><span class="sk-line w64 sk-tall" /><span class="sk-line w52" />
            </div>
          </div>
          <div class="section-card sk-table">
            <div v-for="i in 5" :key="`sk-row-${i}`" class="sk-row">
              <span class="sk-line w26" /><span class="sk-line w18" /><span class="sk-line w18" /><span class="sk-line w30" />
            </div>
          </div>
        </div>

        <template v-else-if="f.summary.value">
          <div class="metrics">
            <div class="metric-card">
              <span class="metric-label">调用量</span>
              <span class="metric-value">{{ f.summary.value.calls }}</span>
              <span class="metric-sub">成功 {{ f.summary.value.okCalls }} · 成功率 {{ fmtPercent(f.summary.value.successRate) }} · 覆盖 {{ f.stats.value?.sources.length ?? 0 }} 个来源</span>
            </div>
            <NTooltip placement="top" :show-arrow="true">
              <template #trigger>
                <div class="metric-card">
                  <span class="metric-label">Tokens（输入 / 输出） <span class="sub-badge">悬浮看精确总量</span></span>
                  <span class="metric-value">{{ fmtTokens(f.summary.value.tokensIn) }} / {{ fmtTokens(f.summary.value.tokensOut) }}</span>
                  <span class="metric-sub">
                    含缓存读总消耗 {{ fmtTokens(f.summary.value.tokensIn + f.summary.value.tokensOut + f.summary.value.cacheTokens) }}
                    <span v-if="f.summary.value.cacheHitRate !== null"> · 缓存命中 {{ fmtPercent(f.summary.value.cacheHitRate) }}</span>
                    <span class="sub-badge">与 cc-switch 同口径</span>
                    <span v-if="f.summary.value.missingTokens > 0"> · {{ f.summary.value.missingTokens }} 次未上报 Token</span>
                  </span>
                </div>
              </template>
              <div class="tip-grid">
                <div class="tip-head">精确总量（Tokens）</div>
                <span>输入：</span><b class="mono">{{ fmtInt(f.summary.value.tokensIn) }}</b>
                <span>输出：</span><b class="mono">{{ fmtInt(f.summary.value.tokensOut) }}</b>
                <span>合计：</span><b class="mono">{{ fmtInt(f.summary.value.tokensIn + f.summary.value.tokensOut) }}</b>
                <span>缓存读+写：</span><b class="mono">{{ fmtInt(f.summary.value.cacheTokens) }}</b>
                <span>含缓存读总消耗：</span><b class="mono">{{ fmtInt(f.summary.value.tokensIn + f.summary.value.tokensOut + f.summary.value.cacheTokens) }}</b>
                <span>未上报：</span><b class="mono">{{ f.summary.value.missingTokens }} 次</b>
              </div>
            </NTooltip>
            <div v-if="f.settings.value?.showLatency !== false" class="metric-card">
              <span class="metric-label">延迟 P50 / P95 <span class="sub-badge">次级指标</span></span>
              <span class="metric-value">{{ fmtLatency(f.summary.value.p50) }} / {{ fmtLatency(f.summary.value.p95) }}</span>
              <span class="metric-sub">P50=半数快于该值 · P95=95% 快于该值 · 仅墨桥单次调用有延迟</span>
            </div>
            <div class="metric-card">
              <span class="metric-label">成本（按策略）</span>
              <span class="metric-value">{{ f.summary.value.costTotal ? fmtCost(f.summary.value.costTotal) : '暂无成本数据' }}</span>
              <span class="metric-sub">{{ basisText }}
                <NButton size="tiny" quaternary @click="openSettings('init')">一键生成默认费率</NButton>
              </span>
            </div>
          </div>

          <CalendarHeatmap :year="f.calendarYear.value" :month="f.calendarMonth.value" :source="f.source.value" :first-event-day="f.stats.value?.firstTime?.slice(0, 10) ?? null"
            :win-from="f.mode.value === 'all' ? MIN_DATE : f.from.value || MIN_DATE"
            :win-to="f.mode.value === 'all' ? todayLocal() : f.to.value || todayLocal()"
            @update:year="f.setCalendarYear"
            @update:month="f.selectMonth"
            @select-range="f.setCustomRange" />

          <section class="section-card data-section">
            <div class="view-head">
              <div class="head-actions">
                <template v-if="!downshiftSet.size">
                  <NButton v-for="s in SECTIONS" :key="s.key" size="tiny" quaternary
                    :type="section === s.key ? 'primary' : 'default'"
                    @click="section = s.key; page = 1">{{ s.label }}</NButton>
                  <NButton v-if="section === 'day'" size="tiny" quaternary @click="showAllDays = !showAllDays">
                    {{ showAllDays ? '仅看有调用' : `显示全部 ${f.summary.value?.byDay.length ?? 0} 天` }}
                  </NButton>
                </template>
                <span v-else class="note">下钻明细视图 · 点击「返回榜单」回到分类</span>
              </div>
              <span class="note">
                {{ downshiftSet.size ? `${filteredRows.length} 条命中明细`
                  : section === 'logs' ? `${filteredRows.length} 条明细`
                  : section === 'day' ? `${rankRows.length} / ${f.summary.value?.byDay.length ?? 0} 天 · 勾选多选下钻`
                    : `${rankRows.length} 项 · 勾选可多选下钻` }}
              </span>
            </div>

            <div v-if="downshiftSet.size" class="downshift-bar">
              <NTag v-for="tag in f.downshift.value" :key="tag" size="tiny" closable @close="toggleDownshift(tag.split(':')[1])">
                {{ tag }}
              </NTag>
              <NButton size="tiny" quaternary @click="f.setDownshift([])">清空下钻</NButton>
            </div>

            <NEmpty v-if="section !== 'logs' && !rankRows.length" description="当前筛选无数据" size="small" />
            <div v-else-if="section !== 'logs'" class="table-scroll fixed-table">
              <table class="grid">
                <thead><tr>
                  <th class="col-idx" style="width: 44px">#</th>
                  <th style="width: 30px"></th>
                  <th style="width: 28%">{{ SECTIONS.find(s => s.key === section)?.label }}</th>
                  <th style="width: 14%">分布</th>
                  <th class="num">调用</th><th class="num">成功率</th><th class="num">Tokens</th>
                  <th class="num">缓存命中</th><th class="num">成本</th><th class="num">P95</th>
                </tr></thead>
                <tbody>
                  <tr v-for="(row, idx) in pagedRankRows" :key="row.key" class="rank-row" :class="{ selected: isDownshiftActive(row.key) }">
                    <td class="num col-idx">{{ (page - 1) * pageSize + idx + 1 }}</td>
                    <td><NCheckbox :checked="isDownshiftActive(row.key)" @update:checked="toggleDownshift(row.key, false)" /></td>
                    <td class="mono rank-name" @click="toggleDownshift(row.key, true)">{{ row.key }}</td>
                    <td @click="toggleDownshift(row.key, true)"><span class="bar" :style="{ width: `${Math.max(2, (row.calls / maxRankCalls) * 100)}%` }" /></td>
                    <td class="num" @click="toggleDownshift(row.key, true)">{{ row.calls }}</td>
                    <td class="num" :class="{ 'low-rate': row.successRate < 0.9 }" @click="toggleDownshift(row.key, true)">{{ fmtPercent(row.successRate) }}</td>
                    <td class="num" @click="toggleDownshift(row.key, true)">{{ fmtTokens(row.tokensIn + row.tokensOut) }}</td>
                    <td class="num" @click="toggleDownshift(row.key, true)">{{ row.cacheHitRate === null ? '—' : fmtPercent(row.cacheHitRate) }}</td>
                    <td class="num" @click="toggleDownshift(row.key, true)">{{ row.costTotal ? fmtCost(row.costTotal) : '—' }}</td>
                    <td class="num" @click="toggleDownshift(row.key, true)">{{ fmtLatency(row.p95) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div v-else>
              <div v-if="downshiftSet.size" class="back-row">
                <NButton size="tiny" quaternary @click="f.setDownshift([]); section = downshiftOrigin">← 返回榜单</NButton>
                <span class="note">当前显示已勾选项目的并集</span>
              </div>
              <NEmpty v-if="!filteredRows.length" description="没有符合条件的明细" size="small" />
              <div v-else class="table-scroll fixed-table">
                <table class="grid event-table">
                  <thead><tr>
                    <th class="col-idx" style="width: 44px">#</th>
                    <th style="width: 150px">时间</th><th>接出方</th><th>来源</th><th>渠道</th><th>模型</th>
                    <th>状态</th><th class="num">输入</th><th class="num">输出</th><th class="num">成本</th><th class="num">延迟</th>
                  </tr></thead>
                  <tbody>
                    <template v-for="(row, idx) in pagedRows" :key="row.id">
                      <tr class="event-row" @click="expandedRow = expandedRow === row.id ? null : row.id">
                        <td class="num col-idx">{{ (page - 1) * pageSize + idx + 1 }}</td>
                        <td class="mono">{{ fmtTime(row.time) }}</td>
                        <td>{{ normalizeSoftware(row.software, row.upstream, row.source) }}</td>
                        <td><NTag size="tiny" :bordered="false">{{ row.source }}</NTag></td>
                        <td><NTag size="tiny" type="info" :bordered="false">{{ row.upstream }}</NTag></td>
                        <td class="mono">{{ row.model }}</td>
                        <td>
                          <NTag size="tiny" :type="row.ok ? 'success' : 'error'">
                            {{ row.ok ? '成功' : (CATEGORY_LABEL[row.category ?? ''] ?? row.category ?? '失败') }}{{ row.http_status ? ` ${row.http_status}` : '' }}
                          </NTag>
                        </td>
                        <td class="num">{{ row.tokens_in === null ? '—' : fmtTokens(row.tokens_in) }}</td>
                        <td class="num">{{ row.tokens_out === null ? '—' : fmtTokens(row.tokens_out) }}</td>
                        <td class="num">{{ fmtCost(row.cost_amount, row.cost_currency) }}</td>
                        <td class="num">{{ row.latency_ms === null ? '—' : `${row.latency_ms}ms` }}</td>
                      </tr>
                      <tr v-if="expandedRow === row.id" class="detail-tr">
                        <td colspan="11">
                          <div class="detail-grid">
                            <span><b>原始客户端：</b>{{ row.software }}</span>
                            <span><b>错误原文：</b>{{ row.error_text || '—' }}</span>
                            <span><b>缓存读/写：</b>{{ row.tokens_cache_read ?? '—' }} / {{ row.tokens_cache_write ?? '—' }}</span>
                            <span><b>推理 Token：</b>{{ row.tokens_reasoning ?? '—' }}</span>
                            <span><b>会话：</b>{{ row.session_id || '—' }}</span>
                            <span><b>成本口径：</b>{{ row.cost_basis || '—' }}</span>
                            <span><b>HTTP 状态：</b>{{ row.http_status ?? '—' }}</span>
                            <span><b>上报调用：</b>{{ row.calls_reported ?? '—' }}</span>
                            <span class="raw-line">
                              <NButton size="tiny" quaternary @click.stop="showRaw = showRaw === row.id ? null : row.id">
                                {{ showRaw === row.id ? '收起原始负载' : '查看原始负载（排障用）' }}
                              </NButton>
                              <pre v-if="showRaw === row.id" class="raw-payload">{{ row.raw_payload || '—' }}</pre>
                            </span>
                          </div>
                        </td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>
            </div>
            <div class="pager">
              <span class="note">每页</span>
              <NSelect :value="pageSize" size="tiny" style="width: 96px"
                :options="[{ label: '15', value: 15 }, { label: '50', value: 50 }, { label: '100', value: 100 },
                  { label: '200', value: 200 }, { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
                @update:value="(v: 15 | 50 | 100 | 200 | 500 | 1000) => { pageSize = v; page = 1; }" />
              <template v-if="totalPages > 1">
                <NButton size="tiny" :disabled="page <= 1" @click="page--">上一页</NButton>
                <span class="note">第 {{ page }} / {{ totalPages }} 页 · 共 {{ activeCount }} 条</span>
                <NButton size="tiny" :disabled="page >= totalPages" @click="page++">下一页</NButton>
              </template>
              <span v-else class="note">共 {{ activeCount }} 条</span>
            </div>
          </section>
        </template>
      </div>
    </div>
  </div>
</template>

<style>
.usage-view .source-rail { height: 100%; min-height: 0; border-right: 1px solid var(--line); padding: 14px 8px 16px; display: flex; flex-direction: column; gap: 4px; overflow-y: auto; background: var(--panel-glass); position: relative; }
.usage-view .source-rail-title { display: flex; align-items: center; justify-content: space-between; gap: 4px; font-size: 12px; color: var(--muted); margin-bottom: 6px; padding-left: 6px; }
.usage-view .sort-toggle { border: 1px solid var(--line); border-radius: 5px; background: var(--panel); color: var(--muted); font-size: 10px; padding: 1px 5px; cursor: pointer; white-space: nowrap; }
.usage-view .source-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.usage-view { position: relative; }
.usage-view .rail-resizer { position: absolute; top: 0; left: calc(var(--rail-w, 158px) - 3px); width: 6px; height: 100%; cursor: col-resize; z-index: 20; }
.usage-view .rail-resizer:hover { background: var(--primary-weak); }
.usage-view .source-item { display: flex; justify-content: space-between; align-items: center; gap: 4px; width: 100%; padding: 7px 6px; border: 0; border-radius: 8px; background: transparent; color: var(--ink); font-size: 12px; cursor: pointer; text-align: left; white-space: nowrap; overflow: hidden; }
.usage-view .source-item:hover { background: var(--primary-weak); }
.usage-view .source-item.active { background: var(--primary-weak); color: var(--primary); font-weight: 600; }
.usage-view .source-count { font-size: 11px; color: var(--muted); flex-shrink: 0; }
.usage-view .source-name { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.usage-view .source-dot { display: inline-flex; align-items: center; justify-content: center;
  width: 15px; height: 15px; flex-shrink: 0; border-radius: 4px; font-size: 9px; font-weight: 600;
  color: var(--card-foreground); }
.usage-view .source-foot { margin-top: 12px; font-size: 10px; line-height: 1.5; }
.usage-view .usage-main { flex: 1; min-width: 0; min-height: 0; height: 100%; max-height: 100%; overflow-x: hidden; overflow-y: auto; overscroll-behavior: auto; display: flex; flex-direction: column; }
.usage-view .source-pills { display: flex; gap: 4px; flex-wrap: wrap; padding: 8px 16px 0;
  position: sticky; top: 0; z-index: 12; background: var(--panel); border-bottom: 1px solid var(--line); }
.usage-view .filter-head { position: sticky; top: 0; z-index: 20; flex: 0 0 auto; background: var(--panel-glass); border-bottom: 1px solid var(--line); padding: 10px 16px; backdrop-filter: blur(10px); }
.usage-view .usage-body { flex: 0 0 auto; padding: 4px 16px 24px; }
.usage-view .filter-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.usage-view .filter-sep { display: inline-block; width: 1px; height: 16px; background: var(--border-soft); margin: 0 4px; }
.usage-view .win-label { margin-left: auto; font-size: 11px; }
.usage-view .compact-kpi { display: flex; justify-content: space-between; align-items: center; margin-top: 8px; padding: 6px 10px; border-radius: 8px; background: var(--primary-weak); font-size: 12px; cursor: pointer; }
.usage-view .follow-check { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--muted); cursor: pointer; }
.usage-view .notice-line { margin: 8px 0 0; font-size: 12px; color: var(--primary); display: flex; align-items: center; gap: 8px; }
.usage-view .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin: 4px 0 14px; }
/* 首屏骨架（纯 CSS 动画，不引依赖）：只在首次加载且无数据时出现；DOM 节点刻意少（4 卡 + 5 行） */
.usage-view .skeleton-wrap { display: block; }
.usage-view .sk-line { display: block; height: 10px; border-radius: 6px; background: var(--panel2); animation: sk-pulse 1.5s ease-in-out infinite; }
.usage-view .sk-tall { height: 20px; }
.usage-view .sk-card { gap: 8px; }
.usage-view .sk-table { display: flex; flex-direction: column; gap: 10px; }
.usage-view .sk-row { display: flex; gap: 12px; align-items: center; }
.usage-view .w18 { width: 18%; } .usage-view .w26 { width: 26%; } .usage-view .w30 { width: 30%; }
.usage-view .w38 { width: 38%; } .usage-view .w52 { width: 52%; } .usage-view .w64 { width: 64%; }
@keyframes sk-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
/* 已有数据时的刷新：顶部细进度条（不整页闪白） */
.usage-view .refresh-bar { height: 2px; margin: 0 0 6px; border-radius: 2px; background: linear-gradient(90deg, var(--primary), transparent); animation: sk-breathe 1.2s ease-in-out infinite; }
@keyframes sk-breathe { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .usage-view .sk-line, .usage-view .refresh-bar { animation: none; }
}
.usage-view .metric-card { border: 1px solid var(--line); border-radius: 14px; padding: 12px 14px; display: flex; flex-direction: column; gap: 5px; background: var(--panel); }
.usage-view .metric-label { font-size: 12px; color: var(--muted); }
.usage-view .sub-badge { font-size: 10px; opacity: .75; }
.usage-view .metric-value { font-size: clamp(16px, 1.6vw, 22px); font-weight: 700; color: var(--ink); font-family: Consolas, monospace; }
.usage-view .metric-sub { font-size: 11px; color: var(--faint); }
/* 采集进度条（首启全量回填 / 每轮采集的实时反馈） */
.usage-view .ingest-progress { margin: 0 0 10px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel-glass); }
.usage-view .ip-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font-size: 12px; color: var(--ink); }
.usage-view .ip-title { font-weight: 600; }
.usage-view .ip-count { color: var(--muted); font-variant-numeric: tabular-nums; }
.usage-view .ip-bar { margin-top: 7px; height: 6px; border-radius: 4px; background: var(--panel2); overflow: hidden; }
.usage-view .ip-fill { height: 100%; border-radius: 4px; background: var(--primary); transition: width .25s ease; }
.usage-view .ip-hint { margin: 6px 0 0; font-size: 11px; color: var(--faint); }
@media (prefers-reduced-motion: reduce) { .usage-view .ip-fill { transition: none; } }
/* Teleport 到 body，须使用全局选择器；变量挂 :root，浅/深色自动跟随 */
.tip-grid { display: grid; grid-template-columns: auto auto; gap: 6px 18px; font-size: 12px; min-width: 200px; padding: 2px 4px; }
.tip-grid .tip-head { grid-column: 1 / -1; font-weight: 600; color: var(--primary); border-bottom: 1px solid var(--line); padding-bottom: 6px; margin-bottom: 2px; }
.tip-grid span { color: var(--muted); }
.tip-grid b { color: var(--ink); text-align: right; font-variant-numeric: tabular-nums; }
.usage-view .bar { display: inline-block; height: 8px; border-radius: 4px; background: var(--success); opacity: .75; min-width: 2px; }
.usage-view .low-rate { color: var(--danger); }
/* 表格高度固定 420px，数据多时在表内滚动；滚到底后自然冒泡外层，避免卡住 */
/* flex:0 0 420px 彻底锁死高度，避免被 .usage-main 拉伸到内容高度导致表格无滚动视口 */
.usage-view .fixed-table { flex: 0 0 420px; width: 100%; max-width: 100%; height: 420px; min-height: 420px; max-height: 420px;
  overflow: auto; overscroll-behavior: auto; scrollbar-gutter: stable; }
.usage-view .fixed-table table { min-width: 100%; }
.usage-view .fixed-table thead th { position: sticky; top: 0; z-index: 4; }
.usage-view .fixed-table .col-idx { position: sticky; left: 0; z-index: 2; background: var(--panel2); }
.usage-view .fixed-table thead .col-idx { z-index: 5; }
.usage-view .fixed-table td.col-idx { background: var(--panel); }
.usage-view .event-table { min-width: 1080px; }
.usage-view .rank-row, .usage-view .event-row { cursor: pointer; }
.usage-view .rank-row.selected td { background: var(--primary-weak); }
.usage-view .rank-name:hover { color: var(--primary); }
.usage-view .detail-tr td { background: var(--panel2); white-space: normal; }
.usage-view .detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 16px; font-size: 11px; color: var(--muted); }
.usage-view .raw-line { grid-column: 1 / -1; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.usage-view .raw-payload { max-height: 160px; max-width: 100%; overflow: auto; margin: 0; padding: 8px 10px;
  border: 1px solid var(--line); border-radius: 6px; background: var(--panel2); color: var(--ink);
  font-family: Consolas, monospace; font-size: 10px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
.usage-view .downshift-bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
.usage-view .back-row { display: flex; gap: 10px; align-items: center; margin-bottom: 8px; }
.usage-view .pager { display: flex; justify-content: flex-end; align-items: center; gap: 10px; margin-top: 8px; }
@media (max-width: 1240px) { .usage-view .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
