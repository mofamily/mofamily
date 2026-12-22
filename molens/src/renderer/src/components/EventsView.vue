<script setup lang="ts">
// 明细视图（T2.2 下钻）：时间/接出方/渠道/模型/状态/分类/延迟/token 的原始账本行。

import { ref, onMounted } from 'vue';
import { NButton, NTag, NSelect, NEmpty } from 'naive-ui';
import { molensApi, fmtTokens, fmtTime, type EventRowView, type StatsView, type EventFilterView } from '../api.ts';

const filter = ref<EventFilterView>({ days: 7, status: 'all' });
const rows = ref<EventRowView[]>([]);
const stats = ref<StatsView | null>(null);
const loading = ref(false);
const ingesting = ref(false);
const note = ref('');
const error = ref('');

const DAYS_OPTIONS = [
  { label: '今日（1 天）', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '全部（1 年）', value: 365 },
];
const STATUS_OPTIONS = [
  { label: '全部状态', value: 'all' },
  { label: '仅成功', value: 'ok' },
  { label: '仅失败', value: 'failed' },
];

async function loadStats(): Promise<void> {
  stats.value = await molensApi.stats().catch(() => null);
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    rows.value = await molensApi.events(filter.value);
    await loadStats();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

async function setDays(value: number): Promise<void> {
  filter.value = { ...filter.value, days: value };
  await load();
}

async function setStatus(value: 'all' | 'ok' | 'failed'): Promise<void> {
  filter.value = { ...filter.value, status: value };
  await load();
}

async function setUpstream(value: string | null): Promise<void> {
  filter.value = { ...filter.value, upstream: value ?? undefined };
  await load();
}

async function setSoftware(value: string | null): Promise<void> {
  filter.value = { ...filter.value, software: value ?? undefined };
  await load();
}

async function doIngest(): Promise<void> {
  ingesting.value = true;
  note.value = '';
  error.value = '';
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
    note.value = `采集完成：新入账 ${result.inserted ?? 0} 条 · 重放跳过 ${result.duplicates ?? 0} 条 · 坏行 ${result.badLines ?? 0} 条${mofangNote}${dshNote}`;
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    ingesting.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="events-view">
    <div class="view-head">
      <h2>调用明细</h2>
      <div class="head-actions">
        <NSelect :value="filter.days" size="small" :options="DAYS_OPTIONS" style="width: 120px" @update:value="setDays" />
        <NSelect :value="filter.status" size="small" :options="STATUS_OPTIONS" style="width: 110px" @update:value="setStatus" />
        <NSelect :value="filter.upstream ?? null" size="small" clearable placeholder="全部渠道" style="width: 130px"
          :options="(stats?.upstreams ?? []).map(u => ({ label: u, value: u }))" @update:value="setUpstream" />
        <NSelect :value="filter.software ?? null" size="small" clearable placeholder="全部接出方" style="width: 140px"
          :options="(stats?.softwares ?? []).map(s => ({ label: s, value: s }))" @update:value="setSoftware" />
        <NButton size="small" :loading="loading" @click="load">刷新</NButton>
        <NButton class="ingest-btn" size="small" type="primary" :loading="ingesting" @click="doIngest">立即采集</NButton>
      </div>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="note" class="ok">{{ note }}</p>

    <NEmpty v-if="!rows.length && !loading" description="没有符合条件的明细——调窗口或等墨桥钩子落盘" />
    <div v-else class="section-card table-scroll">
    <table class="grid event-table">
      <thead>
        <tr>
          <th style="width: 150px">时间</th><th>接出方</th><th>渠道</th><th>模型</th>
          <th>状态</th><th>分类</th><th class="num">输入</th><th class="num">输出</th><th class="num">延迟</th><th>来源</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.id" class="event-row">
          <td class="mono">{{ fmtTime(row.time) }}</td>
          <td>{{ row.software }}</td>
          <td><NTag size="tiny" type="info" :bordered="false">{{ row.upstream }}</NTag></td>
          <td class="mono">{{ row.model }}</td>
          <td>
            <NTag size="tiny" :type="row.ok ? 'success' : 'error'">{{ row.ok ? '成功' : '失败' }}</NTag>
          </td>
          <td>{{ row.category ?? '—' }}</td>
          <td class="num">{{ row.tokens_in === null ? '—' : fmtTokens(row.tokens_in) }}</td>
          <td class="num">{{ row.tokens_out === null ? '—' : fmtTokens(row.tokens_out) }}</td>
          <td class="num">{{ row.latency_ms === null ? '—' : `${row.latency_ms}ms` }}</td>
          <td class="mono">{{ row.source }}</td>
        </tr>
      </tbody>
    </table>
    </div>
  </div>
</template>
