<script setup lang="ts">
// 墨库单页工作台（V19 + Naive UI 改版）：三栏布局——左=数据源+操作历史（可整体折叠），
// 中=知识探索区（检索/图谱一体，底部详情抽屉），右=文档详情（点击滑出）。
// 主题：三态家族标配（跟随系统/浅色/深色，state.themeChoice + localStorage），
// 切换时向主进程同步 set-theme（WCO 底色跟随，T-04）；主区 config-provider 与
// state.ts 的 discrete notification 共用同一份 themeOverrides（墨青主色）。
// 底部常驻扫描浮层：不定态流动条纹 + 耗时 + 硬中断停止（U-18/S-20）。
import { ref, onMounted, onUnmounted, computed } from 'vue';
import { NConfigProvider, darkTheme, NSpin, NButton, NPopover, NBadge, NTag, NPopselect } from 'naive-ui';
import SourcesPanel from './components/SourcesPanel.vue';
import SourceForm from './components/SourceForm.vue';
import GlobalSettings from './components/GlobalSettings.vue';
import Explore from './components/Explore.vue';
import DetailPanel from './components/DetailPanel.vue';
import BrowsePanel from './components/BrowsePanel.vue';
import { rightOpen, rightMode, toggleRightPanel, isDark, themeChoice, setThemeChoice, themeLabel, themeOverrides, refreshSettings, refreshOps, notices, unreadNotices, markNoticesRead, relTime, scanProgress, scanStopping, stopScan, scanStoppingReset, leftWidth, rightWidth, setLeftWidth, setRightWidth, type ThemeChoice } from './state.ts';
import { mokbApi } from './api.ts';
import type { KbSourceView } from './api.ts';

const themeOptions: Array<{ label: string; value: ThemeChoice }> = [
  { label: '跟随系统', value: 'system' },
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
];

const folded = ref(false);
// 左栏只听用户自己的折叠按钮——不再随右栏打开强制收起（真机反馈 2026-12-06：
// 右栏一开左栏就消失，且手动展开被这条 computed 顶回去点了没反应）。
// 窗口最小 1160px 时三栏也能摆下（左栏可拖到 240px，右栏 340px 起），不需要自动让位。
const leftFolded = computed(() => folded.value);
const formOpen = ref(false);
const editing = ref<KbSourceView | null>(null);
const settingsOpen = ref(false);

function openForm(s: KbSourceView | null): void {
  editing.value = s;
  formOpen.value = true;
}

// 扫描进度订阅（U-18/S-20）：main 节流推送 → 底部浮层；done 收尾并复位「停止中」态
let unsubscribe: (() => void) | null = null;
let unsubscribeSettings: (() => void) | null = null;
onMounted(async () => {
  try { unsubscribe = mokbApi.onScanProgress(p => { scanProgress.value = p.phase === 'done' ? null : p; if (p.phase === 'done') scanStoppingReset(); }); }
  catch { /* 桥未建立（none 模式）静默 */ }
  // 家族 HTTP 调用（如墨渠注册扫描源）改动配置后，窗口立即同步。
  unsubscribeSettings = mokbApi.onSettingsChanged?.(() => { void refreshSettings(); }) ?? null;
  await refreshSettings();
  await refreshOps();
});
onUnmounted(() => {
  unsubscribe?.();
  unsubscribeSettings?.();
});

const floatVisible = computed(() => scanProgress.value !== null || scanStopping.value);

// ── 区域宽度拖拽（真机反馈 2026-12-04）：分隔条 mousedown → 全局 mousemove 调宽 ──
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
  if (resizing === 'left') setLeftWidth(resizeStartW + (e.clientX - resizeStartX));
  else if (resizing === 'right') setRightWidth(resizeStartW - (e.clientX - resizeStartX));
}
function endResize(): void {
  resizing = null;
  resizingLayout.value = false;
  window.removeEventListener('mousemove', onResizeMove);
  window.removeEventListener('mouseup', endResize);
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
}
const floatPhase = computed(() => {
  if (scanStopping.value && !scanProgress.value) return '停止中…';
  const p = scanProgress.value;
  if (!p) return '停止中…';
  if (p.phase === 'graph') return '重建关联图…';
  if (p.phase === 'index') return '建语义索引（zg）…';
  return `扫描「${p.source}」${p.doc ? `· ${p.doc}` : ''}`;
});
</script>

