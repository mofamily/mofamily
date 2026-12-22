<script setup lang="ts">
// 右栏详情（V19）：点浏览树/命中/图谱节点/概览卡 → 文档详情（neo4j 式）。
// 轻元数据放右栏：路径/所属源/分片数 + 该文档变更史 + 关联边（点边看 evidence 出处）。
// 大内容（分片原文）归底部抽屉——右栏与抽屉分工明确。
import { ref, watch, computed, onMounted } from 'vue';
import { NButton, NDescriptions, NDescriptionsItem, NTimeline, NTimelineItem, NTag } from 'naive-ui';
import { mokbApi, type DocSummary, type TimelineEventView, type GraphAllView, type GitHistoryView, type NearGroupView } from '../api.ts';
import { selectedPath, setRightOpen, relTime, feedback, sources, pickDoc } from '../state.ts';

const docs = ref<DocSummary[]>([]);
const events = ref<TimelineEventView[]>([]);
const gall = ref<GraphAllView | null>(null);
/** V21：git 版本历史——独立轨道（git 的事，不是墨库变更史）。 */
const gitHistory = ref<GitHistoryView | null>(null);
/** V22：近似重复族（向量识别——精确指纹认不出的那类重复）。 */
const nearGroups = ref<NearGroupView[]>([]);
const error = ref('');

