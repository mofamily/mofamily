<script setup lang="ts">
// 中栏 · 检索卡（T2.4 标量 + T2.2 语义）：双模式切换。
//   标量 = 软件/项目/时间范围/关键词 LIKE 过滤（无模型依赖）；
//   语义 = 查询文本 → 本地 embedding → zvec 向量召回 → 标量过滤（混合检索），结果带相关度。
// 语义模式失败（模型未就位）给明确提示，可切回标量。模式切换用 naive NButton（铁律 1.2）。

import { ref, computed, onMounted } from 'vue';
import { NButton, NTag, NEmpty, NSelect, NDatePicker, NInput, NCheckbox } from 'naive-ui';
import { momemoApi, type EntryView, type SemanticHit } from '../api.ts';

const mode = ref<'scalar' | 'semantic'>('scalar');
const entries = ref<EntryView[]>([]);          // 标量结果
const hits = ref<SemanticHit[]>([]);           // 语义结果
const selected = ref<{ content: string; software: string; project: string; project_label?: string | null; time: string; confidence: string; source_path: string; score?: number } | null>(null);
const searching = ref(false);
const searched = ref(false);
const error = ref('');

// 过滤器状态（两模式共用软件/项目/归档；时间范围仅标量；关键词两模式语义不同）
const fSoftware = ref<string | null>(null);
const fProject = ref<string | null>(null);
const fRange = ref<[number, number] | null>(null);
const fKeyword = ref('');
const fIncludeArchived = ref(false);

const softwareOptions = ref<Array<{ label: string; value: string }>>([]);
const projectOptions = ref<Array<{ label: string; value: string }>>([]);

const hasFilter = computed(() => !!(fSoftware.value || fProject.value || fRange.value || fKeyword.value.trim() || fIncludeArchived.value));

async function loadOptions(): Promise<void> {
  try {
    const stats = await momemoApi.stats();
    softwareOptions.value = Object.keys(stats.bySoftware).sort().map(s => ({ label: s, value: s }));
    projectOptions.value = Object.keys(stats.byProject).sort().map(p => ({ label: p, value: p }));
  } catch { /* 选项加载失败不阻塞检索 */ }
}

function switchMode(next: 'scalar' | 'semantic'): void {
  if (mode.value === next) return;
  mode.value = next;
  if (next === 'semantic' && fKeyword.value.trim()) void search();
}

async function search(): Promise<void> {
  if (mode.value === 'scalar') return searchScalar();
  return searchSemantic();
}

async function searchScalar(): Promise<void> {
  searching.value = true;
  error.value = '';
  try {
    const range = fRange.value;
    const rows = await momemoApi.list({
      software: fSoftware.value ?? undefined,
      project: fProject.value ?? undefined,
      timeFrom: range ? new Date(range[0]).toISOString() : undefined,
      timeTo: range ? new Date(range[1] + 86_399_000).toISOString() : undefined,
      keyword: fKeyword.value.trim() || undefined,
      includeArchived: fIncludeArchived.value,
      limit: 200,
    });
    entries.value = rows;
    hits.value = [];
    selected.value = null;
    searched.value = true;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    searching.value = false;
  }
}

async function searchSemantic(): Promise<void> {
  if (!fKeyword.value.trim()) {
    error.value = '语义检索需要查询文本——描述你想找的内容即可（不必逐字匹配）。';
    return;
  }
  searching.value = true;
  error.value = '';
  try {
    const result = await momemoApi.searchSemantic(fKeyword.value.trim(), {
      project: fProject.value ?? undefined,
      software: fSoftware.value ?? undefined,
      includeArchived: fIncludeArchived.value,
      topk: 30,
    });
    hits.value = result;
    entries.value = [];
    selected.value = null;
    searched.value = true;
  } catch (e) {
    error.value = `语义检索失败: ${(e as Error).message}`;
  } finally {
    searching.value = false;
  }
}

