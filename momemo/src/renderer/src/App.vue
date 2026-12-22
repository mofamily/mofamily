<script setup lang="ts">
// 墨忆单页工作台（V18）：三列布局，全部功能一屏直读，无页签切换。
//   左栏 268px = 采集控制（按钮/进度/源开关/设置）
//   中栏 1fr   = 记忆浏览（条目/层级/包/冲突 四合一）+ 检索
//   右栏 292px = 库况指标 + 家族接入（墨库/MCP 弹窗按需加载）
// 布局铁律（2026-12-04 用户定案）：页面不滚动、栏不滚动、滚动条只属于每张卡片内容区。
// 技能安装统一在墨枢管理（墨枢 MemorySkillsPanel 同一目录同一账本面），墨忆不再提供第二套入口。
// 采集完成后（CollectPane emit）联动刷新浏览卡与库况卡——单页共享同一轮结果。

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { darkTheme, NButton, NConfigProvider, NPopselect, type GlobalThemeOverrides } from 'naive-ui';
import { momemoApi } from './api.ts';
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
import CollectPane from './components/CollectPane.vue';
import OverviewHome from './components/OverviewHome.vue';
import MetricsPane from './components/MetricsPane.vue';
import IntegrationsPane from './components/IntegrationsPane.vue';

type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'momemo-theme';
function readSavedTheme(): ThemeChoice | null {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === 'system' || saved === 'light' || saved === 'dark' ? saved : null;
  } catch { return null; }
}
const savedTheme = readSavedTheme();
const theme = ref<ThemeChoice>(savedTheme ?? 'system');
const systemDark = ref(window.matchMedia('(prefers-color-scheme: dark)').matches);
const isDark = computed(() => theme.value === 'dark' || (theme.value === 'system' && systemDark.value));
const media = window.matchMedia('(prefers-color-scheme: dark)');
const onMedia = (event: MediaQueryListEvent) => { systemDark.value = event.matches; };
let disposeTheme = () => {};
let themeTouched = false;

function applyDomTheme(): void {
  document.documentElement.classList.toggle('dark', isDark.value);
}
function syncNativeTheme(): void {
  try { void momemoApi.setTheme(theme.value).catch(() => { /* DOM 主题仍生效 */ }); }
  catch { /* 桥未建立时 DOM 主题仍生效 */ }
}
async function chooseTheme(value: ThemeChoice): Promise<void> {
  themeTouched = true;
  theme.value = value;
  try { localStorage.setItem(THEME_KEY, value); } catch { /* 隐私模式 */ }
  applyDomTheme();
  syncNativeTheme();
}
applyDomTheme();
syncNativeTheme();
media.addEventListener('change', onMedia);
disposeTheme = momemoApi.onNativeThemeChanged(dark => { systemDark.value = dark; });
watch(isDark, applyDomTheme);
onMounted(async () => {
  if (savedTheme !== null || themeTouched) return;
  try {
    const nativeTheme = await momemoApi.themeGet();
    if (!themeTouched && (nativeTheme === 'system' || nativeTheme === 'light' || nativeTheme === 'dark')) {
      await chooseTheme(nativeTheme);
    }
  } catch { /* 跟随系统 */ }
});
onBeforeUnmount(() => { media.removeEventListener('change', onMedia); disposeTheme(); });

const themeOptions = [
  { label: '跟随系统', value: 'system' },
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
] as const;
const themeLabel = computed(() => ({ system: '跟随系统', light: '浅色', dark: '深色' })[theme.value]);
const themeOverrides = computed<GlobalThemeOverrides>(() => familyThemeOverrides(isDark.value) as GlobalThemeOverrides);

// 采集联动：一轮采集结束后刷新浏览卡与库况卡
const browserRef = ref<InstanceType<typeof OverviewHome> | null>(null);
const metricsRef = ref<InstanceType<typeof MetricsPane> | null>(null);
function onCollected(): void {
  void browserRef.value?.refresh();
  void metricsRef.value?.refresh();
}

