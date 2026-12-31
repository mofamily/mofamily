<script setup lang="ts">
// 墨镜主壳（2026-12-24 v1.1 优化）：移除左右冗余栏与「用量」页签，
// 顶栏统一放来源布局切换/刷新/立即采集/设置/主题；全局筛选状态提升到壳层单一数据源。

import { ref, computed, onMounted, onUnmounted, provide, watch, nextTick } from 'vue';
import { NConfigProvider, NButton, NPopselect, darkTheme, zhCN, dateZhCN, type GlobalThemeOverrides } from 'naive-ui';
import { molensApi } from './api.ts';
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
import { useUsageFilter } from './composables/useUsageFilter.ts';
import UsageView from './components/UsageView.vue';
import SettingsView from './components/SettingsView.vue';
import IngestHistoryView from './components/IngestHistoryView.vue';
import NotificationCenter from './components/NotificationCenter.vue';

const f = useUsageFilter();
watch(() => f.settings.value?.uiScale, scale => {
  document.documentElement.style.zoom = String(scale ?? 1);
});
provide('usageFilter', f);
const active = ref<'usage' | 'history' | 'settings'>('usage');
/** 首页 = 当前「用量」总览页（KPI / 日历 / 榜单 / 明细），不另做空白首页；顶栏导航与品牌标识都可回到它。 */
function goHome(): void {
  active.value = 'usage';
}
const settingsAction = ref<string | null>(null);
provide('openSettings', (action?: string) => { settingsAction.value = action ?? null; active.value = 'settings'; });
provide('settingsAction', settingsAction);
const historyRef = ref<InstanceType<typeof IngestHistoryView> | null>(null);
const historyTotal = ref<number | null>(null);
async function refreshHistoryCount(): Promise<void> {
  try { historyTotal.value = (await molensApi.ingestHistory({ limit: 1, offset: 0 })).total; } catch { /* 忽略 */ }
}
async function openHistory(runId: string | null): Promise<void> {
  active.value = 'history';
  await nextTick();
  await refreshHistoryCount();
  if (runId) historyRef.value?.focusRun(runId);
  else void historyRef.value?.load();
}
async function onIngestClick(): Promise<void> {
  await f.doIngest();
  void refreshHistoryCount();
}
const bodyEl = ref<HTMLElement | null>(null);
// 常驻容器：监听挂这里一次，切页（用量 ↔ 采集报告 ↔ 设置）后不必重新绑定；
// 旧写法把 wheel 监听挂在 .usage-main 上，切走再切回时元素重建 ⇒ 滚轮接管彻底失效（设置页的 bodyEl 在挂载时还未创建，也从没绑上）。
const mainShellEl = ref<HTMLElement | null>(null);
let wheelFrame = 0;
let pendingWheel = 0;
/**
 * 事件目标往上找**最近的可滚动容器**（overflow 可滚 + 真的有溢出）。
 * 内层滚动容器（明细表 / 原始负载 / 日历矩阵 / 设置页各表格）有自己的滚动视口：
 * 滚轮事件冒泡到外层容器后，如果外层无条件 preventDefault，内层就再也收不到原生滚轮，
 * 表现为「表格滚不动」——外层滚到头时甚至整个手势被吞掉。
 */
function scrollableAncestor(target: EventTarget | null): HTMLElement | null {
  let el = target instanceof HTMLElement ? target : null;
  while (el && el !== document.body) {
    const overflowY = getComputedStyle(el).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && el.scrollHeight > el.clientHeight + 1) return el;
    el = el.parentElement;
  }
  return null;
}
/** 停掉外层残留的滚轮动量（指针移到内层容器上时，避免页面还在自己飘）。 */
function stopMomentum(): void {
  pendingWheel = 0;
  if (wheelFrame) { cancelAnimationFrame(wheelFrame); wheelFrame = 0; }
}
function scrollByWheel(event: WheelEvent): void {
  if (active.value !== 'usage' && active.value !== 'settings') return;
  const element = active.value === 'usage'
    ? (mainShellEl.value?.querySelector('.usage-main') as HTMLElement | null)
    : bodyEl.value;
  if (!element || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0) return;
  // 指针落在**内层**滚动容器上 → 不接管，交回浏览器原生滚动：
  // 内层滚到边缘时由 overscroll-behavior:auto 自然冒泡到外层（这才是「表内滚动、滚到底冒泡外层」的本意）。
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const inner = scrollableAncestor(path[0] ?? event.target);
  if (inner && inner !== element) { stopMomentum(); return; }
  const max = element.scrollHeight - element.clientHeight;
  if (max <= 0) return;
  event.preventDefault();
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 24 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
  const stepLimit = Math.max(36, Math.min(72, element.clientHeight * 0.12));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  pendingWheel = Math.max(-120, Math.min(120, pendingWheel + Math.max(-stepLimit, Math.min(stepLimit, event.deltaY * unit))));
  if (reduced) { element.scrollTop += pendingWheel; pendingWheel = 0; return; }
  if (wheelFrame) return;
  const advance = (): void => {
    const distance = Math.sign(pendingWheel) * Math.min(48, Math.max(1, Math.abs(pendingWheel) * 0.24));
    const before = element.scrollTop;
    element.scrollTop += distance;
    pendingWheel -= distance;
    if (Math.abs(pendingWheel) < 0.5 || Math.abs(element.scrollTop - before) < 0.5) {
      pendingWheel = 0; wheelFrame = 0; return;
    }
    wheelFrame = requestAnimationFrame(advance);
  };
  wheelFrame = requestAnimationFrame(advance);
}