function pickScalar(e: EntryView): void {
  selected.value = { content: e.content, software: e.software, project: e.project, project_label: e.project_label ?? null, time: e.time, confidence: e.confidence, source_path: e.source_path };
}

function pickSemantic(h: SemanticHit): void {
  selected.value = { content: h.content, software: h.software, project: h.project, project_label: h.project_label ?? null, time: h.time, confidence: h.confidence, source_path: h.source_path, score: h.score };
}

function reset(): void {
  fSoftware.value = null;
  fProject.value = null;
  fRange.value = null;
  fKeyword.value = '';
  fIncludeArchived.value = false;
  void search();
}

onMounted(() => {
  void loadOptions();
  void search(); // 默认展示最近条目——空态页面不好用
});
</script>

<template>
  <section class="pane search-pane" data-pane="search">
    <div class="pane-head">
      <h3>检索</h3>
      <div class="mode-switch" role="group" aria-label="检索模式">
        <NButton size="tiny" :type="mode === 'scalar' ? 'primary' : 'tertiary'" data-mode="scalar" @click="switchMode('scalar')">标量过滤</NButton>
        <NButton size="tiny" :type="mode === 'semantic' ? 'primary' : 'tertiary'" data-mode="semantic" @click="switchMode('semantic')">语义检索</NButton>
      </div>
    </div>
    <div class="pane-body">
      <div class="filters">
        <NSelect v-model:value="fSoftware" size="small" clearable placeholder="软件"
          :options="softwareOptions" style="width: 130px" />
        <NSelect v-model:value="fProject" size="small" clearable placeholder="项目"
          :options="projectOptions" style="width: 170px" />
        <NDatePicker v-if="mode === 'scalar'" v-model:value="fRange" size="small" type="daterange" clearable style="width: 230px" />
        <NInput v-model:value="fKeyword" size="small" clearable
          :placeholder="mode === 'scalar' ? '关键词（正文/项目/来源）' : '描述要找的内容，如：授权模式怎么配置'"
          style="width: 250px" @keyup.enter="search" />
        <NCheckbox v-model:checked="fIncludeArchived" size="small"><span class="archived">含归档</span></NCheckbox>
        <NButton size="small" type="primary" :loading="searching" data-action="search" @click="search">
          {{ mode === 'semantic' ? '语义检索' : '检索' }}
        </NButton>
        <NButton v-if="hasFilter" size="small" quaternary @click="reset">清空</NButton>
      </div>

      <p v-if="error" class="error">{{ error }}</p>
      <template v-if="mode === 'scalar'">
        <NEmpty v-if="!entries.length && searched && !searching" description="没有匹配的条目——放宽过滤条件试试" />
        <div v-else class="layout">
          <div class="results">
            <p class="count-line">命中 {{ entries.length }} 条</p>
            <ul>
              <li v-for="e in entries" :key="e.id" class="entry" :class="{ picked: selected?.content === e.content }"
                @click="pickScalar(e)">
                <NTag size="tiny" :type="e.confidence === 'high' ? 'success' : 'warning'">{{ e.confidence }}</NTag>
                <span class="project">{{ e.project_label || e.project }}</span>
                <span class="content">{{ e.content.slice(0, 90) }}</span>
                <span class="time">{{ e.time.slice(0, 10) }}</span>
              </li>
            </ul>
          </div>
          <aside v-if="selected" class="detail">
            <h3>条目详情</h3>
            <p class="meta">
              <NTag size="small" :type="selected.confidence === 'high' ? 'success' : 'warning'">{{ selected.confidence }}</NTag>
              <span>{{ selected.software }} · {{ selected.project_label || selected.project }} · {{ selected.time.slice(0, 19).replace('T', ' ') }}</span>
            </p>
            <pre class="content-full">{{ selected.content }}</pre>
            <p class="source mono" :title="selected.source_path">来源: {{ selected.source_path || '（无溯源路径）' }}</p>
          </aside>
        </div>
      </template>
      <template v-else>
        <NEmpty v-if="!hits.length && searched && !searching" description="没有语义命中的条目——换个说法试试，或先采集更多记忆" />
        <div v-else class="layout">
          <div class="results">
            <p class="count-line">语义命中 {{ hits.length }} 条（相关度 = 余弦相似度）</p>
            <ul>
              <li v-for="h in hits" :key="h.id" class="entry" :class="{ picked: selected?.content === h.content }"
                @click="pickSemantic(h)">
                <NTag size="tiny" type="info" class="score-tag"> {{ (h.score * 100).toFixed(0) }}%</NTag>
                <NTag size="tiny" :type="h.confidence === 'high' ? 'success' : 'warning'">{{ h.confidence }}</NTag>
                <span class="project">{{ h.project_label || h.project }}</span>
                <span class="content">{{ h.content.slice(0, 80) }}</span>
                <span class="time">{{ h.time.slice(0, 10) }}</span>
              </li>
            </ul>
          </div>
          <aside v-if="selected" class="detail">
            <h3>条目详情 <NTag v-if="selected.score !== undefined" size="small" type="info">相关度 {{ (selected.score * 100).toFixed(0) }}%</NTag></h3>
            <p class="meta">
              <NTag size="small" :type="selected.confidence === 'high' ? 'success' : 'warning'">{{ selected.confidence }}</NTag>
              <span>{{ selected.software }} · {{ selected.project_label || selected.project }} · {{ selected.time.slice(0, 19).replace('T', ' ') }}</span>
            </p>
            <pre class="content-full">{{ selected.content }}</pre>
            <p class="source mono" :title="selected.source_path">来源: {{ selected.source_path || '（无溯源路径）' }}</p>
          </aside>
        </div>
      </template>
    </div>
  </section>
