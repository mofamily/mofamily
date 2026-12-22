<script setup lang="ts">
// 右栏浏览（V20 交互重定义，真机反馈 2026-11-25）：
// 第一级：源下拉 + 文件树；第二级：点文件 → 分片内容卡片 + 文档详情（所属源/分片数/最近更新/变更史）。
// 浏览不再占主区（原「浏览」视图从主区移除）——用户定义：文件内容展示放整个软件右侧。
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { NButton, NSelect, NTree, NTag, NSpin, NTimeline, NTimelineItem } from 'naive-ui';
import { mokbApi, type TreeSourceView, type TreeOption, type ChunkRowView, type DocSummary, type TimelineEventView } from '../api.ts';
import { sources, setRightOpen, relTime } from '../state.ts';

// ── 第一级：树 ──
const tree = ref<TreeSourceView[]>([]);
const sourceKey = ref('');
const loadingTree = ref(false);

const sourceOpts = computed(() => tree.value.map(t => ({ label: `${t.name}（${t.docs} 文档）`, value: t.prefix || t.name })));
const current = computed(() => tree.value.find(t => (t.prefix || t.name) === sourceKey.value));

function treeData(s: TreeSourceView | undefined): TreeOption[] {
  if (!s) return [];
  const key0 = s.prefix || s.name;
  const walk = (node: { name: string; path: string; chunks: number; children?: Array<{ name: string; path: string; chunks: number; children?: unknown[] }> }, isRoot: boolean): TreeOption => ({
    key: isRoot ? `root:${key0}` : (s.prefix ? `${s.prefix}/${node.path}` : node.path),
    label: isRoot ? `${node.name}（${s.docs} 文档）` : node.children ? `${node.name}/` : node.name,
    suffix: !isRoot && !node.children && node.chunks ? `${node.chunks} 片` : undefined,
    isLeaf: !node.children,
    children: node.children?.map(c => walk(c as never, false)),
  });
  return [walk(s.tree, true)];
}
const expanded = computed(() => {
  const s = current.value;
  if (!s) return [];
  const key0 = s.prefix || s.name;
  return [`root:${key0}`, ...(s.tree.children ?? []).filter(c => Array.isArray(c.children)).map(c => (s.prefix ? `${s.prefix}/${c.path}` : c.path))];
});

async function loadTree(): Promise<void> {
  loadingTree.value = true;
  try {
    tree.value = await mokbApi.tree();
    if (!sourceKey.value && tree.value.length) sourceKey.value = tree.value[0].prefix || tree.value[0].name;
  } catch { /* 桥未建立静默 */ }
  finally { loadingTree.value = false; }
}

// ── 第二级：文件内容 + 详情 ──
const stage = ref<'tree' | 'file'>('tree');
const docPath = ref<string | null>(null);
const chunks = ref<ChunkRowView[]>([]);
const info = ref<DocSummary | null>(null);
const events = ref<TimelineEventView[]>([]);
const loadingDoc = ref(false);
const docError = ref('');

/** 树选中文件 → 二级：分片内容 + 文档详情（右栏内再展开一级，返回按钮回树）。 */
function onTreeSelect(_keys: Array<string | number>, options: Array<TreeOption | null>): void {
  const opt = options[0];
  if (!opt || !opt.isLeaf || typeof opt.key !== 'string' || opt.key.startsWith('root:')) return;
  void openDoc(opt.key);
}

async function openDoc(p: string): Promise<void> {
  docPath.value = p;
  stage.value = 'file';
  docError.value = '';
  loadingDoc.value = true;
  chunks.value = [];
  events.value = [];
  try {
    const [rows, all, timeline] = await Promise.all([
      mokbApi.docChunks(p),
      mokbApi.docs().catch(() => [] as DocSummary[]),
      mokbApi.timeline(p).catch(() => [] as TimelineEventView[]),
    ]);
    chunks.value = rows;
    info.value = all.find(d => d.doc_path === p) ?? null;
    events.value = timeline;
  } catch (e) {
    docError.value = (e as Error).message;
  } finally {
    loadingDoc.value = false;
  }
}

