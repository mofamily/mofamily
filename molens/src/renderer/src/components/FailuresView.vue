<script setup lang="ts">
// 失败明细（T3.1）：时间/渠道/模型/分类/延迟——回答「刚才那次失败是哪个渠道的锅」。

import { ref, onMounted } from 'vue';
import { NButton, NTag, NSelect, NEmpty } from 'naive-ui';
import { molensApi, fmtTime, type EventRowView } from '../api.ts';

const days = ref<number>(7);
const rows = ref<EventRowView[]>([]);
const loading = ref(false);
const error = ref('');

const DAYS_OPTIONS = [
  { label: '今日（1 天）', value: 1 },
  { label: '近 7 天', value: 7 },
  { label: '近 30 天', value: 30 },
  { label: '近 90 天', value: 90 },
];

const CATEGORY_LABEL: Record<string, string> = {
  timeout: '超时',
  ratelimit: '限流',
  rejected: '拒绝',
  network: '网络',
  other: '其他',
};

function categoryType(category: string | null): 'warning' | 'error' | 'default' {
  if (category === 'timeout' || category === 'network') return 'warning';
  if (category === 'ratelimit' || category === 'rejected') return 'error';
  return 'default';
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    rows.value = await molensApi.failures(days.value);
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

onMounted(load);
</script>

<template>
  <div class="failures-view">
    <div class="view-head">
      <h2>失败明细</h2>
      <div class="head-actions">
        <NSelect :value="days" size="small" :options="DAYS_OPTIONS" style="width: 140px" @update:value="changeDays" />
        <NButton size="small" :loading="loading" @click="load">刷新</NButton>
      </div>
    </div>
    <p class="stats-line mono">窗口内失败 {{ rows.length }} 条（错误分类来自墨桥钩子的归一化结果）</p>
    <p v-if="error" class="error">{{ error }}</p>

    <NEmpty v-if="!rows.length && !loading" description="窗口内没有失败——保持就好" />
    <div v-else class="section-card">
    <ul class="failure-list">
      <li v-for="row in rows" :key="row.id" class="failure-row">
        <div class="failure-head">
          <NTag size="small" :type="categoryType(row.category)">
            {{ CATEGORY_LABEL[row.category ?? 'other'] ?? row.category ?? '其他' }}
          </NTag>
          <span class="failure-time mono">{{ fmtTime(row.time) }}</span>
          <NTag size="small" type="info" :bordered="false">{{ row.upstream }}</NTag>
          <span class="failure-model mono">{{ row.model }}</span>
          <span class="spacer" />
          <span class="failure-meta">{{ row.software }} · {{ row.latency_ms === null ? '延迟未知' : `${row.latency_ms}ms` }}</span>
        </div>
        <p class="failure-detail mono">id {{ row.id.slice(0, 16) }} · source {{ row.source }}</p>
      </li>
    </ul>
    </div>
  </div>
</template>

<style>
.failures-view .failure-list { list-style: none; margin: 0; padding: 0; }
.failures-view .failure-row { padding: 10px 4px; border-bottom: 1px solid var(--border-soft); }
.failures-view .failure-head { display: flex; align-items: center; gap: 10px; }
.failures-view .failure-time { color: var(--text-faint); }
.failures-view .failure-model { font-size: 13px; color: var(--text-secondary); }
.failures-view .failure-meta { font-size: 12px; color: var(--text-faint); }
.failures-view .failure-detail { margin: 4px 0 0; color: var(--text-muted); font-size: 11px; }
</style>
