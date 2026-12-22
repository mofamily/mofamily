<script setup lang="ts">
// 左栏（V19 + Naive UI）：数据源一等公民——源卡（启停/增量扫描/浏览文件/编辑/删除三选）+
// 每卡 n-tree 文件树（任意深度折叠展开）+ 操作·变更历史（n-timeline）。
// 无源时中间主区显示首启引导；所有操作写 operation_log 并弹系统通知。
import { ref, computed, onMounted, onUnmounted, h, type VNode } from 'vue';
import { NCard, NSwitch, NButton, NModal, NEmpty, NTimeline, NTimelineItem, NTag, NDropdown, NIcon } from 'naive-ui';
import { RefreshOutline, RefreshCircleOutline, FolderOpenOutline, SettingsOutline, TrashOutline, EllipsisHorizontal } from '@vicons/ionicons5';
import { mokbApi, type KbSourceView, type TreeSourceView } from '../api.ts';
import { sources, ops, feedback, refreshSettings, refreshOps, relTime, opKindLabel, notifyDataChanged, scanningSourcePrefixes, openBrowsePanel, scanProgress, scanStoppingReset } from '../state.ts';

// 图标渲染（naive-ui 标准模式：NIcon + @vicons，零自定义样式）
function renderIcon(icon: unknown) {
  return (): VNode => h(NIcon, null, { default: () => h(icon as never) });
}
const moreOptions = [
  { label: '全量扫描（清数据重建）', key: 'full', icon: renderIcon(RefreshCircleOutline) },
  { label: '打开目录', key: 'open-dir', icon: renderIcon(FolderOpenOutline) },
  { label: '编辑', key: 'edit', icon: renderIcon(SettingsOutline) },
  { type: 'divider' as const, key: 'd1' },
  { label: '删除', key: 'delete', icon: renderIcon(TrashOutline), props: { style: { color: 'var(--danger)' } } },
];

function onMore(key: string, s: KbSourceView): void {
  if (key === 'full') {
    fullTarget.value = s;
    fullConfirmShow.value = true;
  } else if (key === 'open-dir') {
    void mokbApi.openSourceDir(s.prefix).then(r => { if (!r.ok) error.value = `打开目录失败: ${r.error ?? '未知'}`; });
  } else if (key === 'edit') {
    emit('edit', s);
  } else if (key === 'delete') {
    delTarget.value = s;
    delMode.value = 'disable';
  }
}

/** 刷新数据源列表（真机反馈 2026-12-04）：配置在 kb.db settings 表，墨渠经内核写入新源后页面无感知——重拉配置。 */
async function refreshSources(): Promise<void> {
  await refreshSettings();
  await loadTrees();
  await refreshOps();
  await feedback('数据源列表已刷新', `当前 ${sources.value.length} 个源（来自 kb.db settings 表最新配置）`, { system: false });
}

const emit = defineEmits<{ (e: 'edit', source: KbSourceView | null): void }>();

const trees = ref<Record<string, TreeSourceView>>({});
/** 正在扫描的源键（按钮 loading 与全卡互斥）。 */
const scanning = ref<string | null>(null);
const scanMode = ref<'incremental' | 'full'>('incremental');
const error = ref('');
// 删除三选
const delTarget = ref<KbSourceView | null>(null);
const delMode = ref<'disable' | 'keep-data' | 'purge'>('disable');
const fullTarget = ref<KbSourceView | null>(null);
const fullConfirmShow = ref(false);
const showOps = ref(false);

const enabledCount = computed(() => sources.value.filter(s => s.enabled).length);

/** 源首次增量扫描进行中（添加源保存即关弹窗——扫描后台跑，期间源卡禁用操作）。 */
function isScanning(s: KbSourceView): boolean {
  return scanningSourcePrefixes.value.includes(s.prefix);
}

function isBusy(s: KbSourceView): boolean {
  return scanning.value !== null || isScanning(s);
}

/** 浏览文件：右栏滑出（V20 交互重定义——文件树→内容两级，不再占主区）。 */
function openBrowse(): void {
  openBrowsePanel();
}

async function loadTrees(): Promise<void> {
  try {
    const list = await mokbApi.tree();
    const map: Record<string, TreeSourceView> = {};
    for (const t of list) map[t.prefix || t.name] = t;
    trees.value = map;
  } catch { /* 桥未建立静默 */ }
}

function treeOf(s: KbSourceView): TreeSourceView | undefined {
  return trees.value[s.prefix || s.name];
}