<template>
  <n-config-provider :theme="isDark ? darkTheme : null" :theme-overrides="themeOverrides">
    <div class="app-shell">
      <header class="app-header">
        <div class="app-brand" title="墨库 MoKB · 墨家族知识工作台">
          <span class="brand-mark-shell" aria-hidden="true">
            <svg class="brand-mark" viewBox="0 0 32 32" width="23" height="23">
              <rect x="13" y="13" width="6" height="6" transform="rotate(45 16 16)" fill="none" stroke="currentColor" stroke-width="2" />
              <path d="M16 11.5 16 4.8 M16 20.5 16 27.2 M11.5 16 4.8 16 M20.5 16 27.2 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
              <circle cx="16" cy="3.4" r="1.8" fill="currentColor" opacity=".6" />
              <circle cx="16" cy="28.6" r="1.8" fill="currentColor" opacity=".75" />
              <circle cx="3.4" cy="16" r="1.8" fill="currentColor" opacity=".5" />
              <circle cx="28.6" cy="16" r="1.8" fill="currentColor" opacity=".75" />
            </svg>
          </span>
          <span class="brand-copy">
            <span class="brand-name">墨库</span>
            <span class="brand-en">MoKB · 知识工作台</span>
          </span>
          <span class="brand-family">墨家族</span>
        </div>
        <n-button quaternary size="small" class="hdr-btn" :title="folded ? '展开左栏' : '收起左栏，给探索区让位'" @click="folded = !folded">
          {{ folded ? '▸' : '◂' }}
        </n-button>
        <nav class="app-tabs">
          <n-button quaternary size="small" class="hdr-btn icon-btn right-panel-toggle" :title="rightOpen ? '收起右侧面板，内容保留' : '展开右侧面板'" :aria-label="rightOpen ? '收起右侧面板' : '展开右侧面板'" @click="toggleRightPanel">
            <!-- 图标语义 = 点击后面板去向：右栏开着 → ›（向右滑出收起）；关着 → ‹（从右滑入展开） -->
            <svg class="header-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path v-if="rightOpen" d="m10 6 6 6-6 6" />
              <path v-else d="m14 6-6 6 6 6" />
            </svg>
          </n-button>
          <n-popover trigger="click" placement="bottom-end" :width="380" @update:show="(v: boolean) => { if (v) markNoticesRead(); }">
            <template #trigger>
              <n-badge :value="unreadNotices" :max="99">
                <n-button quaternary size="small" class="hdr-btn icon-btn" title="通知中心" aria-label="通知中心">
                  <svg class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4" /></svg>
                </n-button>
              </n-badge>
            </template>
            <div class="notice-panel">
              <div v-for="n in notices" :key="n.id" class="notice-item">
                <div class="notice-row">
                  <n-tag size="tiny" round :bordered="false" :type="n.warn ? 'warning' : 'success'">{{ n.warn ? '警告' : '成功' }}</n-tag>
                  <b>{{ n.title }}</b>
                  <span class="mono dim">{{ relTime(n.time) }}</span>
                </div>
                <p class="notice-body">{{ n.body }}</p>
              </div>
              <p v-if="!notices.length" class="dim">暂无通知——扫描、检索、配置操作的结果都会出现在这里。</p>
            </div>
          </n-popover>
          <n-popselect :value="themeChoice" :options="themeOptions" trigger="click" @update:value="(v: ThemeChoice) => setThemeChoice(v)">
            <n-button quaternary size="small" class="hdr-btn theme-btn" title="主题：跟随系统 / 浅色 / 深色">
              <svg v-if="themeChoice === 'system'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 21h8M12 16v5" /></svg>
              <svg v-else-if="themeChoice === 'light'" class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></svg>
              <svg v-else class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.6 14.2A8.5 8.5 0 0 1 9.8 3.4 8.5 8.5 0 1 0 20.6 14.2Z" /></svg>
              <span>{{ themeLabel }}</span>
              <span class="select-caret">⌄</span>
            </n-button>
          </n-popselect>
          <n-button quaternary size="small" class="hdr-btn icon-text-btn" title="全局设置" @click="settingsOpen = true">
            <svg class="header-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9.4 3-.6 2.1-2 .9-2-.6-2.3 4 1.5 1.5v2.2L2.5 15l2.3 4 2-.6 2 .9.6 2.1h4.6l.6-2.1 2-.9 2 .6 2.3-4-1.5-1.5v-2.2l1.5-1.5-2.3-4-2 .6-2-.9L14 3Z" transform="translate(.5 0) scale(.96)" /><circle cx="12" cy="12" r="3" /></svg>
            <span>全局设置</span>
          </n-button>
        </nav>
      </header>

      <main class="layout" :class="{ folded: leftFolded, 'right-open': rightOpen, 'right-browse': rightOpen && rightMode === 'browse', 'no-anim': resizingLayout }" :style="{ '--left-width': leftWidth + 'px', '--right-width': rightWidth + 'px' }">
        <div v-if="!leftFolded" class="col-resizer resizer-left" title="拖拽调整左栏宽度" @mousedown.prevent="startLeftResize"></div>
        <div v-if="rightOpen" class="col-resizer resizer-right" title="拖拽调整右栏宽度" @mousedown.prevent="startRightResize"></div>
        <!-- 左栏 -->
        <aside class="col-left">
          <SourcesPanel @edit="openForm" />
        </aside>
        <!-- 中间知识探索区 -->
        <section class="col-center">
          <Explore />
        </section>
        <!-- 右栏：detail=文档详情 / browse=浏览（文件树→内容两级） -->
        <aside class="col-right" :class="{ open: rightOpen, browse: rightMode === 'browse' && rightOpen }">
          <BrowsePanel v-if="rightMode === 'browse'" />
          <DetailPanel v-else />
        </aside>
      </main>

      <!-- 扫描进度浮层（U-18 动态感知 + S-20 可停止：不定态流动条纹，不做百分比） -->
      <div v-if="floatVisible" class="scan-float">
        <n-spin :size="16" />
        <div class="scan-float-info">
          <b>{{ floatPhase }}</b>
          <span v-if="scanProgress" class="mono dim2">
            {{ scanProgress.docs }} 文档 / {{ scanProgress.chunks }} 片
          </span>
        </div>
        <span class="scan-stripe" aria-hidden="true" />
        <span v-if="scanProgress" class="mono dim2 scan-elapsed">{{ (scanProgress.elapsedMs / 1000).toFixed(1) }}s</span>
        <n-button size="tiny" secondary type="error" :loading="scanStopping" @click="stopScan">停止</n-button>
      </div>

      <!-- 添加/编辑源抽屉（n-drawer） -->
      <SourceForm v-if="formOpen" :editing="editing" @close="formOpen = false" />
      <!-- 全局设置抽屉（n-drawer） -->
      <GlobalSettings v-if="settingsOpen" @close="settingsOpen = false" />
    </div>
  </n-config-provider>
