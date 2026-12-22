<script setup lang="ts">
// 记忆树（T1.5）：软件→项目→条目三级导航 + 详情面板。
// 数据：store.list 全量（万级起步足够）；原生 details 折叠，零额外依赖。

import { ref, computed, onMounted } from 'vue';
import { NButton, NTag, NEmpty } from 'naive-ui';
import { momemoApi, type EntryView } from '../api.ts';

const entries = ref<EntryView[]>([]);
const selected = ref<EntryView | null>(null);
const loading = ref(false);
const error = ref('');
const expanded = ref<Record<string, boolean>>({});
const pageSize = 500;
const hasMore = ref(false);
const loadingMore = ref(false);

interface ProjectNode { project: string; label: string; entries: EntryView[] }

/** 分组展示名：有可读项目名用可读名，否则回退 project 标识（分组键始终是 project）。 */
function projectLabel(entry: Pick<EntryView, 'project' | 'project_label'>): string {
  return entry.project_label?.trim() || entry.project;
}
interface SoftwareNode { software: string; entries: EntryView[]; projects: ProjectNode[] }

const tree = computed<SoftwareNode[]>(() => {
  const bySoftware = new Map<string, Map<string, EntryView[]>>();
  for (const entry of entries.value) {
    let byProject = bySoftware.get(entry.software);
    if (!byProject) { byProject = new Map(); bySoftware.set(entry.software, byProject); }
    const list = byProject.get(entry.project) ?? [];
    list.push(entry);
    byProject.set(entry.project, list);
  }
  return [...bySoftware.entries()].map(([software, byProject]) => ({
    software,
    entries: [...byProject.values()].flat(),
    projects: [...byProject.entries()]
      .map(([project, list]) => ({ project, label: list.length ? projectLabel(list[0]) : project, entries: list }))
      .sort((a, b) => a.project.localeCompare(b.project)),
  })).sort((a, b) => a.software.localeCompare(b.software));
});

async function refresh(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const page = await momemoApi.list({ limit: pageSize });
    entries.value = page;
    hasMore.value = page.length === pageSize;
    // 刷新后已选条目可能不存在了（归档/库重建）——摘除悬空详情
    if (selected.value && !entries.value.some(e => e.id === selected.value!.id)) selected.value = null;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

async function loadMore(): Promise<void> {
  loadingMore.value = true;
  error.value = '';
  try {
    const page = await momemoApi.list({ limit: pageSize, offset: entries.value.length });
    entries.value.push(...page);
    hasMore.value = page.length === pageSize;
  } catch (e) { error.value = (e as Error).message; }
  finally { loadingMore.value = false; }
}

function toggle(key: string): void {
  expanded.value[key] = !expanded.value[key];
}

function isExpanded(key: string, count: number): boolean {
  return expanded.value[key] ?? count <= 5; // 默认：小分组展开，大分组收起
}

onMounted(refresh);
</script>

<template>
  <div class="tree-page">
    <div class="tree-toolbar">
      <span class="tree-hint">软件 → 项目 → 条目，点条目看全文</span>
      <NButton size="tiny" :loading="loading" @click="refresh">刷新</NButton>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <NEmpty v-if="!tree.length && !loading" description="还没有记忆——点左侧「采集全部启用源」开始" />
    <div v-else class="layout">
      <div class="tree">
        <details v-for="sw in tree" :key="sw.software" class="node sw" :open="isExpanded('sw:' + sw.software, sw.entries.length)"
          @toggle="toggle('sw:' + sw.software)">
          <summary>{{ sw.software }} <span class="count">{{ sw.entries.length }}</span></summary>
          <details v-for="pj in sw.projects" :key="pj.project" class="node pj"
            :open="isExpanded(`pj:${sw.software}:${pj.project}`, pj.entries.length)"
            @toggle="toggle(`pj:${sw.software}:${pj.project}`)">
            <summary>{{ pj.label }} <span class="count">{{ pj.entries.length }}</span></summary>
            <ul>
              <li v-for="e in pj.entries" :key="e.id" class="entry" :class="{ picked: selected?.id === e.id }"
                @click="selected = e">
                <NTag size="tiny" :type="e.confidence === 'high' ? 'success' : 'warning'">{{ e.confidence }}</NTag>
                <span class="content">{{ e.content }}</span>
                <span class="time">{{ e.time.slice(0, 10) }}</span>
              </li>
            </ul>
          </details>
        </details>
        <NButton v-if="hasMore" size="small" :loading="loadingMore" @click="loadMore">加载更多（已加载 {{ entries.length }} 条）</NButton>
      </div>

      <aside v-if="selected" class="detail">
        <h3>条目详情</h3>
        <p class="meta">
          <NTag size="small" :type="selected.confidence === 'high' ? 'success' : 'warning'">{{ selected.confidence }}</NTag>
          <span>{{ selected.software }} · {{ projectLabel(selected) }} · {{ selected.time.slice(0, 19).replace('T', ' ') }}</span>
        </p>
        <pre class="content-full">{{ selected.content }}</pre>
        <p class="source mono" :title="selected.source_path">来源: {{ selected.source_path || '（无溯源路径）' }}</p>
      </aside>
    </div>
  </div>
</template>

<style>
/* 记忆层级（浏览卡子视图）：撑满父容器高度，内部滚动 */
.tree-page { height: 100%; display: flex; flex-direction: column; min-height: 0; }
.tree-page .tree-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 6px; flex-shrink: 0; }
.tree-page .tree-hint { color: var(--muted); font-size: 12px; }
.tree-page .layout { display: flex; gap: 16px; align-items: stretch; flex: 1; min-height: 0; }
.tree-page .tree { flex: 1; min-width: 0; overflow-y: auto; overscroll-behavior: contain; }
.tree-page .node { margin: 4px 0; }
.tree-page .node summary { cursor: pointer; font-weight: 600; padding: 4px 0; }
.tree-page .node.pj summary { font-weight: 500; padding-left: 12px; }
.tree-page .node.pj ul { padding-left: 24px; list-style: none; margin: 0; }
.tree-page .count { color: var(--muted); font-size: 12px; font-weight: 400; margin-left: 4px; }
.tree-page .entry { cursor: pointer; padding: 8px 10px; border-radius: 9px; display: flex; align-items: center; gap: 8px; min-width: 0; }
.tree-page .entry:hover { background: var(--surface-hover); }
.tree-page .entry.picked { background: var(--primary-weak); }
.tree-page .entry .content { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ink2); }
.tree-page .entry .time { flex-shrink: 0; color: var(--muted); font-size: 11px; }
.tree-page .detail { width: 380px; flex-shrink: 0; border: 1px solid var(--line); border-radius: 14px; padding: 16px; background: var(--panel); box-shadow: var(--panel-shadow); display: flex; flex-direction: column; overflow: hidden; }
.tree-page .detail h3 { margin: 0 0 10px; font-size: 14px; flex-shrink: 0; }
.tree-page .meta { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); margin: 0 0 10px; flex-shrink: 0; }
.tree-page .content-full { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 13px; line-height: 1.7; background: var(--panel2); color: var(--ink2); border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin: 0 0 8px; flex: 1; overflow-y: auto; min-height: 0; }
.tree-page .source { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.tree-page .mono { font-family: Consolas, monospace; }
</style>