const info = computed(() => docs.value.find(d => d.doc_path === selectedPath.value) ?? null);
const edges = computed(() => {
  if (!selectedPath.value || !gall.value) return [];
  const id = `doc:${selectedPath.value}`;
  return gall.value.edges.filter(e => e.from_id === id || e.to_id === id);
});
// V20：副本（同一份内容被放在多个目录）——图里的 duplicate-of 边就是这份事实
const copies = computed(() => {  if (!selectedPath.value || !gall.value) return [];
  const id = `doc:${selectedPath.value}`;
  const out: string[] = [];
  for (const e of gall.value.edges) {
    if (e.kind !== 'duplicate-of') continue;
    const other = e.from_id === id ? e.to_id : e.from_id;
    const path = other.replace(/^doc:/, '');
    if (path !== selectedPath.value && !out.includes(path)) out.push(path);
  }
  return out;
});
// 所属源真实名称：显式前缀最长匹配，无命中落默认源（prefix=''）——与 sourceOfDoc 同款归因
const sourceName = computed(() => {
  const p = selectedPath.value;
  if (!p) return '';
  const match = sources.value
    .filter(s => s.prefix !== '' && p.startsWith(`${s.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match?.name ?? sources.value.find(s => s.prefix === '')?.name ?? '';
});

async function load(): Promise<void> {
  if (!selectedPath.value) return;
  error.value = '';
  try {
    if (!docs.value.length) docs.value = await mokbApi.docs();
    if (!gall.value) gall.value = await mokbApi.graphAll();
    events.value = await mokbApi.timeline(selectedPath.value);
    // git 版本历史是**另一条轨道**（git 的提交记录）——与上面的墨库变更史不是一回事
    gitHistory.value = await mokbApi.gitHistory(selectedPath.value);
    // V22：近似重复族（只取与当前文档相关的族）
    const near = await mokbApi.nearDuplicates(100);
    nearGroups.value = (near.groups ?? []).filter(g => g.docs.includes(selectedPath.value));
  } catch (e) {
    error.value = (e as Error).message;
  }
}

watch(selectedPath, () => void load());
onMounted(() => { if (selectedPath.value) void load(); });

function edgeLabel(e: { from_id: string; to_id: string; kind: string; evidence: string }): string {
  const other = e.from_id === `doc:${selectedPath.value}` ? e.to_id : e.from_id;
  return other.replace(/^(doc:|project:)/, '');
}

function edgeTagType(kind: string): 'info' | 'default' | 'error' | 'success' | 'warning' {
  if (kind === 'references') return 'info';
  if (kind === 'belongs') return 'default';
  if (kind === 'evolved-to') return 'success';
  if (kind === 'supersedes') return 'error';
  if (kind === 'duplicate-of') return 'warning';
  return 'default';
}

/** 变更来源标识（V21）：timeline 现在只承载墨库轨迹（扫描归因）——git 版本走独立轨道。 */
function sourceLabel(source: string): string {
  if (source === 'snapshot') return '扫描快照';
  if (source === 'scan') return '扫描';
  return source || '未知来源';
}

function sourceTagType(source: string): 'info' | 'default' | 'warning' {
  if (source === 'scan') return 'warning';
  return 'default';
}

async function openSource(): Promise<void> {
  if (!selectedPath.value) return;
  const r = await mokbApi.openDoc(selectedPath.value);
  if (!r.ok) await feedback('打开失败', r.error ?? '未知', { warn: true });
}
</script>

<template>
  <div v-if="selectedPath" class="detail-panel">
    <div class="panel-title">
      <b>文档 · {{ selectedPath.split('/').pop() }}</b>
      <n-button size="tiny" quaternary circle title="收起右栏" @click="setRightOpen(false)">×</n-button>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <n-descriptions size="small" :column="1" bordered label-placement="left" class="detail-kv">
      <n-descriptions-item label="路径"><span class="mono path">{{ selectedPath }}</span></n-descriptions-item>
      <n-descriptions-item label="所属源"><span class="mono">{{ sourceName || selectedPath.split('/')[0] }}</span></n-descriptions-item>
      <n-descriptions-item label="分片数">{{ info?.chunks ?? '—' }} 片</n-descriptions-item>
      <n-descriptions-item label="最近更新">{{ info ? relTime(info.updated_at) : '—' }}</n-descriptions-item>
    </n-descriptions>
    <div class="card detail-history">
      <h4>该文档变更史<span class="dim-title">（墨库轨迹：扫描归因）</span></h4>
      <div class="card-body">
        <n-timeline v-if="events.length" :icon-size="10">
          <n-timeline-item
            v-for="(e, idx) in events.slice(0, 8)"
            :key="idx"
            :type="e.event === 'created' ? 'success' : e.event === 'updated' ? 'warning' : 'error'"
            :title="e.summary"
            :time="relTime(e.time)"
          />
        </n-timeline>
        <p v-if="!events.length" class="dim">该文档暂无变更事件——修改内容后增量扫描。</p>
      </div>
    </div>
    <div class="card detail-versions">
      <h4>版本历史<span class="dim-title">（git 提交：仓库自己的历史，非墨库轨迹）</span></h4>
      <div class="card-body">
        <div v-if="gitHistory?.versions?.length" class="edge-row" v-for="(v, idx) in gitHistory.versions.slice(0, 8)" :key="idx">
          <n-tag size="tiny" round :bordered="false" type="info">{{ v.short }}</n-tag>
          <span class="edge-other mono">{{ v.subject }}</span>
          <span class="mono dim edge-evidence">{{ v.author }} · {{ relTime(v.time) }} · 触及 {{ v.chunk_ids.length }} 片</span>
        </div>
        <p v-else class="dim">{{ gitHistory?.reason ?? '该文档暂无 git 版本历史（非 git 仓库 / 未采集）。' }}</p>
      </div>
    </div>
    <div class="card detail-related">
      <h4>关联边（{{ edges.length }}）——点边看 evidence</h4>
      <div class="card-body">
        <div v-for="(e, idx) in edges" :key="idx" class="edge-row" :title="`evidence: ${e.evidence}`">
          <n-tag size="tiny" round :bordered="false" :type="edgeTagType(e.kind)">{{ e.kind }}</n-tag>
          <span class="edge-other mono">{{ edgeLabel(e) }}</span>
          <span class="mono dim edge-evidence">{{ e.evidence }}</span>
        </div>
        <p v-if="!edges.length" class="dim">无关联边（文档间加 Markdown 链接成 references）。</p>
      </div>
    </div>
    <div v-if="copies.length" class="card detail-copies">
      <h4>同一份内容还在这 {{ copies.length }} 处</h4>
      <div class="card-body">
        <div v-for="p in copies" :key="p" class="edge-row">
          <n-tag size="tiny" round :bordered="false" type="warning">副本</n-tag>
          <a class="edge-other mono copy-link" :title="p" @click="pickDoc(p)">{{ p }}</a>
        </div>
      </div>
    </div>
    <div v-if="nearGroups.length" class="card detail-near">
      <h4>近似重复（{{ nearGroups.length }}）<span class="dim-title">（向量识别：改了标点/字词的同一份内容）</span></h4>
      <div class="card-body">
        <div v-for="g in nearGroups" :key="g.id" class="edge-row">
          <n-tag size="tiny" round :bordered="false" type="warning">近似 {{ g.similarity.toFixed(3) }}</n-tag>
          <a
            v-for="d in g.docs.filter(x => x !== selectedPath)"
            :key="d"
            class="edge-other mono copy-link"
            :title="d"
            @click="pickDoc(d)"
          >{{ d }}</a>
        </div>
      </div>
    </div>
    <n-button size="small" secondary style="margin-top:10px" @click="openSource">打开源文件</n-button>
  </div>
</template>

<style>
.detail-panel { font-size: 12px; display: flex; flex-direction: column; height: 100%; min-height: 0; }
.detail-panel .panel-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; flex-shrink: 0; }
.detail-panel .panel-title b { flex: 1; min-width: 0; font-size: 14px; font-weight: 700; line-height: 1.5; white-space: normal; overflow-wrap: anywhere; word-break: break-word; color: var(--ink); }
.detail-panel .panel-title .n-button { flex-shrink: 0; }
.detail-panel .error { color: var(--danger); font-size: 12px; flex-shrink: 0; }
.detail-panel .path { word-break: break-word; overflow-wrap: anywhere; }
.detail-panel .detail-kv { flex-shrink: 0; max-height: 210px; overflow: auto; }
.detail-panel .card {
  border: 1px solid var(--line); border-radius: var(--card-radius); padding: var(--card-padding); background: var(--card-bg);
  box-shadow: var(--card-shadow), inset 0 1px 0 var(--card-highlight); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
  display: flex; flex-direction: column; min-height: 110px; overflow: hidden;
}
.detail-panel .detail-history { flex: 1; margin-top: 12px; }
.detail-panel .detail-related { flex: 1.2; margin-top: 12px; }
.detail-panel .detail-versions { flex: 1; margin-top: 12px; }
.detail-panel .dim-title { font-weight: 400; font-size: 11px; color: var(--muted); margin-left: 6px; }
.detail-panel .detail-copies { flex: 0 1 auto; margin-top: 12px; max-height: 190px; }
.detail-panel .detail-near { flex: 0 1 auto; margin-top: 12px; max-height: 190px; }
.detail-panel .copy-link { cursor: pointer; color: var(--primary); text-decoration: underline dotted; }
.detail-panel .copy-link:hover { color: var(--ink); }
.detail-panel .card h4 { font-size: 13px; color: var(--ink); margin-bottom: 8px; font-weight: 700; line-height: 1.5; flex-shrink: 0; }
.detail-panel .card-body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.detail-panel .edge-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 4px 8px; padding: 7px 0; border-bottom: 1px dashed var(--line); }
.detail-panel .edge-other { color: var(--ink2); flex: 1 1 100px; min-width: 0; white-space: normal; overflow-wrap: anywhere; word-break: break-word; line-height: 1.6; }
.detail-panel .edge-evidence { flex: 1 1 100%; min-width: 0; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.detail-panel .dim { color: var(--muted); font-size: 11px; line-height: 1.65; }
.detail-panel .mono { font-family: Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
.detail-panel > .n-button { flex-shrink: 0; }
</style>