</template>

<style>
/* 主题变量/滚动条/标题栏/品牌块统一来自 docs/family/design/family-theme.css（main.ts 引入）。
   这里只保留墨库布局（三栏 grid + 列宽拖拽 + 通知中心 + 扫描浮层）。
   弹窗/抽屉 teleport 到 body 也能拿到变量——family-theme 挂 :root，全树可用。 */
.app-tabs { display: flex; align-items: center; gap: 6px; margin-left: auto; }
.icon-btn { padding-inline: 9px; }
.icon-text-btn, .theme-btn { gap: 5px; }
.select-caret { color: var(--muted); font-size: 12px; line-height: 1; margin-top: -3px; }
.right-panel-toggle { min-width: 40px; }
.layout {
  --right-width: clamp(300px, 24vw, 340px);
  position: relative;
  flex: 1; min-height: 0; overflow: hidden;
  display: grid; grid-template-columns: var(--left-width, 320px) minmax(0, 1fr) 0; gap: 14px; padding: 14px;
  transition: grid-template-columns .18s ease;
}
.layout.no-anim { transition: none; }
/* 列宽拖拽把手样式已提入 family-modern.css（2026-12-06 家族拉齐：墨渠/墨枢/墨忆同款），
   本布局 padding 12 / gap 12 与共享默认落点一致，无需 --wb-pad 微调。 */