type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'molens-theme';
function readSavedTheme(): ThemeChoice | null {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'system' || saved === 'light' || saved === 'dark' ? saved : null;
  } catch { return null; }
}
const savedTheme = readSavedTheme();
const choice = ref<ThemeChoice>(savedTheme ?? 'system');
const systemDark = ref(window.matchMedia('(prefers-color-scheme: dark)').matches);
const isDark = computed(() => choice.value === 'dark' || (choice.value === 'system' && systemDark.value));
let stopThemeBridge: (() => void) | undefined;
const media = window.matchMedia('(prefers-color-scheme: dark)');
const onSystemTheme = (event: MediaQueryListEvent) => { systemDark.value = event.matches; };
function applyDomTheme(): void { document.documentElement.classList.toggle('dark', isDark.value); }
/** 把当前主题写回主进程：原生标题栏（titleBarOverlay）与托盘图标跟随，不只是页面 DOM 变。 */
function syncNativeTheme(): void {
  try { void molensApi.setTheme(choice.value).catch(() => {}); } catch { /* DOM 主题仍生效 */ }
}
async function setTheme(value: ThemeChoice): Promise<void> {
  choice.value = value;
  try { localStorage.setItem(THEME_KEY, value); } catch { /* 隐私模式 */ }
  applyDomTheme();
  syncNativeTheme();
}
applyDomTheme();
media.addEventListener('change', onSystemTheme);
stopThemeBridge = (globalThis as unknown as { molens?: { onNativeThemeChanged?: (cb: (d: boolean) => void) => () => void } }).molens?.onNativeThemeChanged?.(dark => { systemDark.value = dark; }) ?? (() => {});
watch(isDark, applyDomTheme);
onMounted(async () => {
  syncNativeTheme();              // 启动时把本地保存的主题写回原生标题栏
  mainShellEl.value?.addEventListener('wheel', scrollByWheel, { passive: false });
  f.startProgressWatch();          // 采集进度（首启全量回填的实时反馈）
  void f.loadSettings();
  void f.refresh();
  void refreshHistoryCount();      // 顶栏「采集报告」角标
});
onUnmounted(() => {
  f.stopFollowTimer();
  f.stopProgressWatch();
  mainShellEl.value?.removeEventListener('wheel', scrollByWheel);
  if (wheelFrame) cancelAnimationFrame(wheelFrame);
  media.removeEventListener('change', onSystemTheme);
  stopThemeBridge?.();
});

const themeOptions = [
  { label: '跟随系统', value: 'system' },
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
] as const;
const themeLabel = computed(() => ({ system: '跟随系统', light: '浅色', dark: '深色' })[choice.value]);
const themeOverrides = computed<GlobalThemeOverrides>(() => ({
  ...familyThemeOverrides(isDark.value),
  // Naive UI 默认 Tooltip 是黑色气泡，跟随家族浅/深色卡片风格
  Tooltip: {
    color: isDark.value ? '#222824' : '#FFFFFF',
    textColor: isDark.value ? '#E3E9E5' : '#1F2925',
  },
}) as GlobalThemeOverrides);
</script>