/** 所属源名：显式前缀最长匹配，无命中落默认源（与 DetailPanel sourceName 同款归因）。 */
const sourceName = computed(() => {
  const p = docPath.value;
  if (!p) return '';
  const match = sources.value
    .filter(s => s.prefix !== '' && p.startsWith(`${s.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match?.name ?? sources.value.find(s => s.prefix === '')?.name ?? '';
});

onMounted(() => {
  void loadTree();
  // 扫描/删除源/全量重建后刷新树（SourcesPanel/SourceForm 广播 mokb:data-changed）
  window.addEventListener('mokb:data-changed', onDataSetChanged);
});
onUnmounted(() => window.removeEventListener('mokb:data-changed', onDataSetChanged));
function onDataSetChanged(): void { void loadTree(); }
</script>

<template>
  <div class="browse-panel">
    <!-- 第一级：文件树 -->
    <template v-if="stage === 'tree'">
      <div class="bp-head">
        <b>浏览文件</b>
        <n-button size="tiny" quaternary circle title="收起右栏" aria-label="收起右栏" @click="setRightOpen(false)">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </n-button>
      </div>
      <n-select size="small" :value="sourceKey" :options="sourceOpts" placeholder="选择数据源" @update:value="(v: string) => sourceKey = v" />
      <div v-if="loadingTree" class="bp-loading"><n-spin size="small" /></div>
      <div v-else class="bp-tree">
        <n-tree block-line :data="treeData(current)" :default-expanded-keys="expanded" :on-update:selected-keys="onTreeSelect" />
        <p v-if="!tree.length" class="bp-empty">暂无数据——先在左侧添加源并扫描。</p>
      </div>
    </template>

    <!-- 第二级：文件内容 + 详情 -->
    <template v-else>
      <div class="bp-head">
        <n-button size="tiny" quaternary @click="stage = 'tree'">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right: 4px">
            <path d="m14 6-6 6 6 6" />
          </svg>返回目录
        </n-button>
        <b class="bp-file" :title="docPath ?? ''">{{ docPath?.split('/').pop() }}</b>
        <n-button size="tiny" quaternary circle title="收起右栏" aria-label="收起右栏" @click="setRightOpen(false)">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </n-button>
      </div>
      <p class="bp-path mono" :title="docPath ?? ''">{{ docPath }}</p>
      <p v-if="docError" class="bp-error">{{ docError }}</p>
      <div v-if="loadingDoc" class="bp-loading"><n-spin size="small" /></div>
      <template v-else>
        <div class="bp-meta">
          <n-tag size="tiny" round :bordered="false" type="info">{{ sourceName || docPath?.split('/')[0] || '—' }}</n-tag>
          <span class="mono">{{ info?.chunks ?? chunks.length }} 片</span>
          <span v-if="info" class="mono dim2">{{ relTime(info.updated_at) }}</span>
        </div>
        <div class="bp-history">
          <div class="bp-section-title">变更史（{{ events.length }}）</div>
          <n-timeline v-if="events.length" :icon-size="10" class="bp-tl">
            <n-timeline-item
              v-for="(e, idx) in events.slice(0, 6)"
              :key="idx"
              :type="e.event === 'created' ? 'success' : e.event === 'updated' ? 'warning' : 'error'"
              :title="e.summary"
              :time="relTime(e.time)"
            />
          </n-timeline>
          <p v-else class="bp-empty">该文档暂无变更事件——修改内容后增量扫描。</p>
        </div>
        <div class="bp-chunks">
          <div class="bp-section-title">分片内容（{{ chunks.length }}）</div>
          <div v-for="c in chunks" :key="c.id" class="bp-chunk">
            <div class="bp-chunk-head">
              <b>{{ c.section ?? '(无标题节)' }}</b>
              <span class="mono dim2">行 {{ c.line_start }}-{{ c.line_end }}</span>
            </div>
            <pre class="bp-chunk-pre">{{ c.content }}</pre>
          </div>
          <p v-if="!chunks.length" class="bp-empty">该文件暂无分片。</p>
        </div>
      </template>
    </template>
  </div>
</template>

<style>
/* 右栏浏览（右栏挂 .app-shell 内，变量可用；样式类 bp-* 独特前缀防冲突） */
.browse-panel { display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: 12px; }
.browse-panel .bp-head { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 10px; flex-shrink: 0; }
.browse-panel .bp-head b { min-width: 0; font-size: 14px; font-weight: 700; line-height: 1.5; color: var(--ink); white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.browse-panel .bp-head .n-button { flex-shrink: 0; }
.browse-panel .bp-head .bp-file { flex: 1; min-width: 0; }
.browse-panel .bp-path { color: var(--muted); font-size: 11px; line-height: 1.65; word-break: break-word; overflow-wrap: anywhere; margin: 0 0 10px; }
.browse-panel .bp-error { color: var(--danger); font-size: 12px; margin: 0 0 8px; }
.browse-panel .bp-loading { text-align: center; padding: 24px 0; }
.browse-panel .bp-empty { color: var(--muted); font-size: 11px; line-height: 1.65; padding: 8px 0; }
.browse-panel .bp-tree { flex: 1; min-height: 0; overflow: auto; border: 1px solid var(--line); border-radius: 12px; padding: 8px; background: var(--panel2); }
.browse-panel .bp-meta { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; flex-shrink: 0; }
.browse-panel .bp-history { flex: 0 1 180px; min-height: 90px; overflow: auto; overscroll-behavior: contain; padding-right: 2px; }
.browse-panel .bp-chunks { flex: 1; min-height: 140px; overflow: auto; overscroll-behavior: contain; padding-right: 2px; }
.browse-panel .bp-section-title { font-size: 13px; font-weight: 700; line-height: 1.5; color: var(--ink); margin: 10px 0 8px; position: sticky; top: 0; z-index: 1; background: var(--panel); padding: 4px 0; }
.browse-panel .bp-tl { margin-bottom: 6px; }
.browse-panel .bp-chunk {
  border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; margin-bottom: 10px;
  background: var(--card-bg); box-shadow: var(--card-shadow), inset 0 1px 0 var(--card-highlight); overflow: hidden;
}
.browse-panel .bp-chunk-head { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; margin-bottom: 6px; }
.browse-panel .bp-chunk-head b { font-size: 13px; font-weight: 650; line-height: 1.5; color: var(--ink); min-width: 0; overflow-wrap: anywhere; }
.browse-panel .bp-chunk-pre { white-space: pre-wrap; word-break: break-word; font-size: 11px; line-height: 1.7; color: var(--ink2); background: var(--panel2); border-radius: 8px; padding: 10px 12px; margin: 0; max-height: 220px; overflow: auto; overscroll-behavior: contain; }
.browse-panel .dim2 { color: var(--muted); font-size: 11px; }
.browse-panel .mono { font-family: Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
</style>
