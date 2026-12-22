<script setup lang="ts">
// 墨镜主壳（2026-12-07 三列工作台重构，家族同款形态）：左 rail 导航（naive 化）｜中内容 pane（滚动条只属于内容区）｜右账本速览。
// 视图 = 四个问题：总账（花了多少）/ 渠道（哪个用得最多）/ 明细（谁在什么时候用了什么）/ 失败（哪次是哪条渠道的锅）+ 设置。

import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { NConfigProvider, NButton, NPopselect, darkTheme, type GlobalThemeOverrides } from 'naive-ui';
import { molensApi, type StatsView } from './api.ts';
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
import OverviewView from './components/OverviewView.vue';
import ChannelsView from './components/ChannelsView.vue';
import EventsView from './components/EventsView.vue';
import FailuresView from './components/FailuresView.vue';
import SettingsView from './components/SettingsView.vue';

const VIEWS = [
  { key: 'overview', label: '总账' },
  { key: 'channels', label: '渠道' },
  { key: 'events', label: '明细' },
  { key: 'failures', label: '失败' },
  { key: 'settings', label: '设置' },
] as const;
type ViewKey = typeof VIEWS[number]['key'];
const active = ref<ViewKey>('overview');
const bodyEl = ref<HTMLElement | null>(null);
let wheelFrame = 0;
let pendingWheel = 0;

// 右栏账本速览（观测数据全部来自本地账本，不上云）
const quick = ref<StatsView | null>(null);
const shortDir = computed(() => {
  const dir = quick.value?.dataDir ?? '';
  return dir.length > 26 ? `…${dir.slice(-24)}` : dir || '—';
});
async function loadQuick(): Promise<void> {
  try { quick.value = await molensApi.stats(); } catch { /* 桥未就绪时保持 '—' */ }
}

function scrollByWheel(event: WheelEvent): void {
  const element = bodyEl.value;
  if (!element || event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.deltaY === 0) return;
  const max = element.scrollHeight - element.clientHeight;
  if (max <= 0) return;
  event.preventDefault();
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 24 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
  const stepLimit = Math.max(36, Math.min(72, element.clientHeight * 0.12));
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  pendingWheel = Math.max(-120, Math.min(120, pendingWheel + Math.max(-stepLimit, Math.min(stepLimit, event.deltaY * unit))));
  if (reduced) {
    element.scrollTop += pendingWheel;
    pendingWheel = 0;
    return;
  }
  if (wheelFrame) return;
  const advance = (): void => {
    const distance = Math.sign(pendingWheel) * Math.min(48, Math.max(1, Math.abs(pendingWheel) * 0.24));
    const before = element.scrollTop;
    element.scrollTop += distance;
    pendingWheel -= distance;
    if (Math.abs(pendingWheel) < 0.5 || Math.abs(element.scrollTop - before) < 0.5) {
      pendingWheel = 0;
      wheelFrame = 0;
      return;
    }
    wheelFrame = requestAnimationFrame(advance);
  };
  wheelFrame = requestAnimationFrame(advance);
}

watch(active, () => {
  pendingWheel = 0;
  if (wheelFrame) cancelAnimationFrame(wheelFrame);
  wheelFrame = 0;
  bodyEl.value?.scrollTo({ top: 0 });
});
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

