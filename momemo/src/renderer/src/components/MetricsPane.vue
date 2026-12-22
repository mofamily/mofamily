<script setup lang="ts">
// 右栏 · 库况：四个关键数字（总数/待索引/待仲裁/归档）一眼定况。
// 独立加载，采集完成后由 App 调 refresh() 同步。
import { onMounted, ref } from 'vue';
import { momemoApi, type ConflictView, type Stats } from '../api.ts';

const stats = ref<(Stats & { pending?: number }) | null>(null);
const conflicts = ref<ConflictView[]>([]);
const error = ref('');

async function refresh(): Promise<void> {
  try {
    const [st, conflictList, pending] = await Promise.all([
      momemoApi.stats(),
      momemoApi.conflictsList(),
      momemoApi.pendingCount(),
    ]);
    st.pending = pending;
    stats.value = st;
    conflicts.value = conflictList;
  } catch (e) {
    error.value = (e as Error).message;
  }
}

onMounted(refresh);

defineExpose({ refresh });
</script>

<template>
  <section class="pane metrics-pane" data-pane="metrics">
    <div class="pane-head">
      <h3>库况</h3>
    </div>
    <div class="pane-body">
      <p v-if="error" class="error">{{ error }}</p>
      <div v-if="stats" class="metric-grid">
        <div class="metric"><div class="v">{{ stats.total }}</div><div class="k">记忆总数</div></div>
        <div class="metric"><div class="v">{{ stats.pending ?? 0 }}</div><div class="k">待索引</div></div>
        <div class="metric"><div class="v">{{ conflicts.length }}</div><div class="k">待仲裁</div></div>
        <div class="metric"><div class="v">{{ stats.archived ?? 0 }}</div><div class="k">归档</div></div>
      </div>
      <p class="metric-hint">软件覆盖：{{ Object.keys(stats?.bySoftware ?? {}).length || 0 }} 个（WorkBuddy / 墨坊 / Trae / Qoder…）</p>
    </div>
  </section>
</template>

<style>
/* 库况卡（右栏）：2×2 大数字 */
.metrics-pane { display: flex; flex-direction: column; }
.metrics-pane .metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.metrics-pane .metric { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; }
.metrics-pane .metric .v { font-size: 24px; line-height: 1.25; font-weight: 700; font-variant-numeric: tabular-nums; }
.metrics-pane .metric .k { font-size: 12px; color: var(--muted); }
.metrics-pane .metric-hint { color: var(--muted); font-size: 12px; margin: 10px 0 0; }
</style>
