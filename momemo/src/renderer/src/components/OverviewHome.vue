<script setup lang="ts">
// 中栏 · 记忆浏览卡（V18 单页工作台版）：四个子视图合一（记忆条目 / 记忆层级 / 记忆包 / 冲突仲裁），
// naive-ui NTabs 页内切换（不再是独立页签）。勾选导出/写回（M3/M5/T5.1）在条目视图；
// 冲突仲裁（T5.2）独立视图；层级视图复用 MemoryTree（软件→项目→条目 + 详情）。
// 采集动作与源开关在左栏 CollectPane——采集完成后由 App 调 refresh()。

import { onMounted, ref } from 'vue';
import { NButton, NTag, NEmpty, NCheckboxGroup, NCheckbox, NPopconfirm, NModal } from 'naive-ui';
import {
  momemoApi, type EntryView, type PackSummary, type ConflictView,
} from '../api.ts';
import MemoryTree from './MemoryTree.vue';
import SearchPage from './SearchPage.vue';

const entries = ref<EntryView[]>([]);
const packs = ref<PackSummary[]>([]);
const conflicts = ref<ConflictView[]>([]);
const note = ref('');
const error = ref('');
// 导出（M3/T3.1）与写回（M5/T5.1）：共用同一组勾选
const selectedIds = ref<string[]>([]);
const exporting = ref(false);
const writingBack = ref(false);
// 条目详情（点击卡片展示全文）
const detail = ref<EntryView | null>(null);
// 记忆包详情（点击卡片展示内容）
const packDetail = ref<{ project: string; content: string } | null>(null);
async function viewPack(p: PackSummary): Promise<void> {
  try {
    const content = await momemoApi.exportsRead(p.file);
    packDetail.value = { project: p.project, content };
  } catch (e) {
    note.value = `读取失败：${(e as Error).message}`;
  }
}
// 页内子视图（naive NTabs）：entries / tree / packs / conflicts
const activeTab = ref<'entries' | 'tree' | 'packs' | 'conflicts'>('entries');
// 浏览/检索切换（替代外层 Browser/Search tab）
const viewMode = ref<'browse' | 'search'>('browse');

