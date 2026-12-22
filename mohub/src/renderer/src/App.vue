<script setup lang="ts">
// 墨枢主壳：单界面三列——左目标栏 / 中工作页面 / 右派发卡，各区域独立滚动。
// 家族铁律：三态主题（T-04 启动同步）、naive-ui 组件、状态簇。
import { ref, onMounted, onUnmounted } from 'vue';
import { NConfigProvider, darkTheme, NButton, NPopselect } from 'naive-ui';
import { useTheme } from './composables/useTheme.ts';
import TargetRail from './components/TargetRail.vue';
import SessionPane from './components/SessionPane.vue';
import MemorySkillsPanel from './components/MemorySkillsPanel.vue';
import DispatchPane from './components/DispatchPane.vue';
import { mohubApi, SOFTWARE_KEYS, SOFTWARE_LABELS, type AgentStatus } from './api.ts';

const { choice, isDark, themeLabel, themeOverrides, set } = useTheme();
const centerPage = ref<'sessions' | 'memory' | 'skills'>('sessions');

// 顶栏状态簇：三源运行点（15s 轮询，与左栏同节奏）
const runningMap = ref<Record<string, boolean>>({});
let statusTimer: ReturnType<typeof setInterval> | null = null;
async function pollStatus(): Promise<void> {
  try {
    const st = (await mohubApi.statusAll()) as Record<string, AgentStatus>;
    runningMap.value = Object.fromEntries(SOFTWARE_KEYS.map(sw => [sw, st[sw]?.running === true]));
  } catch { /* 主进程未就绪时静默 */ }
}
onMounted(() => {
  void pollStatus();
  statusTimer = setInterval(() => { void pollStatus(); }, 15_000);
});
onUnmounted(() => { if (statusTimer) clearInterval(statusTimer); });

const themeOptions = [
  { label: '跟随系统', value: 'system' },
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
] as const;

// ── 列宽拖拽（2026-12-06 家族拉齐，墨库同款）：左/右栏拖拽调宽，localStorage 记忆 ──
const savedLayout = (() => {
  try { return JSON.parse(localStorage.getItem('mohub-layout') ?? '{}') as { left?: number; right?: number }; }
  catch { return {} as { left?: number; right?: number }; }
})();
function clampW(v: number, min: number, max: number): number { return Math.min(max, Math.max(min, Math.round(v))); }
const leftWidth = ref(clampW(typeof savedLayout.left === 'number' ? savedLayout.left : 272, 220, 520));
const rightWidth = ref(clampW(typeof savedLayout.right === 'number' ? savedLayout.right : 300, 264, 520));
function saveLayout(): void {
  localStorage.setItem('mohub-layout', JSON.stringify({ left: leftWidth.value, right: rightWidth.value }));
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
  if (resizing === 'left') { leftWidth.value = clampW(resizeStartW + (e.clientX - resizeStartX), 220, 520); saveLayout(); }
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
onUnmounted(endResize);
</script>

<template>
  <n-config-provider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides">
    <div class="app-shell">
      <header class="app-header">
        <div class="app-brand" title="墨枢 MoHub · 墨家族">
          <span class="brand-mark-shell" aria-hidden="true">
            <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
              <circle cx="16" cy="14" r="4.4" fill="none" stroke="currentColor" stroke-width="2.2" />
              <path d="M13.3 17.3 8 24.5 M18.7 17.3 24 24.5 M16 9.4 16 4.8" fill="none" stroke="currentColor"
                stroke-width="1.8" stroke-linecap="round" />
              <circle cx="7" cy="26" r="2" fill="currentColor" opacity=".75" />
              <circle cx="25" cy="26" r="2" fill="currentColor" opacity=".75" />
              <circle cx="16" cy="3.6" r="1.8" fill="currentColor" opacity=".6" />
            </svg>
          </span>
          <span class="brand-copy"><span class="brand-name">墨枢</span><span class="brand-en">MoHub · 调度工作台</span></span>
          <span class="brand-family">墨家族</span>
        </div>
        <!-- 状态簇：一眼看全三源运行状态 -->
        <div class="status-cluster">
          <span v-for="sw in SOFTWARE_KEYS" :key="sw" class="cluster-item">
            <span class="mo-dot" :class="runningMap[sw] ? 'ok' : 'off'" />
            {{ SOFTWARE_LABELS[sw] }}
          </span>
        </div>
        <nav class="app-tabs">
          <n-popselect :value="choice" :options="[...themeOptions]" trigger="click" @update:value="(v: any) => set(v)">
            <n-button quaternary size="small" class="hdr-btn" title="主题：跟随系统 / 浅色 / 深色">
              <svg v-if="choice === 'system'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 21h8M12 16v5" /></svg>
              <svg v-else-if="choice === 'light'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
              <svg v-else class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 14.2A8.5 8.5 0 0 1 9.8 3.4 8.5 8.5 0 1 0 20.6 14.2Z" /></svg>
              <span>{{ themeLabel }}</span><span class="select-caret">⌄</span>
            </n-button>
          </n-popselect>
        </nav>
      </header>

      <!-- 三列工作台：左/右栏可拖拽调宽（家族统一）；fx-scope = 现代化质感套件作用域 -->
      <main class="workbench fx-scope" :class="{ 'no-anim': resizingLayout }" :style="{ '--left-width': leftWidth + 'px', '--right-width': rightWidth + 'px' }">
        <div class="col-resizer resizer-left" title="拖拽调整左栏宽度" @mousedown.prevent="startLeftResize"></div>
        <div class="col-resizer resizer-right" title="拖拽调整右栏宽度" @mousedown.prevent="startRightResize"></div>
        <TargetRail :center-page="centerPage" @navigate="centerPage = $event" />
        <div class="center-column">
          <SessionPane v-show="centerPage === 'sessions'" />
          <MemorySkillsPanel v-show="centerPage === 'memory' || centerPage === 'skills'" :initial-tab="centerPage === 'skills' ? 'skills' : 'memory'" />
        </div>
        <DispatchPane />
      </main>
    </div>
  </n-config-provider>
</template>

<style>
/* 色彩、标题栏、品牌、面板与状态点统一来自 docs/family/design/family-theme.css。
   本文件只定义墨枢三列栅格，避免再次出现蓝色/绿色两套家族主题。 */
.app-tabs { margin-left: auto; }
.status-cluster { display: flex; align-items: center; gap: 14px; margin-left: 8px; -webkit-app-region: no-drag; }
.cluster-item { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink2); }
.select-caret { color: var(--muted); font-size: 12px; margin-left: 4px; }
/* 左/右栏拖拽调宽（家族统一，把手样式在 family-modern.css）；fx-scope 让 .pane/.family-panel 自动获得现代质感 */
.workbench {
  position: relative;
  grid-template-columns: var(--left-width, 272px) minmax(360px, 1fr) var(--right-width, 300px);
  transition: grid-template-columns .18s ease;
}
.workbench.no-anim { transition: none; }
.center-column { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.center-column > .pane { flex: 1; min-height: 0; }
@media (max-width: 1280px) {
  /* 窄窗退回固定列宽，拖拽把手随之隐藏 */
  .workbench { grid-template-columns: 238px minmax(320px, 1fr) 276px; gap: 10px; padding: 10px; }
  .col-resizer { display: none; }
  .status-cluster { gap: 9px; }
}
@media (max-width: 1080px) {
  .workbench { grid-template-columns: 220px minmax(300px, 1fr); }
  .workbench > :last-child { display: none; }
}
</style>
