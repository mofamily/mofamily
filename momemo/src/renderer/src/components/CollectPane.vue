<script setup lang="ts">
// 左栏 · 采集控制：采集/停止（硬中断）+ 进度流动条纹 + 数据源开关 + 采集设置。
// 采集完成后 emit('collected')，App 转发给浏览/库况卡刷新——单页各卡共享同一轮结果。
// 布局铁律：滚动只发生在 .pane-body（卡片内容区），栏与页面不滚动。

import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { NButton, NSwitch } from 'naive-ui';
import { momemoApi, type CollectProgress, type SourceRun, type SourceStatus } from '../api.ts';

const emit = defineEmits<{ collected: [] }>();

const sources = ref<SourceStatus[]>([]);
const collecting = ref(false);
const progress = ref<CollectProgress | null>(null);
let disposeProgress = () => {};
const progressText = computed(() => {
  const p = progress.value;
  if (!p) return '';
  const stages: Record<string, string> = { probing: '检测数据源', reading: '读取记忆', indexing: '建立索引', retrying: '补建索引', finishing: '冲突检测与归档' };
  const count = p.total === undefined ? '' : ` ${p.completed}/${p.total}`;
  return `${stages[p.stage] ?? p.stage}${p.source ? ` · ${p.source}` : ''}${count}`;
});
const note = ref('');
const error = ref('');
const lastRun = ref<SourceRun[] | null>(null);
const autoCollect = ref(true);
const intervalMinutes = ref(30);
const collectSources = ref<Record<string, boolean>>({});
const savingSource = ref('');

const SOURCE_PATHS: Record<string, string> = {
  workbuddy: '~/.workbuddy',
  trae: '~/.trae-cn/memory',
  qoder: '.qoder-cn / .qoder',
  mofang: '~/.mofang/sessions.db',
};

function sourceStateText(s: SourceStatus): string {
  if (s.enabled && s.available) return '已启用';
  if (s.enabled && !s.available) return '源目录未找到';
  return '未启用';
}

function shortTime(iso: string | null): string {
  if (!iso) return '未采集';
  return iso.slice(5, 16).replace('T', ' ');
}

