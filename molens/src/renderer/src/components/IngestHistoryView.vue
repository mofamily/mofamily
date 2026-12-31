<script setup lang="ts">
// 采集历史整页（V19）：左表格 + 右详情，高度固定各自内部滚动。
// 表格分页；点行 → 右侧展示该次采集的逐来源明细（有变更 → 失败 → 无变化折叠）。
// 顶部工具条：类型筛选（全部/手动/单采/自动）、状态、来源搜索、日期范围、清理（开关 + 天数 + 立即清理）。

import { ref, computed, onMounted, watch } from 'vue';
import { NButton, NSelect, NInput, NEmpty, NSwitch, NDatePicker, NSpin } from 'naive-ui';
import {
  molensApi, type IngestRunView, type IngestRunWithSourcesView, type IngestHistoryFilterView,
} from '../api.ts';
import { createRequestGuard } from '../../../core/request-seq.ts';
import { formatLocalMonthDayTime } from '../../../core/ledger-time.ts';

const notice = ref('');
let noticeTimer: number | null = null;
function showNotice(text: string): void {
  notice.value = text;
  if (noticeTimer) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { notice.value = ''; }, 4000);
}

const rows = ref<IngestRunView[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref<30 | 50 | 100 | 500 | 1000>(30);
const loading = ref(false);
const error = ref('');

const triggerType = ref<'all' | 'manual-all' | 'manual-one' | 'auto'>('all');
const status = ref<'all' | 'changed' | 'failed' | 'unchanged'>('all');
const search = ref('');
const dateRange = ref<[string, string] | null>(null);

const selectedId = ref<string | null>(null);
const detail = ref<IngestRunWithSourcesView | null>(null);
const detailLoading = ref(false);
const showUnchanged = ref(false);

const settings = ref<{ ingestHistoryAutoClean: boolean; ingestHistoryRetentionDays: number }>({
  ingestHistoryAutoClean: true,
  ingestHistoryRetentionDays: 30,
});

const TRIGGER_LABEL: Record<string, string> = {
  'manual-all': '手动', 'manual-one': '单采', auto: '自动',
};

const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));

function buildFilter(): IngestHistoryFilterView {
  return {
    triggerType: triggerType.value,
    status: status.value,
    search: search.value.trim() || undefined,
    from: dateRange.value?.[0] || undefined,
    to: dateRange.value?.[1] || undefined,
    limit: pageSize.value,
    offset: (page.value - 1) * pageSize.value,
  };
}

// P2-14：请求序号守卫——快速改筛选/翻页/连点两行时，先发后到的响应会被丢弃，不覆盖最新结果。
const listGuard = createRequestGuard();
const detailGuard = createRequestGuard();

async function load(): Promise<void> {
  const seq = listGuard.begin();
  loading.value = true;
  error.value = '';
  try {
    const res = await molensApi.ingestHistory(buildFilter());
    if (!listGuard.isLatest(seq)) return;
    rows.value = res.rows;
    total.value = res.total;
  } catch (e) {
    if (listGuard.isLatest(seq)) error.value = (e as Error).message;
  } finally {
    if (listGuard.isLatest(seq)) loading.value = false;
  }
}

async function loadDetail(id: string): Promise<void> {
  if (selectedId.value === id) {
    selectedId.value = null; detail.value = null;
    detailGuard.begin(); // 取消选择：在途详情响应作废
    detailLoading.value = false;
    return;
  }
  const seq = detailGuard.begin();
  selectedId.value = id;
  showUnchanged.value = false;
  detailLoading.value = true;
  try {
    const res = await molensApi.ingestHistoryDetail(id);
    if (!detailGuard.isLatest(seq)) return;
    detail.value = res;
  } catch (e) {
    if (detailGuard.isLatest(seq)) showNotice(`加载详情失败：${(e as Error).message}`);
  } finally {
    if (detailGuard.isLatest(seq)) detailLoading.value = false;
  }
}

function resetPageAndLoad(): void { page.value = 1; void load(); }

function setPage(p: number): void {
  if (p < 1 || p > pageCount.value) return;
  page.value = p;
  void load();
}

function setPageSize(v: 30 | 50 | 100 | 500 | 1000): void {
  pageSize.value = v;
  page.value = 1;
  void load();
}

async function loadSettings(): Promise<void> {
  try {
    const s = await molensApi.settingsGet();
    settings.value = {
      ingestHistoryAutoClean: s.ingestHistoryAutoClean !== false,
      ingestHistoryRetentionDays: s.ingestHistoryRetentionDays || 30,
    };
  } catch { /* 忽略 */ }
}