// ── 列宽拖拽（2026-12-06 家族拉齐，墨库同款）：左/右栏拖拽调宽，localStorage 记忆 ──
const savedLayout = (() => {
  try { return JSON.parse(localStorage.getItem('momemo-layout') ?? '{}') as { left?: number; right?: number }; }
  catch { return {} as { left?: number; right?: number }; }
})();
function clampW(v: number, min: number, max: number): number { return Math.min(max, Math.max(min, Math.round(v))); }
const leftWidth = ref(clampW(typeof savedLayout.left === 'number' ? savedLayout.left : 268, 224, 520));
const rightWidth = ref(clampW(typeof savedLayout.right === 'number' ? savedLayout.right : 292, 264, 520));
function saveLayout(): void {
  localStorage.setItem('momemo-layout', JSON.stringify({ left: leftWidth.value, right: rightWidth.value }));
}
const resizingLayout = ref(false);
let resizing: 'left' | 'right' | null = null;
let resizeStartX = 0;
let resizeStartW = 0;
function startLeftResize(e: MouseEvent): void {
  resizing = 'left'; resizeStartX = e.clientX; resizeStartW = leftWidth.value;
  resizingLayout.value = true; // 拖拽中关闭列宽过渡动画，否则跟手迟滞
  window.addEventListener('mousemove', onResizeMove);
  window.addEventListener('mouseup', endResize);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}
function startRightResize(e: MouseEvent): void {
  resizing = 'right'; resizeStartX = e.clientX; resizeStartW = rightWidth.value;
  resizingLayout.value = true;
  window.addEventListener('mousemove', onResizeMove);
  window.addEventListener('mouseup', endResize);
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}
function onResizeMove(e: MouseEvent): void {
  if (resizing === 'left') { leftWidth.value = clampW(resizeStartW + (e.clientX - resizeStartX), 224, 520); saveLayout(); }
  else if (resizing === 'right') { rightWidth.value = clampW(resizeStartW - (e.clientX - resizeStartX), 264, 520); saveLayout(); }
}
function endResize(): void {
  resizing = null;
  resizingLayout.value = false;
  window.removeEventListener('mousemove', onResizeMove);
  window.removeEventListener('mouseup', endResize);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
}
onBeforeUnmount(endResize);
</script>

<template>
  <NConfigProvider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides">
  <div class="app-shell" :class="{ dark: isDark }">
    <header class="app-header">
      <div class="app-brand" title="墨忆 MoMemo · 墨坊家族">
        <span class="brand-mark-shell" aria-hidden="true">
          <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
            <path d="M4 24 Q11 7 28 9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
            <circle cx="7.5" cy="27" r="1.9" fill="currentColor" opacity=".75" />
            <circle cx="14" cy="25.5" r="1.6" fill="currentColor" opacity=".55" />
            <circle cx="20.5" cy="23.6" r="1.3" fill="currentColor" opacity=".4" />
          </svg>
        </span>
        <span class="brand-copy"><span class="brand-name">墨忆</span><span class="brand-en">MoMemo · 记忆总线</span></span>
        <span class="brand-family">墨家族</span>
      </div>
      <div class="header-hint">采集 → 浏览 → 检索 → 写回，一屏完成</div>
      <!-- header-right 占位：WCO 让位公式在 .app-header 上，原生三键落在本区右侧 -->
      <div class="header-right theme-switch">
        <NPopselect :value="theme" :options="[...themeOptions]" trigger="click" @update:value="(v: ThemeChoice) => chooseTheme(v)">
          <NButton quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
            <svg v-if="theme === 'system'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 21h8M12 16v5" /></svg>
            <svg v-else-if="theme === 'light'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
            <svg v-else class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 14.2A8.5 8.5 0 0 1 9.8 3.4 8.5 8.5 0 1 0 20.6 14.2Z" /></svg>
            <span>{{ themeLabel }}</span><span class="select-caret">⌄</span>
          </NButton>
        </NPopselect>
      </div>
    </header>

    <main class="app-body">
      <!-- 三列工作台：左/右栏可拖拽调宽（家族统一）；fx-scope = 现代化质感套件作用域，.pane 自动获得卡片质感 -->
      <div class="workbench fx-scope" :class="{ 'no-anim': resizingLayout }" :style="{ '--left-width': leftWidth + 'px', '--right-width': rightWidth + 'px' }">
        <div class="col-resizer resizer-left" title="拖拽调整左栏宽度" @mousedown.prevent="startLeftResize"></div>
        <div class="col-resizer resizer-right" title="拖拽调整右栏宽度" @mousedown.prevent="startRightResize"></div>
        <div class="col col-left">
          <CollectPane @collected="onCollected" />
        </div>
        <div class="col col-center">
          <OverviewHome ref="browserRef" class="browser-slot" />
        </div>
        <div class="col col-right">
          <MetricsPane ref="metricsRef" class="metrics-slot" />
          <IntegrationsPane class="integrate-slot" />
        </div>
      </div>
    </main>
  </div>
  </NConfigProvider>