async function refresh(): Promise<void> {
  try {
    const [sourceList, settings] = await Promise.all([
      momemoApi.sourcesStatus(),
      momemoApi.settingsGet(),
    ]);
    sources.value = sourceList;
    autoCollect.value = settings.autoCollect;
    intervalMinutes.value = settings.collectIntervalMinutes;
    collectSources.value = { ...settings.collectSources };
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function collect(): Promise<void> {
  collecting.value = true;
  error.value = '';
  try {
    const result = await momemoApi.collect();
    lastRun.value = result.perSource ?? null;
    if (result.canceled) {
      note.value = '采集已停止；已完成写入的批次已保留，待索引条目将在下轮重试。';
    } else {
      const failed = (result.perSource ?? []).filter(s => s.error && s.error !== 'unavailable');
      note.value = `采集 ${result.collected} 条：新增 ${result.added} · 更新 ${result.updated} · 已索引 ${result.indexed}` +
        (result.pendingAfter > 0 ? `（索引待补 ${result.pendingAfter} 条，下轮自动重试）` : '') +
        (failed.length ? `；失败源：${failed.map(s => s.source).join('、')}` : '');
    }
    await refresh();
    emit('collected');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    collecting.value = false;
    progress.value = null;
  }
}

// 源开关（V17）：切源即写 settings——下一轮采集生效（collectors 工厂每轮求值）
async function toggleSource(id: string, enabled?: boolean): Promise<void> {
  const nextEnabled = enabled ?? !collectSources.value[id];
  savingSource.value = id;
  error.value = '';
  try {
    const next = { ...collectSources.value, [id]: nextEnabled };
    const saved = await momemoApi.settingsSet({ collectSources: next });
    collectSources.value = { ...saved.collectSources };
    note.value = `源开关已保存：${saved.collectSources[id] ? '开启' : '关闭'}（下次采集生效）`;
    await refresh();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    savingSource.value = '';
  }
}

async function saveSettings(): Promise<void> {
  error.value = '';
  try {
    const saved = await momemoApi.settingsSet({
      autoCollect: autoCollect.value,
      collectIntervalMinutes: intervalMinutes.value,
    });
    autoCollect.value = saved.autoCollect;
    intervalMinutes.value = saved.collectIntervalMinutes;
    note.value = `设置已保存：自动采集${saved.autoCollect ? '开' : '关'}，间隔 ${saved.collectIntervalMinutes} 分钟`;
  } catch (e) {
    error.value = (e as Error).message;
  }
}

onMounted(async () => {
  disposeProgress = momemoApi.onCollectProgress(p => {
    progress.value = p;
    if (p.stage === 'finishing' && p.total === 1 && p.completed === 1) {
      collecting.value = false;
      progress.value = null;
    }
  });
  try {
    const status = await momemoApi.collectProgress();
    collecting.value = status.active;
    progress.value = status.progress;
  } catch { /* 桥异常时仍可取数 */ }
  await refresh();
});
onBeforeUnmount(() => disposeProgress());

defineExpose({ refresh });
</script>

<template>
  <section class="pane collect-pane" data-pane="collect">
    <div class="pane-head">
      <h3>采集</h3>
      <NButton v-if="!collecting" type="primary" size="small" @click="collect">采集全部启用源</NButton>
      <NButton v-else type="warning" size="small" @click="momemoApi.collectCancel()">停止采集</NButton>
    </div>
    <div class="pane-body">
      <div v-if="collecting" class="flow-track" role="status" :title="progressText"><i /></div>
      <p v-if="collecting" class="progress-line" role="status">{{ progressText }}</p>
      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="note" class="ok">{{ note }}</p>
      <p v-if="lastRun" class="last-run">
        上一轮：{{ lastRun.filter(s => !s.error || s.error !== 'unavailable').length }} 源 ·
        新增 {{ lastRun.reduce((n, s) => n + s.added, 0) }} ·
        更新 {{ lastRun.reduce((n, s) => n + s.updated, 0) }}
      </p>

      <!-- 数据源：一源一行，开关点行即切 -->
      <div class="src-list">
        <div v-for="s in sources" :key="s.id" class="src-row" :class="{ on: s.enabled && s.available, ghost: !s.enabled }"
          :data-source="s.id" :title="`${SOURCE_PATHS[s.id] ?? s.id} · ${sourceStateText(s)} · 最近采集 ${shortTime(s.lastCollectedAt)}`">
          <span class="dot" />
          <span class="name">{{ s.name }}</span>
          <span class="count mono">{{ s.count }}</span>
          <NSwitch :value="s.enabled" size="small" :loading="savingSource === s.id"
            :title="s.enabled ? '点击关闭该源' : '点击启用该源'"
            @update:value="(on: boolean) => toggleSource(s.id, on)" />
        </div>
      </div>

      <!-- 采集设置：改完即存并重启调度 -->
      <div class="collect-settings">
        <div class="setting-row">
          <label class="row-name"><input v-model="autoCollect" type="checkbox" data-setting="auto" @change="saveSettings" /> 自动采集</label>
        </div>
        <div class="setting-row">
          <label class="row-name">间隔</label>
          <span class="row-value"><input v-model.number="intervalMinutes" type="number" min="5" max="1440"
            class="interval-input" data-setting="interval" @change="saveSettings" /> 分钟（5~1440）</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style>
/* 采集控制卡（左栏）：动作行 + 流动条纹 + 源行 + 设置行 */
.collect-pane { display: flex; flex-direction: column; height: 100%; }
.collect-pane .flow-track { width: 100%; height: 5px; border-radius: 999px; background: var(--line); overflow: hidden; margin-bottom: 8px; }
.collect-pane .flow-track i { display: block; height: 100%; width: 40%; border-radius: 999px; background: var(--primary); animation: momemo-flow 1.1s ease-in-out infinite; }
@keyframes momemo-flow { 0% { transform: translateX(-100%); } 100% { transform: translateX(260%); } }
.collect-pane .progress-line { color: var(--muted); font-size: 12px; margin: 0 0 6px; }
.collect-pane .last-run { color: var(--muted); font-size: 12px; margin: 0 0 6px; }
.collect-pane .src-list { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
.collect-pane .src-row {
  display: flex; align-items: center; gap: 8px; padding: 9px 12px;
  border: 1px solid var(--line); border-radius: 12px; background: var(--panel);
}
.collect-pane .src-row.ghost { opacity: .65; }
.collect-pane .src-row .dot { width: 8px; height: 8px; border-radius: 999px; background: #9AA39D; flex: none; }
.collect-pane .src-row.on .dot { background: #2E9E72; box-shadow: 0 0 0 3px rgba(46, 158, 114, .13); }
.collect-pane .src-row .name { font-weight: 650; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.collect-pane .src-row .count { margin-left: auto; color: var(--muted); font-size: 12px; }
.collect-pane .collect-settings { margin-top: 12px; border-top: 1px dashed var(--line); padding-top: 6px; }
.collect-pane .setting-row { display: flex; align-items: center; gap: 10px; padding: 6px 0; font-size: 13px; }
.collect-pane .row-name { font-weight: 600; display: flex; align-items: center; gap: 6px; cursor: pointer; }
.collect-pane .row-value { color: var(--muted); font-size: 12px; }
.collect-pane .interval-input { width: 56px; padding: 3px 7px; border: 1px solid var(--line); border-radius: 6px; font-size: 12px; background: var(--panel); color: var(--ink); }
</style>