async function toggleSource(s: KbSourceView, on: boolean): Promise<void> {
  error.value = '';
  try {
    const next = sources.value.map(x => x.prefix === s.prefix ? { ...x, enabled: on } : x);
    const saved = await mokbApi.settingsSet({ sources: next });
    sources.value = saved.sources;
    await feedback(on ? `源「${s.name}」已启用` : `源「${s.name}」已停用`, '停用源不扫描不检索，已入库数据保留', { system: false });
  } catch (e) {
    error.value = (e as Error).message;
  }
}

/** 单源扫描：增量补删改；全量先清空该源数据与索引再重建。 */
async function scanNow(s: KbSourceView, mode: 'incremental' | 'full' = 'incremental'): Promise<void> {
  const key = s.prefix || s.name;
  scanning.value = key;
  scanMode.value = mode;
  error.value = '';
  try {
    const r = await mokbApi.scan([s.prefix], mode);
    if (r.aborted) {
      // 被停止的扫描不算结论（S-20）：已入库部分保留，如实反馈
      await feedback(`源「${s.name}」扫描已停止`, `已入库 ${r.docs} 文档 / ${r.chunks} 分片（部分完成）——结果不作为完整结论，下次扫描继续`, { warn: true });
    } else {
      const row = (r.perSource ?? []).find(p => p.source === s.name);
      await feedback(
        `源「${s.name}」扫描完成（${mode === 'full' ? '全量' : '增量'}）`,
        `${row?.docs ?? r.docs} 文档 / ${row?.chunks ?? r.chunks} 分片 / 移除 ${r.removedDocs} 篇 / 事件 ${r.events} 条` + (row?.error ? `；zg 索引异常：${row.error}` : ''),
        { system: true, warn: !!row?.error },
      );
    }
    await Promise.all([loadTrees(), refreshOps()]);
    notifyDataChanged(); // 广播：Explore 概览统计即时刷新
  } catch (e) {
    error.value = (e as Error).message;
    await feedback(`源「${s.name}」扫描失败`, (e as Error).message, { warn: true });
  } finally {
    scanning.value = null;
  }
}

function confirmFullScan(): void {
  const target = fullTarget.value;
  fullConfirmShow.value = false;
  if (target) void scanNow(target, 'full');
}

/** 删除源三选（用户裁决）：disable=停用 / keep-data=删配置留数据 / purge=删配置清数据。 */
async function confirmDelete(): Promise<void> {
  const s = delTarget.value;
  if (!s) return;
  error.value = '';
  try {
    const saved = await mokbApi.sourceDelete(s.prefix, delMode.value);
    sources.value = saved.sources;
    await feedback(
      delMode.value === 'disable' ? `源「${s.name}」已停用` : `源「${s.name}」已删除`,
      delMode.value === 'purge' ? '已清除该源全部已入库数据' : delMode.value === 'keep-data' ? '已入库数据保留在库中（不再更新）' : '可随时重新添加同路径恢复',
      { system: true, warn: true },
    );
    await Promise.all([loadTrees(), refreshOps()]);
    notifyDataChanged(); // 广播：purge/keep-data 都会改变概览统计与图谱
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    delTarget.value = null;
  }
}

onMounted(() => { void loadTrees(); });
const unsubscribeScanFinished = mokbApi.onScanFinished?.(() => {
  scanning.value = null;
  scanProgress.value = null;
  scanStoppingReset();
  void Promise.all([loadTrees(), refreshOps(), refreshSettings()]);
  notifyDataChanged();
}) ?? null;
onUnmounted(() => unsubscribeScanFinished?.());

defineExpose({ loadTrees, scanNow });
</script>