<template>
<NConfigProvider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides" :locale="zhCN" :date-locale="dateZhCN">
  <div class="app-shell" :class="{ dark: isDark }">
    <header class="app-header">
      <div class="app-brand app-brand-home" role="button" tabindex="0" title="墨镜 MoLens · 返回首页"
        @click="goHome" @keydown.enter.prevent="goHome" @keydown.space.prevent="goHome">
        <span class="brand-mark-shell" aria-hidden="true">
          <!-- 与 resources/icon.svg 同一套镜片几何（viewBox 96 等比缩放到 32）：交叠椭圆 + 光轴 + 中心点 -->
          <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
            <path d="M4 16h24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" opacity=".55" />
            <path d="M9.7 4.3C20 8.3 20 23.7 9.7 27.7C3.3 22.7 3.3 9.3 9.7 4.3Z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" />
            <path d="M22.3 4.3C12 8.3 12 23.7 22.3 27.7C28.7 22.7 28.7 9.3 22.3 4.3Z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" opacity=".85" />
            <circle cx="16" cy="16" r="1.5" fill="currentColor" />
          </svg>
        </span>
        <span class="brand-copy"><span class="brand-name">墨镜</span><span class="brand-en">MoLens · 调用观测</span></span>
        <span class="brand-family">墨家族</span>
      </div>
      <nav class="app-tabs header-nav" aria-label="页面导航">
        <NButton size="small" :type="active === 'usage' ? 'primary' : 'default'" quaternary
          class="hdr-btn nav-tab" data-nav="home" title="首页：用量总览（KPI / 日历 / 榜单 / 明细）" @click="goHome">首页</NButton>
        <NButton size="small" :type="active === 'history' ? 'primary' : 'default'" quaternary
          class="hdr-btn nav-tab" data-nav="history" title="查看全部采集历史记录（再次点击返回首页）"
          @click="active === 'history' ? goHome() : openHistory(null)">
          采集报告<template v-if="historyTotal !== null"> <span class="hdr-count">{{ historyTotal }}</span></template>
        </NButton>
        <NButton size="small" :type="active === 'settings' ? 'primary' : 'default'" quaternary
          class="hdr-btn nav-tab" data-nav="settings" title="设置（再次点击返回首页）"
          @click="active === 'settings' ? goHome() : (active = 'settings')">⚙ 设置</NButton>
      </nav>
      <div class="header-right">
        <NButton v-if="active === 'usage'" size="small" quaternary class="hdr-btn"
          :title="`来源导航位置：${f.sourceNavLayout.value === 'left' ? '左侧' : '顶部'}，点击切换`"
          @click="f.toggleSourceNavLayout">
          来源：{{ f.sourceNavLayout.value === 'left' ? '左侧' : '顶部' }} ⇄
        </NButton>
        <NButton size="small" :loading="f.loading.value" @click="f.refresh">刷新</NButton>
        <NButton size="small" type="primary" :loading="f.ingesting.value" title="采集所有已接入来源（墨桥通路记账 + 本机适配器），完成后显示总新增与重放跳过数" @click="onIngestClick">全部采集</NButton>
        <NotificationCenter />
        <NPopselect :value="choice" :options="[...themeOptions]" trigger="click" @update:value="(v: ThemeChoice) => setTheme(v)">
          <NButton quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
            {{ themeLabel }}<span class="select-caret">⌄</span>
          </NButton>
        </NPopselect>
      </div>
    </header>

    <main ref="mainShellEl" class="main-shell">
      <div v-if="active === 'usage'" class="layout" :class="`layout-${f.sourceNavLayout.value}`">
        <UsageView @open-history="(id) => openHistory(id)" />
      </div>
      <div v-else-if="active === 'history'" class="history-shell">
        <IngestHistoryView ref="historyRef" />
      </div>
      <div v-else ref="bodyEl" class="pane-scroll settings-scroll" tabindex="0" aria-label="墨镜设置">
        <SettingsView />
      </div>
    </main>
  </div>
</NConfigProvider>
</template>

