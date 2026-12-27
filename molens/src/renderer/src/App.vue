<script setup lang="ts">
// 墨镜主壳（2026-12-24 v1.1 优化）：移除左右冗余栏与「用量」页签，
// 顶栏统一放来源布局切换/刷新/立即采集/设置/主题；全局筛选状态提升到壳层单一数据源。

import { ref, computed, onMounted, onUnmounted, provide, watch } from 'vue';
import { NConfigProvider, NButton, NPopselect, darkTheme, zhCN, dateZhCN, type GlobalThemeOverrides } from 'naive-ui';
import { molensApi } from './api.ts';
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
import { useUsageFilter } from './composables/useUsageFilter.ts';
import UsageView from './components/UsageView.vue';
import SettingsView from './components/SettingsView.vue';
import NotificationCenter from './components/NotificationCenter.vue';

const f = useUsageFilter();
watch(() => f.settings.value?.uiScale, scale => {
  document.documentElement.style.zoom = String(scale ?? 1);
});
provide('usageFilter', f);
const active = ref<'usage' | 'settings'>('usage');
const settingsAction = ref<string | null>(null);
provide('openSettings', (action?: string) => { settingsAction.value = action ?? null; active.value = 'settings'; });
provide('settingsAction', settingsAction);
const bodyEl = ref<HTMLElement | null>(null);
let wheelFrame = 0;
let pendingWheel = 0;

let usageScrollEl: HTMLElement | null = null;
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
  const element = (bodyEl.value ?? usageScrollEl);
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
let themeTouched = false;

function applyDomTheme(): void { document.documentElement.classList.toggle('dark', isDark.value); }
function syncNativeTheme(): void {
  try { void molensApi.setTheme(choice.value).catch(() => {}); } catch { /* DOM 主题仍生效 */ }
}
async function setTheme(value: ThemeChoice): Promise<void> {
  themeTouched = true;
  choice.value = value;
  try { localStorage.setItem(THEME_KEY, value); } catch { /* 隐私模式 */ }
  applyDomTheme();
}
applyDomTheme();
media.addEventListener('change', onSystemTheme);
stopThemeBridge = (globalThis as unknown as { molens?: { onNativeThemeChanged?: (cb: (d: boolean) => void) => () => void } }).molens?.onNativeThemeChanged?.(dark => { systemDark.value = dark; }) ?? (() => {});
watch(isDark, applyDomTheme);
onMounted(async () => {
  usageScrollEl = document.querySelector('.usage-main');
  usageScrollEl?.addEventListener('wheel', scrollByWheel, { passive: false });
  bodyEl.value?.addEventListener('wheel', scrollByWheel, { passive: false });
  f.startProgressWatch();          // 采集进度（首启全量回填的实时反馈）
  void f.loadSettings();
  void f.refresh();
});
onUnmounted(() => {
  f.stopFollowTimer();
  f.stopProgressWatch();
  usageScrollEl?.removeEventListener('wheel', scrollByWheel);
  bodyEl.value?.removeEventListener('wheel', scrollByWheel);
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
      <div class="app-brand" title="墨镜 MoLens · 墨家族">
        <span class="brand-mark-shell" aria-hidden="true">
          <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
            <path d="M2.5 16h27" stroke="currentColor" stroke-width="1.2" opacity=".35" />
            <path d="M11 7.5c5 3.4 5 13.6 0 17-4.8-3.4-4.8-13.6 0-17Z" fill="none" stroke="currentColor" stroke-width="1.8" />
            <path d="M21 7.5c-5 3.4-5 13.6 0 17 4.8-3.4-5-13.6 0-17Z" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".8" />
            <circle cx="16" cy="16" r="1.2" fill="currentColor" />
          </svg>
        </span>
        <span class="brand-copy"><span class="brand-name">墨镜</span><span class="brand-en">MoLens · 调用观测</span></span>
        <span class="brand-family">墨家族</span>
      </div>
      <div class="header-right">
        <NButton v-if="active === 'usage'" size="small" quaternary class="hdr-btn"
          :title="`来源导航位置：${f.sourceNavLayout.value === 'left' ? '左侧' : '顶部'}，点击切换`"
          @click="f.toggleSourceNavLayout">
          来源：{{ f.sourceNavLayout.value === 'left' ? '左侧' : '顶部' }} ⇄
        </NButton>
        <NButton size="small" :loading="f.loading.value" @click="f.refresh">刷新</NButton>
        <NButton size="small" type="primary" :loading="f.ingesting.value" title="采集所有已接入来源（墨桥通路记账 + 本机适配器），完成后显示总新增与重放跳过数" @click="f.doIngest">全部采集</NButton>
        <NotificationCenter />
        <NButton size="small" :type="active === 'settings' ? 'primary' : 'default'" quaternary
          title="设置" @click="active = active === 'settings' ? 'usage' : 'settings'">⚙ 设置</NButton>
        <NPopselect :value="choice" :options="[...themeOptions]" trigger="click" @update:value="(v: ThemeChoice) => setTheme(v)">
          <NButton quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
            {{ themeLabel }}<span class="select-caret">⌄</span>
          </NButton>
        </NPopselect>
      </div>
    </header>

    <main class="main-shell">
      <div v-if="active === 'usage'" class="layout" :class="`layout-${f.sourceNavLayout.value}`">
        <UsageView />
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
/* 表格行高统一固定，避免不同表/不同内容导致行高一高一低 */
.grid tbody tr { height: 38px; }
.grid tbody td { height: 38px; box-sizing: border-box; line-height: 20px; padding: 0 8px; vertical-align: middle; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.grid tbody tr.detail-tr, .grid tbody tr.detail-tr td { height: auto; white-space: normal; }
.app-header { gap: 14px; }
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