<template>
  <div class="sources-panel">
    <div class="panel-title">
      <b>数据源（{{ enabledCount }}/{{ sources.length }}）</b>
      <span class="panel-title-acts">
        <n-button size="tiny" quaternary title="刷新数据源列表——配置在 kb.db settings 表，墨渠等外部写入新源后点此拉取最新" @click="refreshSources">
          <n-icon size="13" :component="RefreshOutline" />
        </n-button>
        <n-button size="tiny" type="primary" :disabled="scanning !== null" @click="emit('edit', null)">＋ 添加源</n-button>
      </span>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <div class="sources-scroll">
      <!-- 首启无源引导 -->
      <n-empty v-if="!sources.length" class="empty-guide" description="还没有数据源" size="small">
        <template #extra>
          <div class="guide-body">添加目录或单个文本文件，配置分片参数后立即扫描入库——检索、图谱、时间线全部基于扫描结果。</div>
          <n-button type="primary" @click="emit('edit', null)">添加第一个数据源</n-button>
        </template>
      </n-empty>

      <n-card v-for="s in sources" :key="s.prefix || s.name" size="small" class="src-card" :class="{ off: !s.enabled || isScanning(s) }">        <div class="src-row1">
          <n-tag size="small" round :bordered="false" :class="s.type">{{ s.type === 'file' ? '单文件' : '目录' }}</n-tag>
          <span class="src-name" :title="s.root">{{ s.name }}</span>
          <n-switch size="small" :value="s.enabled" :disabled="scanning !== null || isScanning(s)" title="启停：停用不扫描不检索，数据保留" @update:value="(v: boolean) => toggleSource(s, v)" />
        </div>
        <div class="src-path mono"><span class="lock" title="路径建源后锁定——换目录 = 删除重建（可保留数据）">🔒</span> {{ s.root }}</div>
        <div class="src-meta">
          <template v-if="scanning === (s.prefix || s.name)">
            <n-spin :size="12" />
            <span>{{ scanMode === 'full' ? '全量重建中——正在重新生成分片与索引…' : '增量扫描中——正在更新分片与索引…' }}</span>
          </template>
          <template v-else-if="isScanning(s)">
            <n-spin :size="12" />
            <span>首次增量扫描中——完成后可检索/浏览</span>
          </template>
          <template v-else>
            <span>{{ treeOf(s)?.docs ?? '…' }} 文档</span>
            <span>{{ treeOf(s)?.chunks ?? '…' }} 片</span>
          </template>
        </div>
        <div class="src-acts">
          <n-button size="tiny" type="primary" secondary :loading="scanning === (s.prefix || s.name) && scanMode === 'incremental'" :disabled="isBusy(s) || !s.enabled" title="新增、更新当前文件；移除磁盘已删除或不再符合条件的旧分片" @click="scanNow(s)">增量扫描</n-button>
          <n-button size="tiny" secondary type="info" :disabled="isBusy(s)" title="在右侧浏览该源的文件" @click="openBrowse">浏览文件</n-button>
          <n-dropdown trigger="click" :options="moreOptions" @select="(key: string) => onMore(key, s)">
            <n-button size="tiny" quaternary title="更多操作：全量扫描 / 打开目录 / 编辑 / 删除" :disabled="isBusy(s)">
              <n-icon size="14" :component="EllipsisHorizontal" />
            </n-button>
          </n-dropdown>
        </div>
      </n-card>

      <p class="hint">
        增量扫描 = <b>补新增、更新变更、移除失效文档</b>；全量扫描 = 清空该源后重新建立分片与关系。
        exe、图片等二进制不入片；txt、md、json 等可读文本按格式匹配切分器。
      </p>
    </div>

    <!-- 操作 · 变更历史（区块可折叠，n-timeline） -->
    <div class="panel-title ops-title">
      <b>操作 · 变更历史</b>
      <n-button text size="tiny" type="primary" @click="showOps = !showOps">{{ showOps ? '收起 ▴' : '展开 ▾' }}</n-button>
    </div>
    <div v-if="showOps" class="ops-scroll">
      <n-timeline class="op-log" :icon-size="12">
        <n-timeline-item
          v-for="(op, idx) in ops"
          :key="idx"
          :type="op.kind === 'search' ? 'success' : op.kind === 'source' ? 'warning' : op.kind === 'config' ? 'info' : 'default'"
          :title="op.text"
          :time="relTime(op.time)"
        >
          <template #header>
            <n-tag size="tiny" round :bordered="false">{{ opKindLabel(op.kind) }}</n-tag>
          </template>
        </n-timeline-item>
      </n-timeline>
      <p v-if="!ops.length" class="dim">暂无操作记录——扫描、检索、配置变更都会记录在这里。</p>
    </div>

    <!-- 全量重建确认（v-if 立即卸载，避免与扫描 loading 同屏） -->
    <n-modal v-if="fullConfirmShow && fullTarget" :show="fullConfirmShow" preset="card" style="width: 420px" title="全量重建" @update:show="(v: boolean) => { if (!v) fullConfirmShow = false; }">
      <p>确认全量重建源「{{ fullTarget.name }}」？</p>
      <p class="dim">将删除该源已入库的分片、时间线和 zg 索引后重新扫描，不可恢复。</p>
      <div class="del-foot">
        <n-button type="error" secondary @click="confirmFullScan">确认重建</n-button>
        <n-button quaternary @click="fullConfirmShow = false">取消</n-button>
      </div>
    </n-modal>

    <!-- 删除三选弹窗（n-modal） -->
    <n-modal :show="!!delTarget" preset="card" style="width: 420px" :title="delTarget ? `删除源「${delTarget.name}」` : ''" @update:show="(v: boolean) => { if (!v) delTarget = null; }">
      <p class="mono dim" style="margin-bottom: 10px">已入库 {{ delTarget ? treeOf(delTarget)?.docs ?? '?' : '?' }} 文档——数据如何处理，你来选：</p>
      <div class="del-opt" :class="{ sel: delMode === 'disable' }" @click="delMode = 'disable'">
        <b>停用（推荐）</b>
        <p>源从启用列表移除但数据保留在库中，检索、图谱仍可见；可随时重新启用</p>
      </div>
      <div class="del-opt" :class="{ sel: delMode === 'keep-data' }" @click="delMode = 'keep-data'">
        <b>删除源，保留数据</b>
        <p>源配置删除；已入库分片留在 kb.db（不再更新），检索仍能命中</p>
      </div>
      <div class="del-opt" :class="{ sel: delMode === 'purge' }" @click="delMode = 'purge'">
        <b>删除源并清除数据</b>
        <p>连 kb.db 中该源的分片、时间线、图谱关联一并清除（不可恢复）</p>
      </div>
      <div class="del-foot">
        <n-button type="error" secondary @click="confirmDelete">确认删除</n-button>
        <n-button quaternary @click="delTarget = null">取消</n-button>
      </div>
    </n-modal>
  </div>