</template>

<style>
/* 检索卡（中栏下部）：过滤器行 + 结果列表（卡内滚动） */
.search-pane { display: flex; flex-direction: column; height: 100%; }
.search-pane .mode-switch { display: flex; gap: 4px; }
.search-pane .pane-body { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
.search-pane .filters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 10px 0; border-bottom: 1px solid var(--line); flex-shrink: 0; }
.search-pane .archived { font-size: 12px; color: var(--muted); }
.search-pane .layout { display: flex; gap: 14px; flex: 1; min-height: 0; }
.search-pane .results { flex: 1; min-width: 0; overflow-y: auto; overscroll-behavior: contain; }
.search-pane .count-line { color: var(--muted); font-size: 12px; margin: 0 0 8px; }
.search-pane .results ul { list-style: none; margin: 0; padding: 0; }
.search-pane .entry { cursor: pointer; padding: 10px 12px; border-radius: 10px; display: flex; align-items: center; gap: 8px; min-width: 0; }
.search-pane .entry:hover { background: var(--surface-hover); }
.search-pane .entry.picked { background: var(--primary-weak); }
.search-pane .entry .project { flex-shrink: 0; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ink2); }
.search-pane .entry .content { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ink2); }
.search-pane .entry .time { flex-shrink: 0; color: var(--muted); font-size: 11px; }
.search-pane .score-tag { min-width: 44px; justify-content: center; }
.search-pane .detail { width: 380px; flex-shrink: 0; border: 1px solid var(--line); border-radius: 14px; padding: 16px; background: var(--panel); box-shadow: var(--panel-shadow); display: flex; flex-direction: column; overflow: hidden; }
.search-pane .detail h3 { margin: 0 0 10px; font-size: 14px; display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.search-pane .meta { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); margin: 0 0 10px; flex-shrink: 0; }
.search-pane .content-full { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 13px; line-height: 1.7; background: var(--panel2); color: var(--ink2); border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin: 0 0 8px; flex: 1; overflow-y: auto; min-height: 0; }
.search-pane .source { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.search-pane .mono { font-family: Consolas, monospace; }
</style>
