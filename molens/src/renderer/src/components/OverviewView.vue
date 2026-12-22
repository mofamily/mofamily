<script setup lang="ts">
// 总账视图（T2.3）：今日/近 N 天概览 + 按渠道 + 按接出方——回答「谁在什么时候用了哪个渠道、花了多少」。

import { ref, computed, onMounted } from 'vue';
import { NButton, NTag, NSelect, NEmpty } from 'naive-ui';
import { molensApi, fmtPercent, fmtTokens, fmtLatency, type SummaryView, type StatsView } from '../api.ts';

const days = ref<number>(7);
const summary = ref<SummaryView | null>(null);
const stats = ref<StatsView | null>(null);
const ingesting = ref(false);
const loading = ref(false);
const note = ref('');
const error = ref('');

const DAYS_OPTIONS = [
  { label: '今日（1 天）', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
];

const maxDayCalls = computed(() => Math.max(1, ...(summary.value?.byDay.map(d => d.calls) ?? [1])));

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [s, st] = await Promise.all([molensApi.summary(days.value), molensApi.stats()]);
    summary.value = s;
    stats.value = st;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

async function doIngest(): Promise<void> {
  ingesting.value = true;
  error.value = '';
  note.value = '';
  try {
    const result = await molensApi.ingest();
    if (!result.ok) {
      error.value = `采集失败：${result.error ?? '未知'}`;
      return;
    }
    const mofang = result.mofang;
    const mofangNote = mofang ? (mofang.ok ? ` · 墨坊源 +${mofang.inserted ?? 0}` : ' · 墨坊源不可用') : '';
    const dsh = result.dsh;
    const dshNote = dsh ? (dsh.ok ? (dsh.inserted ? ` · DSH源 +${dsh.inserted}` : '') : ' · DSH源不可用') : '';
    note.value = `采集完成：${result.files ?? 0} 个文件 · 新入账 ${result.inserted ?? 0} 条 · 重放跳过 ${result.duplicates ?? 0} 条 · 坏行 ${result.badLines ?? 0} 条${mofangNote}${dshNote}`;
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    ingesting.value = false;
  }
}

async function changeDays(value: number): Promise<void> {
  days.value = value;
  await load();
}

onMounted(load);
</script>

<template>
  <div class="overview-view">
    <div class="view-head">
      <h2>调用总账</h2>
      <div class="head-actions">
        <NSelect :value="days" size="small" :options="DAYS_OPTIONS" style="width: 140px"
          @update:value="changeDays" />
        <NButton size="small" :loading="loading" @click="load">刷新</NButton>
        <NButton class="ingest-btn" size="small" type="primary" :loading="ingesting" @click="doIngest">立即采集</NButton>
      </div>
    </div>
    <p v-if="stats" class="stats-line mono">
      ledger.db：{{ stats.events }} 条事件
      · 渠道 {{ stats.upstreams.length }} 个 · 接出方 {{ stats.softwares.length }} 个
      · 数据根 {{ stats.dataDir }}
    </p>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="note" class="overview-note ok">{{ note }}</p>

    <template v-if="summary">
      <div class="metrics">
        <div class="metric-card">
          <span class="metric-label">调用量</span>
          <span class="metric-value">{{ summary.calls }}</span>
          <span class="metric-sub">成功 {{ summary.okCalls }} 次 · 成功率 {{ fmtPercent(summary.successRate) }}</span>
        </div>
        <div class="metric-card">
          <span class="metric-label">Tokens（输入 / 输出）</span>
          <span class="metric-value">{{ fmtTokens(summary.tokensIn) }} / {{ fmtTokens(summary.tokensOut) }}</span>
          <span class="metric-sub">缺失 {{ summary.missingTokens }} 次（null 不猜数）</span>
        </div>
        <div class="metric-card">
          <span class="metric-label">延迟 P50 / P95</span>
          <span class="metric-value">{{ fmtLatency(summary.p50) }} / {{ fmtLatency(summary.p95) }}</span>
          <span class="metric-sub">窗口 {{ summary.windowDays }} 天</span>
        </div>
      </div>

      <NEmpty v-if="!summary.calls" description="账本还是空的——等墨桥钩子落盘后「立即采集」，或点上方按钮手动触发" />

      <template v-else>
        <section class="section-card">
        <h3 class="seg-title">按日 <span class="seg-count">{{ summary.byDay.length }} 天有调用</span></h3>
        <div class="table-scroll">
        <table class="grid day-table">
          <thead>
            <tr><th>日期</th><th style="width: 34%">调用分布</th><th class="num">调用</th><th class="num">成功</th><th class="num">成功率</th><th class="num">Tokens</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="day in summary.byDay" :key="day.key" class="day-row">
              <td class="mono">{{ day.key }}</td>
              <td><span class="bar" :style="{ width: `${Math.max(2, (day.calls / maxDayCalls) * 100)}%` }" /></td>
              <td class="num">{{ day.calls }}</td>
              <td class="num">{{ day.okCalls }}</td>
              <td class="num">{{ fmtPercent(day.successRate) }}</td>
              <td class="num">{{ fmtTokens(day.tokensIn + day.tokensOut) }}</td>
              <td class="num">{{ fmtLatency(day.p50) }}</td>
              <td class="num">{{ fmtLatency(day.p95) }}</td>
            </tr>
          </tbody>
        </table>
        </div>
        </section>

        <section class="section-card">
        <h3 class="seg-title">按渠道 <span class="seg-count">{{ summary.byUpstream.length }} 个</span></h3>
        <div class="table-scroll">
        <table class="grid upstream-table">
          <thead>
            <tr><th>渠道</th><th class="num">调用</th><th class="num">占比</th><th class="num">成功率</th><th class="num">Tokens</th><th class="num">缺失</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in summary.byUpstream" :key="row.key" class="upstream-row">
              <td><NTag size="small" type="info" :bordered="false">{{ row.key }}</NTag></td>
              <td class="num">{{ row.calls }}</td>
              <td class="num">{{ fmtPercent(summary.calls ? row.calls / summary.calls : 0) }}</td>
              <td class="num" :class="{ 'low-rate': row.successRate < 0.7 }">{{ fmtPercent(row.successRate) }}</td>
              <td class="num">{{ fmtTokens(row.tokensIn + row.tokensOut) }}</td>
              <td class="num">{{ row.missingTokens }}</td>
              <td class="num">{{ fmtLatency(row.p50) }}</td>
              <td class="num">{{ fmtLatency(row.p95) }}</td>
            </tr>
          </tbody>
        </table>
        </div>
        </section>

        <section class="section-card">
        <h3 class="seg-title">按接出方 <span class="seg-count">{{ summary.bySoftware.length }} 个</span></h3>
        <div class="table-scroll">
        <table class="grid software-table">
          <thead>
            <tr><th>接出方</th><th class="num">调用</th><th class="num">成功率</th><th class="num">Tokens</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in summary.bySoftware" :key="row.key" class="software-row">
              <td><NTag size="small" :bordered="false">{{ row.key }}</NTag></td>
              <td class="num">{{ row.calls }}</td>
              <td class="num" :class="{ 'low-rate': row.successRate < 0.7 }">{{ fmtPercent(row.successRate) }}</td>
              <td class="num">{{ fmtTokens(row.tokensIn + row.tokensOut) }}</td>
              <td class="num">{{ fmtLatency(row.p50) }}</td>
              <td class="num">{{ fmtLatency(row.p95) }}</td>
            </tr>
          </tbody>
        </table>
        </div>
        </section>
      </template>
    </template>
  </div>
</template>

<style>
.overview-view .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 4px 0 14px; }
.overview-view .metric-card { position: relative; overflow: hidden; border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; display: flex; flex-direction: column; gap: 7px; background: var(--panel); box-shadow: inset 0 1px 0 var(--card-highlight); }
.overview-view .metric-card::before { content: ''; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--primary); opacity: .72; }
.overview-view .metric-label { font-size: 12px; color: var(--muted); }
.overview-view .metric-value { font-size: clamp(21px, 2vw, 28px); font-weight: 700; color: var(--ink); font-family: Consolas, monospace; letter-spacing: -.03em; }
.overview-view .metric-sub { font-size: 12px; color: var(--faint); }
.overview-view .bar { display: inline-block; height: 8px; border-radius: 4px; background: var(--success); opacity: .75; min-width: 2px; }
.overview-view .low-rate { color: var(--danger); }
/* 表格数值列右对齐 */
.overview-view table td.num, .overview-view table th.num { text-align: right; font-variant-numeric: tabular-nums; }
.overview-view table td { padding: 9px 12px; }
.overview-view table th { padding: 9px 12px; font-size: 11px; color: var(--muted); font-weight: 600; }
.overview-view .stats-line { font-size: 11px; color: var(--faint); margin: 0 0 8px; }
</style>