</template>

<style>
.sources-panel { display: flex; flex-direction: column; min-height: 0; height: 100%; }
.sources-panel .panel-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 2px 0 10px; flex-shrink: 0; }
.sources-panel .sources-scroll { flex: 1; min-height: 100px; overflow: auto; overscroll-behavior: contain; padding-right: 4px; }
.sources-panel .ops-title { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); }
.sources-panel .ops-scroll { flex: 0 1 190px; min-height: 80px; overflow: auto; overscroll-behavior: contain; padding-right: 4px; }
.sources-panel .panel-title b { color: var(--ink); font-size: 14px; font-weight: 700; line-height: 1.5; }
.sources-panel .error { color: var(--danger); font-size: 12px; margin: 0 0 8px; }
.sources-panel .empty-guide { border: 1px dashed var(--line); border-radius: var(--card-radius); padding: 22px 16px; background: var(--panel2); }
.sources-panel .guide-body { color: var(--muted); font-size: 12px; line-height: 1.75; margin-bottom: 14px; }
.sources-panel .src-card { margin-bottom: 10px; transition: opacity .15s; }
.sources-panel .src-card.off { opacity: .58; }
.sources-panel .src-row1 { display: flex; align-items: flex-start; gap: 8px; }
.sources-panel .src-name { flex: 1; min-width: 0; font-weight: 650; font-size: 13px; line-height: 1.5; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.sources-panel .src-row1 .n-switch { flex-shrink: 0; margin-top: 2px; }
.sources-panel .src-card .n-tag.dir { background: var(--primary-weak); color: var(--primary); }
.sources-panel .src-card .n-tag.file { background: #fff4e6; color: #9a5b00; }
html.dark .src-card .n-tag.file { background: #3d2f1c; color: #d9a441; }
.sources-panel .src-path { margin: 7px 0 4px; word-break: break-word; color: var(--muted); font-size: 11px; line-height: 1.6; }
.sources-panel .lock { cursor: help; }
.sources-panel .src-meta { display: flex; gap: 10px; color: var(--muted); font-size: 11px; line-height: 1.6; flex-wrap: wrap; align-items: center; }
.sources-panel .src-acts { display: flex; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
.sources-panel .src-tree { margin-top: 8px; border-top: 1px dashed var(--line); padding-top: 6px; max-height: 240px; overflow: hidden; }
.sources-panel .hint { color: var(--muted); font-size: 11px; line-height: 1.75; margin: 6px 0 0; }
.sources-panel .op-log { padding: 2px 0; }
.sources-panel .dim { color: var(--muted); font-size: 11px; line-height: 1.65; }
/* 删除三选弹窗内容（n-modal teleport 到 body，不在 .sources-panel 子树内——
   选择器必须顶级化并用独特类名防冲突：家族铁律「共享弹窗骨架定义在全局 CSS」） */
.del-opt { border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; cursor: pointer; transition: border-color .12s, background .12s; }
.del-opt:hover { border-color: var(--primary); }
.del-opt.sel { border-color: var(--primary); background: var(--primary-weak); }
.del-opt b { display: block; font-size: 13px; margin-bottom: 3px; color: var(--ink); }
.del-opt p { color: var(--muted); font-size: 11px; line-height: 1.7; margin: 0; }
.del-foot { display: flex; gap: 10px; margin-top: 16px; }
/* 弹窗挂 body 后无局部 .dim 兜底——全局给 muted 色（组件局部定义 specificity 更高不受影响） */
.dim { color: var(--muted); }
</style>