<style>
/* 补齐墨镜渲染层使用的语义变量与多软件分色板（浅/深自动切换，变量挂 :root 兼顾 Teleport 浮层） */
:root {
  --foreground: var(--ink);
  --muted-foreground: var(--muted);
  --card-foreground: var(--ink);
  --secondary: var(--panel2);
  --danger-surface: #FDECEC;
  --viz-series-1: #2E7D6B;
  --viz-series-2: #3B82F6;
  --viz-series-3: #E07A5F;
  --viz-series-4: #8B5CF6;
  --viz-series-5: #EC4899;
  --viz-series-6: #D97706;
  --viz-series-7: #16A34A;
  --viz-series-8: #DC2626;
  --viz-series-9: #94A3B8;
}
:root.dark {
  --danger-surface: #3A2424;
  --viz-series-1: #4FB3A0;
  --viz-series-2: #60A5FA;
  --viz-series-3: #F0947A;
  --viz-series-4: #A78BFA;
  --viz-series-5: #F472B6;
  --viz-series-6: #FBBF24;
  --viz-series-7: #4ADE80;
  --viz-series-8: #F87171;
  --viz-series-9: #94A3B8;
}
/* 墨镜品牌图标：与 resources/icon.svg 同一套配色（深墨底 + 天蓝镜片），不沿用家族通用绿色 */
.brand-mark-shell {
  background: linear-gradient(160deg, #303C47, #1B242C);
  border-color: rgba(140, 194, 238, .28);
  color: #8CC2EE;
  box-shadow: 0 3px 10px rgba(27, 36, 44, .28), inset 0 1px 0 rgba(255, 255, 255, .10);
}
/* 表格行高统一固定，避免不同表/不同内容导致行高一高一低 */
.grid tbody tr { height: 38px; }
.grid tbody td { height: 38px; box-sizing: border-box; line-height: 20px; padding: 0 8px; vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.grid tbody tr.detail-tr, .grid tbody tr.detail-tr td { height: auto; white-space: normal; }
.app-header { gap: 14px; }
/* 品牌标识可点击返回首页 + 顶栏一级导航（首页 / 采集报告 / 设置） */
.app-brand-home { cursor: pointer; -webkit-app-region: no-drag; border-radius: 10px; padding: 3px 6px; margin-left: -6px; transition: background .15s ease; }
.app-brand-home:hover { background: var(--surface-hover); }
.app-brand-home:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.header-nav { display: flex; align-items: center; gap: 2px; margin-left: 6px; -webkit-app-region: no-drag; }
.header-nav::before { content: ''; width: 1px; height: 18px; background: var(--line); margin-right: 6px; }
.header-right { display: flex; gap: 6px; align-items: center; margin-left: auto; -webkit-app-region: no-drag; }
.dark .header-right .n-button, .dark .header-right .n-button .n-button__content { color: var(--ink) !important; }
.dark .header-right .n-button.n-button--primary-type,
.dark .header-right .n-button.n-button--primary-type .n-button__content { color: #fff !important; }
.dark .about-grid .n-tag { background: var(--primary-weak) !important; color: var(--ink) !important; }
/* 弹窗关闭不依赖 transitionend（低帧率/无头渲染下可能丢失导致弹窗残留） */
.n-modal, .n-modal-mask, .fade-in-scale-up-transition-leave-active, .fade-in-scale-up-transition-enter-active {
  transition-duration: 0.01ms !important; animation-duration: 0.01ms !important;
}
.select-caret { color: var(--muted); font-size: 12px; margin-left: 4px; }
.main-shell { flex: 1; min-height: 0; overflow: hidden; position: relative; display: flex; }
.layout { flex: 1; min-height: 0; min-width: 0; display: flex; }
.layout-left { flex-direction: row; }
.layout-left .usage-view { flex: 1; min-width: 0; min-height: 0; height: 100%; overflow: hidden; display: grid; grid-template-columns: var(--rail-w, 158px) minmax(0, 1fr); }
.layout-top .usage-view { flex: 1; min-width: 0; min-height: 0; height: 100%; overflow: hidden; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
.settings-scroll { flex: 1; min-height: 0; overflow: hidden; overscroll-behavior: contain; outline: none; }
.settings-scroll .settings-shell { height: 100%; }
.history-shell { flex: 1; min-width: 0; min-height: 0; display: flex; overflow: hidden; }
.hdr-count { font-size: 11px; color: var(--muted); margin-left: 2px; font-variant-numeric: tabular-nums; }
.pane-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; outline: none; padding: 16px 18px 22px; }
.mono { font-family: Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.error { color: var(--danger); }
.ok { color: var(--success); }
.note { color: var(--muted); }
h2 { font-size: 17px; margin: 0 0 6px; color: var(--ink); }
.view-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; gap: 12px; }
.head-actions { display: flex; align-items: center; gap: 8px; }
.stats-line { color: var(--faint); margin: 0 0 14px; line-height: 1.7; }
.seg-title { font-size: 14px; margin: 0 0 12px; color: var(--ink); }
.seg-count { color: var(--faint); font-size: 12px; font-weight: 400; margin-left: 6px; }
.empty-hint { color: var(--faint); padding: 24px; text-align: center; font-size: 13px; }
.section-card { margin-bottom: 14px; padding: 16px 18px; border: 1px solid var(--line); border-radius: 16px; background: var(--panel-glass); }
.table-scroll { overflow: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
table.grid { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; }
table.grid th, table.grid td { padding: 9px 12px; border-bottom: 1px solid var(--border-soft); text-align: left; overflow-wrap: anywhere; white-space: nowrap; }
table.grid th { color: var(--muted); font-weight: 650; background: var(--panel2); position: sticky; top: 0; z-index: 4; }
table.grid td.num { text-align: right; font-family: Consolas, monospace; font-variant-numeric: tabular-nums; }
table.grid tbody tr:last-child td { border-bottom: 0; }
table.grid tbody tr:hover td { background: var(--surface-hover); }
</style>