async function refresh(): Promise<void> {
  try {
    const [list, packList, conflictList] = await Promise.all([
      momemoApi.list({ limit: 50 }),
      momemoApi.exportsList(),
      momemoApi.conflictsList(),
    ]);
    entries.value = list;
    packs.value = packList;
    conflicts.value = conflictList;
    // 刷新后勾选与详情里已不存在的条目自动摘除
    const ids = new Set(list.map(e => e.id));
    selectedIds.value = selectedIds.value.filter(id => ids.has(id));
    if (detail.value && !ids.has(detail.value.id)) detail.value = null;
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function exportSelected(): Promise<void> {
  if (!selectedIds.value.length) {
    note.value = '先勾选要导出的记忆条目。';
    return;
  }
  exporting.value = true;
  error.value = '';
  try {
    const result = await momemoApi.exportPack({ ids: selectedIds.value });
    note.value = `已导出 ${result.count} 条记忆包（${result.project}）→ ${result.file}`;
    await refresh();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    exporting.value = false;
  }
}

// 写回（M5/T5.1）：勾选条目 → owner 区块幂等替换回源文件（首次自动 .bak）
async function writebackSelected(): Promise<void> {
  if (!selectedIds.value.length) {
    note.value = '先勾选要写回的记忆条目。';
    return;
  }
  writingBack.value = true;
  error.value = '';
  try {
    const result = await momemoApi.writeback(selectedIds.value);
    if (!result.ok) {
      error.value = `写回失败：${result.error ?? '未知'}`;
    } else {
      note.value = `已写回 ${result.entryCount} 条 → ${result.files.length} 个文件` +
        (result.backedUp.length ? `（首次备份 .bak ×${result.backedUp.length}）` : '') +
        (result.skipped.length ? `；跳过 ${result.skipped.length} 条` : '');
    }
    await refresh();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    writingBack.value = false;
  }
}

// 冲突仲裁（M5/T5.2）：合并=归档重复方；丢弃=仅关闭队列项
const resolving = ref('');
async function resolve(id: string, action: 'merged' | 'discarded'): Promise<void> {
  resolving.value = id;
  error.value = '';
  try {
    const result = await momemoApi.conflictsResolve({ id, action });
    note.value = result.resolved
      ? (action === 'merged' ? '已合并：重复条目移入归档区' : '已丢弃：关闭队列项（两条都保留）')
      : '该项已被处理过';
    await refresh();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    resolving.value = '';
  }
}

function showDetail(e: EntryView): void {
  detail.value = detail.value?.id === e.id ? null : e;
}

onMounted(refresh);

defineExpose({ refresh });
</script>

<template>
  <section class="pane browser-pane" data-pane="browser">
    <div class="pane-head">
      <h3>{{ viewMode === 'search' ? '检索' : '记忆浏览' }}</h3>
      <div class="head-actions">
        <template v-if="viewMode === 'browse' && activeTab === 'entries'">
          <NButton size="small" :loading="exporting" :disabled="!selectedIds.length" data-action="export" @click="exportSelected">
            导出勾选（{{ selectedIds.length }}）
          </NButton>
          <NPopconfirm @positive-click="writebackSelected">
            <template #trigger>
              <NButton size="small" :loading="writingBack" :disabled="!selectedIds.length" data-action="writeback">
                写回勾选（{{ selectedIds.length }}）
              </NButton>
            </template>
            <template #default>将勾选条目写回 WorkBuddy 记忆文件或墨坊记忆库。墨坊数据库需完全退出后写入，确认继续？</template>
          </NPopconfirm>
        </template>
        <NButton size="small" quaternary :type="viewMode === 'search' ? 'primary' : 'default'" @click="viewMode = viewMode === 'search' ? 'browse' : 'search'">
          {{ viewMode === 'search' ? '记忆浏览' : '检索' }}
        </NButton>
      </div>
    </div>
    <div class="pane-body">
      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="note" class="ok">{{ note }}</p>

      <!-- 检索模式：直接展示 SearchPage -->
      <SearchPage v-if="viewMode === 'search'" class="search-slot" />

      <!-- 浏览模式：四个子视图 -->
      <template v-else>
      <div class="sub-tabs">
        <button v-for="t in [{k:'entries',l:'记忆条目'},{k:'tree',l:'记忆层级'},{k:'packs',l:'记忆包'},{k:'conflicts',l:'冲突仲裁'}]" :key="t.k" class="sub-tab" :class="{active: activeTab===t.k}" @click="activeTab=t.k">{{ t.l }}<span v-if="t.k==='conflicts'&&conflicts.length" class="badge">{{conflicts.length}}</span></button>
      </div>
      <div class="sub-content">
        <!-- 记忆条目 -->
        <div v-if="activeTab==='entries'" class="entries-view">
          <NEmpty v-if="!entries.length" description="还没有记忆——点左侧「采集全部启用源」开始" />
          <NCheckboxGroup v-else v-model:value="selectedIds">
            <p class="panel-hint">最新 50 条 · 勾选可导出记忆包 / 写回源文件 · 点卡片看全文</p>
            <div class="entries-layout">
              <div class="entry-grid">
                <div v-for="e in entries" :key="e.id" class="item-card" :class="{ opened: detail?.id === e.id }"
                  :data-entry="e.id" @click="showDetail(e)">
                  <div class="head" @click.stop>
                    <NCheckbox :value="e.id" />
                    <NTag size="small" :bordered="false" class="chip brand">{{ e.software }}</NTag>
                    <span class="chip">{{ e.project_label || e.project }}</span>
                    <span class="spacer" />
                    <span class="time">{{ e.time.slice(0, 10) }}</span>
                  </div>
                  <div class="body">{{ e.content.slice(0, 120) }}</div>
                  <div class="foot">
                    <NTag size="tiny" :type="e.confidence === 'high' ? 'success' : e.confidence === 'low' ? 'default' : 'warning'">
                      {{ e.confidence }}
                    </NTag>
                    <span class="foot-hint">{{ detail?.id === e.id ? '点击收起' : '点击看全文' }}</span>
                  </div>
                </div>
              </div>
              <aside v-if="detail" class="detail">
                <div class="detail-head">
                  <NTag size="small" :bordered="false" class="chip brand">{{ detail.software }}</NTag>
                  <span class="chip">{{ detail.project_label || detail.project }}</span>
                  <span class="time">{{ detail.time.replace('T', ' ').slice(0, 16) }}</span>
                  <span class="spacer" />
                  <NButton size="tiny" quaternary @click="detail = null">关闭</NButton>
                </div>
                <pre class="detail-body">{{ detail.content }}</pre>
                <p class="detail-src mono">{{ detail.source_path }}</p>
              </aside>
            </div>
          </NCheckboxGroup>
        </div>

        <!-- 记忆层级 -->
        <div v-else-if="activeTab==='tree'" class="tree-view">
          <MemoryTree />
        </div>

        <!-- 记忆包 -->
        <div v-else-if="activeTab==='packs'" class="packs-view">
          <NEmpty v-if="!packs.length" description="还没有导出——在「记忆条目」勾选后点「导出勾选」" />
          <div v-else class="pack-grid">
            <div v-for="p in packs" :key="p.file" class="item-card pack-card" @click="viewPack(p)">
              <div class="head">
                <NTag size="small" :bordered="false" class="chip brand">记忆包</NTag>
                <span class="chip">{{ p.project }}</span>
                <span class="spacer" />
                <span class="time">{{ p.exportedAt.slice(0, 16).replace('T', ' ') }}</span>
              </div>
              <div class="body mono">{{ p.name }}</div>
              <div class="foot"><span>{{ p.count }} 条</span><span class="dim">点击查看</span></div>
            </div>
          </div>
        </div>

        <!-- 冲突仲裁 -->
        <div v-else class="conflicts-view">
          <NEmpty v-if="!conflicts.length" description="没有待仲裁的冲突（同项目高相似才会入队）" />
          <div v-else class="conflict-list">
            <div v-for="c in conflicts" :key="c.id" class="conflict-card">
              <div class="head">
                <NTag size="small" type="warning">相似度 {{ (c.score * 100).toFixed(1) }}%</NTag>
                <span class="chip">{{ c.project }}</span>
                <span class="spacer" />
                <span class="time">{{ c.createdAt.slice(0, 10) }}</span>
              </div>
              <div class="conflict-bodies">
                <div class="conflict-side">
                  <b>保留</b>
                  <p>{{ c.keep?.content?.slice(0, 200) }}</p>
                </div>
                <div class="conflict-side">
                  <b>重复</b>
                  <p>{{ c.dup?.content?.slice(0, 200) }}</p>
                </div>
              </div>
              <div class="acts">
                <NButton size="small" type="primary" :loading="resolving === c.id" @click="resolve(c.id, 'merged')">合并（归档重复方）</NButton>
                <NButton size="small" :disabled="resolving === c.id" @click="resolve(c.id, 'discarded')">丢弃（关闭队列项）</NButton>
              </div>
            </div>
          </div>
        </div>
      </div>
      </template>
    </div>

    <!-- 记忆包详情弹窗（放在 NTabs 外面，避免 NTabPane 渲染问题） -->
    <NModal :show="packDetail !== null" preset="card" :title="`记忆包 · ${packDetail?.project ?? ''}`" style="width: 600px" @update:show="(v: boolean) => { if (!v) packDetail = null }">
      <pre v-if="packDetail" class="pack-content">{{ packDetail.content }}</pre>
    </NModal>
  </section>
</template>

<style>
/* 记忆浏览卡（中栏主体）：自实现 tab + 卡内滚动 */
.browser-pane { display: flex; flex-direction: column; height: 100%; }
.browser-pane .pane-head { flex-shrink: 0; background: var(--panel-glass); border-bottom: 1px solid var(--line); }
.browser-pane .head-actions { display: flex; gap: 8px; align-items: center; }
.browser-pane .pane-body { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.browser-pane .search-slot { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.browser-pane .search-slot > .search-pane { flex: 1; min-height: 0; }
/* 子 tab 按钮 */
.browser-pane .sub-tabs { display: flex; gap: 4px; padding: 8px 0; flex-shrink: 0; border-bottom: 1px solid var(--line); }
.browser-pane .sub-tab { padding: 5px 14px; border: 1px solid var(--line); border-radius: 999px; background: transparent; color: var(--muted); font-size: 12px; cursor: pointer; transition: all .15s; }
.browser-pane .sub-tab:hover { color: var(--ink); }
.browser-pane .sub-tab.active { background: var(--primary-weak); color: var(--primary); border-color: var(--primary); font-weight: 600; }
.browser-pane .sub-tab .badge { display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; border-radius: 999px; background: #d8a020; color: #fff; font-size: 10px; margin-left: 4px; padding: 0 4px; }
/* 子内容区：撑满剩余高度 */
.browser-pane .sub-content { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
/* 条目布局：左侧网格 + 右侧详情（flex 撑满高度） */
.browser-pane .entries-view { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.browser-pane .entries-layout { display: flex; gap: 14px; flex: 1; min-height: 0; }
.browser-pane .entry-grid { flex: 1; min-width: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(238px, 1fr)); gap: 12px; align-content: start; overflow-y: auto; overscroll-behavior: contain; padding-right: 4px; }
.browser-pane .pack-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(238px, 1fr)); gap: 12px; overflow-y: auto; }
.browser-pane .pack-card:hover { border-color: var(--primary); }
/* 右侧详情面板：撑满高度，内部滚动 */
.browser-pane .detail { width: 360px; flex-shrink: 0; border: 1px solid var(--line); border-radius: 12px; padding: 14px; background: var(--panel); display: flex; flex-direction: column; overflow: hidden; }
.browser-pane .detail-head { display: flex; align-items: center; gap: 7px; flex-shrink: 0; margin-bottom: 10px; }
.browser-pane .detail-body { white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: 13px; line-height: 1.7; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 12px; flex: 1; overflow-y: auto; min-height: 0; margin: 0 0 8px; }
.browser-pane .detail-src { font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
/* 记忆层级 / 记忆包 / 冲突：撑满高度，内部滚动 */
.browser-pane .tree-view, .browser-pane .packs-view, .browser-pane .conflicts-view { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.browser-pane .panel-hint { color: var(--muted); font-size: 12px; margin: 0 0 10px; }
.browser-pane .item-card {
  min-width: 0; border: 1px solid var(--line); border-radius: 12px; padding: 13px 14px;
  display: flex; flex-direction: column; gap: 8px; background: var(--panel);
  cursor: pointer; text-align: left; transition: border-color .15s ease, background .15s ease;
}
.browser-pane .item-card:hover { border-color: color-mix(in srgb, var(--primary) 42%, var(--line)); }
.browser-pane .item-card.opened { border-color: var(--primary); background: var(--primary-weak); }
.browser-pane .item-card .head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.browser-pane .item-card .spacer { flex: 1; }
.browser-pane .chip {
  min-width: 0; max-width: 46%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  background: var(--panel2); color: var(--ink2); border: 1px solid var(--line); border-radius: 999px;
  padding: 2px 9px; font-size: 11px;
}
.browser-pane .chip.brand { max-width: none; background: var(--primary-weak); color: var(--primary); border-color: transparent; }
.browser-pane .item-card .body {
  font-size: 12px; color: var(--ink2); line-height: 1.65; min-height: 40px;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
.browser-pane .item-card .foot { display: flex; align-items: center; justify-content: space-between; }
.browser-pane .foot-hint { color: var(--muted); font-size: 11px; }
.browser-pane .body.mono, .mono { font-family: Consolas, monospace; font-size: 12px; }
.browser-pane .time { color: var(--muted); font-size: 11px; flex-shrink: 0; }
/* 记忆包弹窗内容 */
.browser-pane .pack-content { white-space: pre-wrap; word-break: break-word; overflow-wrap: break-word; font-family: Consolas, monospace; font-size: 13px; line-height: 1.7; max-height: 60vh; overflow-y: auto; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 14px; }
/* 冲突仲裁卡 */
.browser-pane .conflict-list { display: flex; flex-direction: column; gap: 8px; }
.browser-pane .conflict-card { border: 1px solid #d8c28a; border-radius: 12px; padding: 13px 14px; background: #fffdf5; }
.browser-pane .conflict-card .head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; flex-wrap: wrap; }
.browser-pane .conflict-card .spacer { flex: 1; }
.browser-pane .conflict-line { margin: 3px 0; font-size: 12px; color: var(--ink2); }
.browser-pane .conflict-line .side-label { display: inline-block; width: 34px; color: var(--muted); font-size: 11px; }
</style>