.layout.right-open { grid-template-columns: var(--left-width, 300px) minmax(0, 1fr) var(--right-width); }
.layout.right-open.right-browse { --right-width: clamp(340px, 28vw, 420px); }
.layout.folded { grid-template-columns: 0 minmax(0, 1fr) 0; }
.layout.folded.right-open { grid-template-columns: 0 minmax(0, 1fr) var(--right-width); }
.layout.folded .col-left { overflow: clip; padding: 0; border-width: 0; opacity: 0; pointer-events: none; }
.col-left, .col-center, .col-right {
  background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--card-radius);
  box-shadow: var(--panel-shadow); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
  padding: 14px; overflow: clip; min-height: 0; min-width: 0;
}
.col-left { display: flex; flex-direction: column; }
.col-center { container-type: inline-size; container-name: explore; }
.col-right { width: 100%; border-color: transparent; opacity: 0; pointer-events: none; }
.col-right.open { border-color: var(--line); opacity: 1; pointer-events: auto; }
@media (max-width: 1280px) {
  .app-header { gap: 8px; padding-left: 10px; }
  .brand-en, .brand-family { display: none; }
  .app-tabs { gap: 2px; }
  .right-panel-toggle { min-width: 38px; }
}
/* .error/.mono/.n-notification-container 由 family-theme.css 提供 */
/* WCO 窗口控制按钮（右上 52px 原生置顶）——右侧抽屉挂 mokb-side-drawer 类避让，避免 ─□× 浮在抽屉上 */
.mokb-side-drawer { top: 52px !important; height: calc(100% - 52px) !important; }
/* 通知中心面板 */
.notice-panel { max-height: 420px; overflow: auto; }
.notice-panel .notice-item { border-bottom: 1px dashed var(--line); padding: 6px 0; }
.notice-panel .notice-item:last-child { border-bottom: 0; }
.notice-panel .notice-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 4px 8px; }
.notice-panel .notice-row b { min-width: 0; font-size: 12px; font-weight: 650; line-height: 1.6; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.notice-panel .notice-row .dim { margin-left: auto; flex-shrink: 0; }
.notice-panel .notice-body { color: var(--muted); font-size: 11px; line-height: 1.65; margin: 5px 0 0; overflow-wrap: anywhere; }
.notice-panel .dim { color: var(--muted); font-size: 12px; line-height: 1.7; text-align: center; padding: 16px 8px; }
/* 扫描进度浮层（底部常驻，仿家族 OpProgress 模式：加载环 + 卡在哪 + 耗时 + 停止） */
.scan-float {
  position: fixed; left: 16px; bottom: 16px; z-index: 2100;
  display: flex; align-items: center; gap: 10px;
  background: var(--card-bg); border: 1px solid var(--line); border-radius: var(--card-radius);
  box-shadow: var(--card-shadow), inset 0 1px 0 var(--card-highlight); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
  padding: 12px 16px; max-width: calc(100vw - 32px);
}
.scan-float-info { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.scan-float-info b { font-size: 12px; font-weight: 650; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 不定态流动条纹（U-18：动态感知而非百分比估算） */
.scan-stripe {
  display: block; width: 72px; height: 5px; border-radius: 999px; flex-shrink: 0;
  background: linear-gradient(90deg, var(--primary-weak) 0%, var(--primary) 50%, var(--primary-weak) 100%);
  background-size: 200% 100%;
  animation: mokb-flow 1.2s linear infinite;
}
@keyframes mokb-flow { from { background-position: 0% 0; } to { background-position: -200% 0; } }
.scan-elapsed { flex-shrink: 0; }
</style>
