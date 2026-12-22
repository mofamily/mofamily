<script setup lang="ts">
// 渠道视图（T2.2 四维切片的展开页）：渠道 / 模型 / 接出方三张表，回答「哪个渠道用得最多、谁消耗快」。

import { ref, onMounted } from 'vue';
import { NButton, NTag, NSelect, NEmpty } from 'naive-ui';
import { molensApi, fmtPercent, fmtTokens, fmtLatency, type SummaryView } from '../api.ts';

const days = ref<number>(30);
const summary = ref<SummaryView | null>(null);
const loading = ref(false);
const error = ref('');

const DAYS_OPTIONS = [
  { label: '今日（1 天）', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '近 90 天', value: 90 },
];

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    summary.value = await molensApi.summary(days.value);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

async function changeDays(value: number): Promise<void> {
  days.value = value;
  await load();
}

function share(calls: number): number {
  return summary.value?.calls ? calls / summary.value.calls : 0;
}

onMounted(load);
</script>

<template>
  <div class="channels-view">
    <div class="view-head">
      <h2>渠道与消耗（四维切片）</h2>
      <div class="head-actions">
        <NSelect :value="days" size="small" :options="DAYS_OPTIONS" style="width: 140px" @update:value="changeDays" />
        <NButton size="small" :loading="loading" @click="load">刷新</NButton>
      </div>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <template v-if="summary">
      <NEmpty v-if="!summary.calls" description="该窗口内没有调用记录" />
      <template v-else>
        <section class="section-card">
        <h3 class="seg-title">按渠道 <span class="seg-count">共 {{ summary.calls }} 次调用</span></h3>
        <div class="table-scroll">
        <table class="grid channel-table">
          <thead>
            <tr><th>渠道</th><th class="num">调用</th><th class="num">占比</th><th class="num">成功/失败</th><th class="num">成功率</th><th class="num">输入 Tokens</th><th class="num">输出 Tokens</th><th class="num">缺失</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in summary.byUpstream" :key="row.key" class="channel-row">
              <td><NTag size="small" type="info" :bordered="false">{{ row.key }}</NTag></td>
              <td class="num">{{ row.calls }}</td>
              <td class="num">{{ fmtPercent(share(row.calls)) }}</td>
              <td class="num">{{ row.okCalls }} / {{ row.calls - row.okCalls }}</td>
              <td class="num" :class="{ 'low-rate': row.successRate < 0.9 }">{{ fmtPercent(row.successRate) }}</td>
              <td class="num">{{ fmtTokens(row.tokensIn) }}</td>
              <td class="num">{{ fmtTokens(row.tokensOut) }}</td>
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
        <table class="grid">
          <thead>
            <tr><th>接出方</th><th class="num">调用</th><th class="num">占比</th><th class="num">成功率</th><th class="num">Tokens</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in summary.bySoftware" :key="row.key">
              <td><NTag size="small" :bordered="false">{{ row.key }}</NTag></td>
              <td class="num">{{ row.calls }}</td>
              <td class="num">{{ fmtPercent(share(row.calls)) }}</td>
              <td class="num" :class="{ 'low-rate': row.successRate < 0.9 }">{{ fmtPercent(row.successRate) }}</td>
              <td class="num">{{ fmtTokens(row.tokensIn + row.tokensOut) }}</td>
              <td class="num">{{ fmtLatency(row.p50) }}</td>
              <td class="num">{{ fmtLatency(row.p95) }}</td>
            </tr>
          </tbody>
        </table>
        </div>
        </section>

        <section class="section-card">
        <h3 class="seg-title">按模型 <span class="seg-count">{{ summary.byModel.length }} 个</span></h3>
        <div class="table-scroll">
        <table class="grid">
          <thead>
            <tr><th>模型</th><th class="num">调用</th><th class="num">成功率</th><th class="num">Tokens</th><th class="num">P50</th><th class="num">P95</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in summary.byModel" :key="row.key">
              <td class="mono">{{ row.key }}</td>
              <td class="num">{{ row.calls }}</td>
              <td class="num" :class="{ 'low-rate': row.successRate < 0.9 }">{{ fmtPercent(row.successRate) }}</td>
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
.channels-view .low-rate { color: var(--danger); }
</style>