function applyDomTheme(): void {
  document.documentElement.classList.toggle('dark', isDark.value);
}
function syncNativeTheme(): void {
  try { void molensApi.setTheme(choice.value).catch(() => { /* DOM 主题仍生效 */ }); }
  catch { /* 桥未建立时 DOM 主题仍生效 */ }
}
async function setTheme(value: ThemeChoice): Promise<void> {
  themeTouched = true;
  choice.value = value;
  try { localStorage.setItem(THEME_KEY, value); } catch { /* 隐私模式 */ }
  applyDomTheme();
  syncNativeTheme();
}
// 模块求值即恢复 DOM 并同步主进程（T-04），不等 onMounted。
applyDomTheme();
syncNativeTheme();
media.addEventListener('change', onSystemTheme);
stopThemeBridge = molensApi.onNativeThemeChanged(dark => { systemDark.value = dark; });
watch(isDark, applyDomTheme);
onMounted(async () => {
  bodyEl.value?.addEventListener('wheel', scrollByWheel, { passive: false });
  void loadQuick();
  if (savedTheme !== null || themeTouched) return;
  try {
    const nativeTheme = await molensApi.themeGet();
    if (!themeTouched && (nativeTheme === 'system' || nativeTheme === 'light' || nativeTheme === 'dark')) {
      await setTheme(nativeTheme);
    }
  } catch { /* 桥异常时保留本地主题 */ }
});
onUnmounted(() => {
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
const themeOverrides = computed<GlobalThemeOverrides>(() => familyThemeOverrides(isDark.value) as GlobalThemeOverrides);
</script>

<template>
<NConfigProvider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides">
  <div class="app-shell" :class="{ dark: isDark }">
    <header class="app-header">
      <div class="app-brand" title="墨镜 MoLens · 墨坊家族">
        <span class="brand-mark-shell" aria-hidden="true">
          <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
            <path d="M2.5 16h27" stroke="currentColor" stroke-width="1.2" opacity=".35" />
            <path d="M11 7.5c5 3.4 5 13.6 0 17-4.8-3.4-4.8-13.6 0-17Z" fill="none" stroke="currentColor" stroke-width="1.8" />
            <path d="M21 7.5c-5 3.4-5 13.6 0 17 4.8-3.4 4.8-13.6 0-17Z" fill="none" stroke="currentColor" stroke-width="1.5" opacity=".8" />
            <circle cx="16" cy="16" r="1.2" fill="currentColor" />
          </svg>
        </span>
        <span class="brand-copy"><span class="brand-name">墨镜</span><span class="brand-en">MoLens · 调用观测</span></span>
        <span class="brand-family">墨家族</span>
      </div>
      <div class="header-right theme-switch">
        <NPopselect :value="choice" :options="[...themeOptions]" trigger="click" @update:value="(v: ThemeChoice) => setTheme(v)">
          <NButton quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
            {{ themeLabel }}<span class="select-caret">⌄</span>
          </NButton>
        </NPopselect>
      </div>
    </header>

    <!-- 三列工作台（家族同款）：左 rail 导航 ｜ 中内容 pane（滚动条只属于内容区）｜ 右账本速览 -->
    <main class="workbench fx-scope">
      <aside class="pane rail-pane">
        <h3 class="rail-title">墨镜视图</h3>
        <nav class="app-tabs" role="tablist" aria-label="墨镜视图">
          <NButton v-for="v in VIEWS" :key="v.key" quaternary size="small" role="tab"
            class="app-tab" :class="{ active: active === v.key }" :aria-pressed="active === v.key"
            @click="active = v.key">{{ v.label }}</NButton>
        </nav>
        <p class="dim note rail-foot">观测数据全部来自本地账本，不上云。</p>
      </aside>
      <section class="pane content-pane">
        <div ref="bodyEl" class="pane-scroll" tabindex="0" aria-label="墨镜账本内容">
          <OverviewView v-if="active === 'overview'" />
          <ChannelsView v-else-if="active === 'channels'" />
          <EventsView v-else-if="active === 'events'" />
          <FailuresView v-else-if="active === 'failures'" />
          <SettingsView v-else />
        </div>
      </section>
      <aside class="pane quick-pane">
        <h3 class="rail-title">账本速览</h3>
        <div class="quick-rows">
          <div class="quick-row"><span class="dim">账本事件</span><b class="mono">{{ quick?.events ?? '—' }}</b></div>
          <div class="quick-row"><span class="dim">渠道</span><b class="mono">{{ quick?.upstreams?.length ?? '—' }}</b></div>
          <div class="quick-row"><span class="dim">接出方</span><b class="mono">{{ quick?.softwares?.length ?? '—' }}</b></div>
          <div class="quick-row"><span class="dim">首次入账</span><span class="mono dim2">{{ quick?.firstTime?.slice(0, 10) || '—' }}</span></div>
          <div class="quick-row"><span class="dim">最近入账</span><span class="mono dim2">{{ quick?.lastTime?.slice(0, 10) || '—' }}</span></div>
          <div class="quick-row"><span class="dim">数据根</span><span class="mono dim2 qd" :title="quick?.dataDir">{{ shortDir }}</span></div>
        </div>
        <p class="dim note rail-foot">总账页可立即采集；账本端点仅供家族产品经 Bearer 令牌读取。</p>
      </aside>
    </main>
  </div>
</NConfigProvider>
</template>

<style>
/* 共同色板/标题栏/品牌/表格来自 family-theme.css + family-modern.css（fx-scope 现代质感）；
   2026-12-07 三列工作台重构：滚动条只属于中栏内容区（布局铁律）。 */
.app-header { gap: 14px; }
.theme-switch { display: flex; gap: 4px; -webkit-app-region: no-drag; margin-left: auto; }
.select-caret { color: var(--muted); font-size: 12px; margin-left: 4px; }

/* 三列工作台：左 rail 导航 ｜ 中内容 pane ｜ 右账本速览；高度给死，滚动只发生在中栏内容区 */
.workbench {
  flex: 1; min-height: 0; overflow: hidden; position: relative;
  display: grid; grid-template-columns: 200px minmax(320px, 1fr) 264px; gap: 12px; padding: 12px;
}
.rail-pane, .content-pane, .quick-pane {
  display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden;
  background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--card-radius);
  box-shadow: var(--panel-shadow); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.rail-pane { padding: 14px 12px; gap: 6px; }
.rail-title { font-size: 13px; margin: 0 0 2px; color: var(--ink); }
.app-tabs { display: flex; flex-direction: column; gap: 4px; }
.app-tab { justify-content: flex-start; width: 100%; color: var(--muted); }
.app-tab.active { background: var(--primary-weak); color: var(--primary); font-weight: 650; }
.app-tab:hover { color: var(--ink); }
.rail-foot { margin-top: auto; font-size: 11px; line-height: 1.6; }
.content-pane { flex: 1; }
.pane-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; outline: none; padding: 16px 18px 22px; }
.quick-pane { padding: 14px 12px; gap: 8px; }
.quick-rows { display: flex; flex-direction: column; gap: 9px; }
.quick-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 12px; }
.quick-row b { font-variant-numeric: tabular-nums; }
.qd { max-width: 148px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
h2 { font-size: 17px; margin: 0 0 6px; color: var(--ink); }
.mono { font-family: Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.error { color: var(--danger); }
.ok { color: var(--success); }
.note { color: var(--muted); }
.spacer { flex: 1; }

.view-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; gap: 12px; }
.head-actions { display: flex; align-items: center; gap: 8px; }
.stats-line { color: var(--faint); margin: 0 0 14px; line-height: 1.7; }
.seg-title { font-size: 14px; margin: 0 0 12px; color: var(--ink); }
.seg-count { color: var(--faint); font-size: 12px; font-weight: 400; margin-left: 6px; }
.empty-hint { color: var(--faint); padding: 24px; text-align: center; font-size: 13px; }

.section-card { margin-bottom: 14px; padding: 16px 18px; border: 1px solid var(--line); border-radius: 16px; background: var(--panel-glass); box-shadow: var(--panel-shadow); }
.table-scroll { overflow: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
table.grid { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; }
table.grid th, table.grid td { padding: 10px 12px; border-bottom: 1px solid var(--border-soft); text-align: left; overflow-wrap: anywhere; white-space: nowrap; }
table.grid th { color: var(--muted); font-weight: 650; background: var(--panel2); position: sticky; top: 0; z-index: 1; }
table.grid td.num { text-align: right; font-family: Consolas, monospace; font-variant-numeric: tabular-nums; }
table.grid tbody tr:last-child td { border-bottom: 0; }
table.grid tbody tr:hover td { background: var(--surface-hover); }
/* 工作台中栏更窄：明细页长路径换行，不横向溢出（其他表格保持 nowrap） */
.events-view table.grid td { white-space: normal; }
@media (max-width: 1080px) {
  /* 窄窗（最小 900）：速览栏让位，双列 */
  .workbench { grid-template-columns: 184px minmax(0, 1fr); gap: 10px; padding: 10px; }
  .quick-pane { display: none; }
}
</style>