</template>

<style>
/* 家族共同变量/标题栏/品牌/滚动条见 docs/family/design/family-theme.css。
   这里只保留墨忆三列工作台布局（页面/栏不滚动，卡片内容区各自滚动）。 */
.app-header { gap: 14px; }
.header-hint { flex: 1; text-align: center; color: var(--muted); font-size: 12px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.theme-switch { display: flex; gap: 4px; -webkit-app-region: no-drag; }
.select-caret { color: var(--muted); font-size: 12px; margin-left: 4px; }

/* 三列工作台：高度给死，页面与栏都不滚动；左/右栏拖拽调宽（家族统一，把手样式在 family-modern.css） */
.app-body { flex: 1; min-height: 0; overflow: hidden; padding: 14px; }
.workbench {
  height: 100%; min-height: 0; overflow: hidden;
  display: grid; grid-template-columns: var(--left-width, 268px) minmax(0, 1fr) var(--right-width, 292px); gap: 14px;
  transition: grid-template-columns .18s ease;
}
.workbench.no-anim { transition: none; }
.col { display: flex; flex-direction: column; gap: 12px; min-width: 0; min-height: 0; overflow: hidden; }
.col-left .collect-pane { flex: 1; }
.col-center { grid-column: 2; }
.col-right { grid-column: 3; }
.browser-slot { flex: 1; min-height: 0; }
.metrics-slot { flex-shrink: 0; }
.integrate-slot { flex: 1; }

/* 通用 pane（与 family-theme.css 同语汇：卡片 = 固定标题 + 内容区内部滚动）。
   注意 family-theme 的 .pane 自带 height:100%——工作台里卡片是 flex 子项，
   高度一律由槽位 flex 分配，这里必须解掉 100%（否则 basis 取满栏，兄弟卡被挤没）。 */
.workbench .pane { height: auto; }
.pane {
  min-width: 0; min-height: 0; overflow: hidden; position: relative;
  background: var(--panel-glass); border: 1px solid var(--line);
  border-radius: var(--card-radius, 16px); box-shadow: var(--panel-shadow);
  backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
}
.pane-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px 11px; border-bottom: 1px solid var(--line); flex-shrink: 0;
}
.pane-head h3 { margin: 0; color: var(--ink); font-size: 15px; font-weight: 700; }
.pane-body {
  flex: 1 1 auto; min-height: 0; overflow: auto; overscroll-behavior: contain;
  padding: 14px 18px 18px;
}
.ok { color: var(--success); font-size: 12px; margin: 4px 0; }
.error { color: var(--danger); font-size: 12px; margin: 4px 0; }
</style>