async function saveSettings(): Promise<void> {
  await molensApi.settingsSave({
    ingestHistoryAutoClean: settings.value.ingestHistoryAutoClean,
    ingestHistoryRetentionDays: settings.value.ingestHistoryRetentionDays,
  } as never).catch(() => {});
}

async function cleanNow(): Promise<void> {
  try {
    const res = await molensApi.ingestHistoryClean(settings.value.ingestHistoryRetentionDays);
    showNotice(`已清理 ${res.removed} 条采集历史（保留 ${res.days} 天内）`);
    void load();
  } catch (e) {
    showNotice(`清理失败：${(e as Error).message}`);
  }
}

function changedSources(d: IngestRunWithSourcesView) {
  return d.sources.filter(s => s.status === 'changed');
}
function failedSources(d: IngestRunWithSourcesView) {
  return d.sources.filter(s => s.status === 'failed');
}
function unchangedSources(d: IngestRunWithSourcesView) {
  return d.sources.filter(s => s.status === 'unchanged');
}

/** 本地时间显示（P1-5）：账本存 UTC ISO，直接 slice 会显示 UTC 时间（东八区偏 8 小时）。 */
function fmtTime(iso: string): string {
  return formatLocalMonthDayTime(iso);
}
function fmtDur(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

// 外部跳转（用量页「查看详情」）：定位到某一次并展开
function focusRun(id: string): void {
  selectedId.value = null;
  void loadDetail(id);
}

onMounted(async () => {
  await loadSettings();
  await load();
});

defineExpose({ load, focusRun });
</script>

<template>
  <div class="ingest-history-view">
    <div class="ih-main" :class="{ 'with-detail': Boolean(selectedId) }">
      <section class="ih-pane ih-left">
        <div class="ih-head">
          <div>
            <h2>采集历史</h2>
            <p class="ih-sub">每一次采集（手动 / 单采 / 自动）都留一条记录 · 共 {{ total }} 次</p>
          </div>
          <div class="ih-tools">
            <NSelect v-model:value="triggerType" size="tiny" style="width: 96px"
              :options="[{ label: '全部类型', value: 'all' }, { label: '手动', value: 'manual-all' }, { label: '单采', value: 'manual-one' }, { label: '自动', value: 'auto' }]"
              @update:value="resetPageAndLoad" />
            <NSelect v-model:value="status" size="tiny" style="width: 100px"
              :options="[{ label: '全部状态', value: 'all' }, { label: '有新增', value: 'changed' }, { label: '有失败', value: 'failed' }, { label: '无变化', value: 'unchanged' }]"
              @update:value="resetPageAndLoad" />
            <NInput v-model:value="search" size="tiny" placeholder="搜索来源" style="width: 120px" @keyup.enter="resetPageAndLoad" />
            <NDatePicker v-model:value="dateRange as never" type="daterange" size="small" clearable separator="至"
              style="width: 190px" @update:value="resetPageAndLoad" />
            <div class="ih-cleanup">
              <span class="ih-clean-label">自动清理</span>
              <NSwitch :value="settings.ingestHistoryAutoClean" size="small" @update:value="(v: boolean) => { settings.ingestHistoryAutoClean = v; void saveSettings(); }" />
              <NSelect :value="settings.ingestHistoryRetentionDays" size="tiny" style="width: 86px"
                :options="[{ label: '30 天前', value: 30 }, { label: '60 天前', value: 60 }, { label: '90 天前', value: 90 }]"
                @update:value="(v: number) => { settings.ingestHistoryRetentionDays = v; void saveSettings(); }" />
              <NButton size="tiny" @click="cleanNow">立即清理</NButton>
            </div>
          </div>
        </div>

        <div class="ih-table-wrap">
          <p v-if="notice" class="ih-notice">{{ notice }}</p>
          <p v-if="error" class="error">{{ error }}</p>
          <div v-if="loading" class="ih-loading"><NSpin size="small" /> 加载中…</div>
          <NEmpty v-else-if="!rows.length" description="还没有采集历史——点「全部采集」或等待自动采集" />
          <table v-else class="ih-table">
            <thead>
              <tr>
                <th>时间</th><th>类型</th><th>用时</th><th>来源</th><th>新增</th><th>重放跳过</th><th>失败</th><th>账本总数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rows" :key="r.id" :class="{ sel: selectedId === r.id }" @click="loadDetail(r.id)">
                <td class="num">{{ fmtTime(r.started_at) }}</td>
                <td><span class="tag" :class="r.trigger_type === 'auto' ? 'auto' : 'manual'">{{ TRIGGER_LABEL[r.trigger_type] ?? r.trigger_type }}</span></td>
                <td class="num">{{ fmtDur(r.duration_ms) }}</td>
                <td class="num">{{ r.source_count }}</td>
                <td class="num" :class="{ add: r.inserted > 0 }">{{ r.inserted > 0 ? '+' + r.inserted : '0' }}</td>
                <td class="num">{{ r.duplicates }}</td>
                <td><span v-if="r.failed > 0" class="tag bad">{{ r.failed }} 失败</span><span v-else class="zero">—</span></td>
                <td class="num">{{ r.ledger_total === null ? '—' : r.ledger_total.toLocaleString() }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="ih-pager">
          <span>第 {{ page }} / {{ pageCount }} 页 · 共 {{ total }} 条</span>
          <div class="ih-pg">
            <span class="dim">每页</span>
            <NSelect :value="pageSize" size="tiny" style="width: 84px"
              :options="[{ label: '30', value: 30 }, { label: '50', value: 50 }, { label: '100', value: 100 },
                { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
              @update:value="(v: 30 | 50 | 100 | 500 | 1000) => setPageSize(v)" />
            <NButton size="tiny" :disabled="page <= 1" @click="setPage(page - 1)">‹</NButton>
            <NButton size="tiny" :disabled="page >= pageCount" @click="setPage(page + 1)">›</NButton>
          </div>
        </div>
      </section>

      <aside v-if="selectedId" class="ih-pane ih-right">
        <template v-if="detail">
          <div class="ih-detail-head">
            <div class="ih-dt-title">本次采集详情
              <span class="tag" :class="detail.trigger_type === 'auto' ? 'auto' : 'manual'">{{ TRIGGER_LABEL[detail.trigger_type] ?? detail.trigger_type }}</span>
            </div>
            <div class="ih-dt-meta">
              <span>时间 <b>{{ fmtTime(detail.started_at) }}</b></span>
              <span>用时 <b>{{ fmtDur(detail.duration_ms) }}</b></span>
              <span>来源 <b>{{ detail.source_count }}</b></span>
              <span>新增 <b class="add">{{ detail.inserted }}</b></span>
              <span>账本共 <b>{{ detail.ledger_total === null ? '—' : detail.ledger_total.toLocaleString() }}</b> 条</span>
            </div>
          </div>
          <div class="ih-detail-body">
            <div class="ih-group">
              <h4>有采集结果 <span class="ih-gn">{{ changedSources(detail).length }}</span></h4>
              <div v-for="s in changedSources(detail)" :key="s.id" class="ih-srow">
                <span class="ih-sname">{{ s.label }}</span>
                <span class="ih-st">已采集</span>
                <span class="ih-sres">新增 <b>{{ s.inserted }}</b> 条 · 读 {{ s.rows }} 行</span>
              </div>
              <div v-if="!changedSources(detail).length" class="ih-empty">本轮没有新增</div>
            </div>
            <div class="ih-group">
              <h4>失败 <span class="ih-gn">{{ failedSources(detail).length }}</span></h4>
              <div v-for="s in failedSources(detail)" :key="s.id" class="ih-srow fail">
                <span class="ih-sname">{{ s.label }}</span>
                <span class="ih-st">失败</span>
                <span class="ih-sres">{{ s.error || '未知错误' }}</span>
              </div>
              <div v-if="!failedSources(detail).length" class="ih-empty">全部成功</div>
            </div>
            <div class="ih-group">
              <h4>无变化 <span class="ih-gn">{{ unchangedSources(detail).length }}</span></h4>
              <NButton size="tiny" quaternary @click="showUnchanged = !showUnchanged">
                {{ showUnchanged ? '收起' : '查看' }} {{ unchangedSources(detail).length }} 个无变化来源
              </NButton>
              <div v-if="showUnchanged" class="ih-unchanged-list">
                <div v-for="s in unchangedSources(detail)" :key="s.id" class="ih-srow">
                  <span class="ih-sname">{{ s.label }}</span>
                  <span class="ih-sres">无变化（跳过读取）</span>
                </div>
              </div>
            </div>
          </div>
        </template>
        <div v-else class="ih-detail-empty">
          <NSpin v-if="detailLoading" size="small" />
          <NEmpty v-else description="点左侧任意一次采集，查看逐来源详情" />
        </div>
      </aside>
    </div>
  </div>
</template>

<style>
.ingest-history-view { flex: 1; min-height: 0; display: flex; padding: 12px 14px 14px; overflow: hidden; }
.ih-main { flex: 1; min-width: 0; min-height: 0; display: flex; gap: 12px; }
.ih-pane { min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--panel-shadow); overflow: hidden; }
/* 默认只显示左侧表格；选中某次采集后才展开右侧详情（左右分栏） */
.ih-left { flex: 1; }
.ih-main.with-detail .ih-left { flex: 1.25; }
.ih-right { flex: 1; min-width: 340px; }
.ih-head { flex: none; padding: 13px 16px 10px; border-bottom: 1px solid var(--line); }
.ih-head h2 { margin: 0; font-size: 15px; }
.ih-sub { margin: 2px 0 0; font-size: 11px; color: var(--muted); }
.ih-tools { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-top: 10px; }
.ih-cleanup { margin-left: auto; display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.ih-notice { margin: 0 0 8px; font-size: 12px; color: var(--primary); }
.ih-loading { display: flex; align-items: center; gap: 8px; padding: 28px 12px; color: var(--muted); font-size: 12px; }
.ih-table-wrap { flex: 1; min-height: 0; overflow: auto; }
.ih-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ih-table thead th { position: sticky; top: 0; z-index: 2; text-align: left; font-weight: 600; color: var(--muted); font-size: 11px; padding: 7px 10px; background: var(--panel2); border-bottom: 1px solid var(--line); }
.ih-table tbody td { padding: 8px 10px; border-bottom: 1px solid var(--line); }
.ih-table tbody tr { cursor: pointer; }
.ih-table tbody tr:hover td { background: var(--panel2); }
.ih-table tbody tr.sel td { background: var(--primary-weak); }
.ih-table td.num { font-variant-numeric: tabular-nums; }
.ih-table .add { color: var(--primary); font-weight: 700; }
.ih-table .zero { color: var(--faint); }
.ih-table .tag { display: inline-flex; font-size: 11px; padding: 1px 8px; border-radius: 999px; }
.ih-table .tag.manual { background: var(--primary-weak); color: var(--primary); }
.ih-table .tag.auto { background: var(--panel2); color: var(--ink2); border: 1px solid var(--line); }
.ih-table .tag.bad { background: var(--danger-surface); color: var(--danger); }
.ih-pager { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 9px 16px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
.ih-pg { display: flex; align-items: center; gap: 6px; }
.ih-detail-head { flex: none; padding: 13px 16px 11px; border-bottom: 1px solid var(--line); }
.ih-dt-title { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 700; }
.ih-dt-title .tag { font-size: 11px; padding: 1px 8px; border-radius: 999px; }
.ih-dt-title .tag.manual { background: var(--primary-weak); color: var(--primary); }
.ih-dt-title .tag.auto { background: var(--panel2); color: var(--ink2); border: 1px solid var(--line); }
.ih-dt-meta { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 7px; font-size: 11px; color: var(--muted); }
.ih-dt-meta b { color: var(--ink); font-variant-numeric: tabular-nums; }
.ih-dt-meta b.add { color: var(--primary); }
.ih-detail-body { flex: 1; min-height: 0; overflow: auto; padding: 12px 16px 16px; }
.ih-group + .ih-group { margin-top: 14px; }
.ih-group h4 { margin: 0 0 7px; font-size: 11px; color: var(--muted); font-weight: 600; }
.ih-gn { font-weight: 400; color: var(--faint); }
.ih-srow { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border: 1px solid var(--line); border-radius: 9px; background: var(--panel2); margin-bottom: 5px; font-size: 12px; }
.ih-srow .ih-sname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
.ih-srow .ih-st { font-size: 10px; padding: 0 7px; border-radius: 999px; background: var(--primary-weak); color: var(--primary); }
.ih-srow .ih-sres { color: var(--ink2); white-space: nowrap; }
.ih-srow .ih-sres b { color: var(--primary); }
.ih-srow.fail { border-color: #F0B7C2; background: var(--danger-surface); }
.ih-srow.fail .ih-st { background: transparent; color: var(--danger); }
.ih-srow.fail .ih-sres { color: var(--danger); white-space: normal; }
.ih-empty { font-size: 12px; color: var(--faint); padding: 4px 2px; }
.ih-unchanged-list { margin-top: 6px; }
.ih-detail-empty { flex: 1; display: flex; align-items: center; justify-content: center; }
</style>
