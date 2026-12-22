// 墨库单页工作台共享状态（V19 + Naive UI 改版）：三栏组件间的轻量 reactive store。
// 页内反馈走 naive-ui notification（App 挂载时注入桥）；系统通知走 mokb.notify（bridge 形态），
// notifyEnabled=false 或嵌入形态自动降级为纯页内提示——双保险。

import { computed, ref, watch } from 'vue';
import { createDiscreteApi, darkTheme, type GlobalThemeOverrides } from 'naive-ui';
import { familyThemeOverrides } from '../../../../docs/family/design/family-theme.ts';
import { mokbApi, type ChunkingConfigView, type KbSourceView, type MofangStatusView, type OpView, type ScanProgressView } from './api.ts';

// ── 配置态 ──
export const sources = ref<KbSourceView[]>([]);
export const chunking = ref<ChunkingConfigView>({ extensions: ['.md', '.txt'], maxChunkChars: 2000, overlapChars: 200, minChunkChars: 100, headingLevel: 6 });
export const notifyEnabled = ref(true);
/** 墨坊在线状态（2026-12-08 用户定案：实时探测非开关——agent 标注据它自动启停；设置抽屉打开时 10s 轮询）。 */
export const mofangStatus = ref<MofangStatusView | null>(null);
export const ops = ref<OpView[]>([]);
/** 后台增量扫描中的源前缀（添加源保存即关弹窗、扫描放后台——源卡据此显示「扫描中」并禁用操作）。 */
export const scanningSourcePrefixes = ref<string[]>([]);

// ── 扫描进度浮层（U-18 动态感知 + S-20 可停止）：main 进程节流推送，App 挂载时订阅 ──
export const scanProgress = ref<ScanProgressView | null>(null);
export const scanStopping = ref(false);

/** 停止当前扫描（S-20 硬中断）：按钮先变「停止中」loading，结果回来后浮层收尾。 */
export async function stopScan(): Promise<void> {
  if (scanStopping.value) return;
  scanStopping.value = true;
  try { await mokbApi.scanStop(); } catch { /* 已结束则忽略 */ }
}

/** 浮层收尾（done 推送或扫描 promise 返回后）：复位「停止中」态。 */
export function scanStoppingReset(): void {
  scanStopping.value = false;
}

// ── 选中态（跨组件联动：浏览树/命中/图谱节点/概览卡 → 右栏详情） ──
export const selectedPath = ref<string | null>(null);
export const selectedNodeId = ref<string | null>(null);
export const rightOpen = ref(false);
/** 右栏模式（V20 交互重定义）：detail=文档详情；browse=浏览（文件树→文件内容两级）。 */
export const rightMode = ref<'detail' | 'browse'>('detail');

/** 打开右栏浏览（SourcesPanel「浏览文件」入口）：右栏滑出文件树。 */
export function openBrowsePanel(): void {
  rightMode.value = 'browse';
  rightOpen.value = true;
}

// ── 区域宽度拖拽（真机反馈 2026-12-04）：左/右栏拖拽调宽，localStorage 记忆 ──
function clampW(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(v)));
}
const savedLayout = (() => {
  try { return JSON.parse(localStorage.getItem('mokb-layout') ?? '{}') as { left?: number; right?: number }; }
  catch { return {} as { left?: number; right?: number }; }
})();
export const leftWidth = ref(clampW(typeof savedLayout.left === 'number' ? savedLayout.left : 300, 240, 560));
export const rightWidth = ref(clampW(typeof savedLayout.right === 'number' ? savedLayout.right : 330, 300, 560));
function saveLayout(): void {
  localStorage.setItem('mokb-layout', JSON.stringify({ left: leftWidth.value, right: rightWidth.value }));
}
export function setLeftWidth(v: number): void {
  leftWidth.value = clampW(v, 240, 560);
  saveLayout();
}
export function setRightWidth(v: number): void {
  rightWidth.value = clampW(v, 300, 560);
  saveLayout();
}

/** 选中一个文档（右栏详情联动入口；浏览态点击文件也走这里看详情）。 */
export function pickDoc(docPath: string): void {
  selectedPath.value = docPath;
  selectedNodeId.value = `doc:${docPath}`;
  rightMode.value = 'detail';
  rightOpen.value = true;
}

/** 收起/展开右栏但保留当前内容，顶部入口与面板内关闭共用。 */
export function setRightOpen(open: boolean): void {
  if (open && rightMode.value === 'detail' && !selectedPath.value) openBrowsePanel();
  else rightOpen.value = open;
}

export function toggleRightPanel(): void {
  setRightOpen(!rightOpen.value);
}

// ── 主题（三态家族标配：跟随系统 / 浅色 / 深色；localStorage 持久化——纯 UI 偏好不入库）──
// T-04：渲染层主导的主题，启动时向主进程广播一次（set-theme）+ 切换时同步——WCO 底色跟随。
// 兼容旧值：v0.2 前的 'dark'/'light' 二态直接映射为对应 choice。
export type ThemeChoice = 'system' | 'light' | 'dark';
const savedChoice = localStorage.getItem('mokb-theme');
export const themeChoice = ref<ThemeChoice>(savedChoice === 'dark' || savedChoice === 'light' ? savedChoice : 'system');
const media = window.matchMedia('(prefers-color-scheme: dark)');
const sysDark = ref(media.matches);
media.addEventListener('change', e => { sysDark.value = e.matches; });
// C1 修复：订阅主进程 native-theme 推送——系统主题变化时同步 sysDark（matchMedia 在某些平台不可靠）
try { mokbApi.onNativeThemeChanged?.((dark: boolean) => { sysDark.value = dark; }); } catch { /* 桥未建立时静默 */ }

export const isDark = computed(() => themeChoice.value === 'dark' || (themeChoice.value === 'system' && sysDark.value));

/** 顶栏下拉三选一（真机反馈：循环切换在「跟随系统→浅色」时画面不变，感知为没切换——改为展示三个选项点选）。 */
export function setThemeChoice(c: ThemeChoice): void {
  themeChoice.value = c;
  localStorage.setItem('mokb-theme', c);
}

export const themeLabel = computed(() => themeChoice.value === 'system' ? '跟随系统' : themeChoice.value === 'light' ? '浅色' : '深色');

function applyTheme(): void {
  document.documentElement.classList.toggle('dark', isDark.value);
  try { void mokbApi.setTheme(themeChoice.value).catch(() => { /* 桥未建立时静默 */ }); }
  catch { /* 桥未建立（none 模式）静默 */ }
}
// 模块加载即同步一次（首帧前生效，弹窗/抽屉挂 body 也走 :root.dark 变量）
applyTheme();
watch(isDark, applyTheme);

// ── 页内反馈桥（naive-ui discrete notification：不依赖组件树，主题随 isDark 联动） ──
// 主题覆盖统一走家族共享真源 family-theme.ts（墨青色板基准从墨库提炼回共享层）——
// 本文件不再维护私有 overrides，防止浅深两套漂移（2026-12-05 审查收口）。
export const themeOverrides = computed<GlobalThemeOverrides>(() => familyThemeOverrides(isDark.value) as GlobalThemeOverrides);

const { notification } = createDiscreteApi(['notification'], {
  configProviderProps: computed(() => ({ theme: isDark.value ? darkTheme : null, themeOverrides: themeOverrides.value })),
});

/** 用户操作反馈：页内 notification 恒发 + 入通知中心（可回看）；系统通知按开关。 */
export async function feedback(title: string, body: string, opts: { warn?: boolean; system?: boolean } = {}): Promise<void> {
  notification.create({ title, content: body, type: opts.warn ? 'warning' : 'success', duration: opts.warn ? 7000 : 4500 });
  notices.value = [{ id: ++noticeSeq, title, body, warn: opts.warn ?? false, time: new Date().toISOString() }, ...notices.value].slice(0, 50);
  unreadNotices.value += 1;
  if (opts.system && notifyEnabled.value) {
    await mokbApi.notify(title, body).catch(() => null);
  }
}

/** 打开通知面板：未读清零。 */
export function markNoticesRead(): void {
  unreadNotices.value = 0;
}

// ── 全局刷新（配置/操作历史变更后统一拉取） ──
export async function refreshSettings(): Promise<void> {
  try {
    const s = await mokbApi.settingsGet();
    sources.value = s.sources;
    chunking.value = s.chunking;
    notifyEnabled.value = s.notifyEnabled;
  } catch { /* 桥未建立时静默（App 会显示连接错误） */ }
}

/** 墨坊在线状态刷新（agent 标注状态卡；只打健康端点，不发模型请求）。 */
export async function refreshMofangStatus(): Promise<void> {
  try { mofangStatus.value = await mokbApi.agentStatus(); } catch { mofangStatus.value = null; }
}

export async function refreshOps(): Promise<void> {
  try { ops.value = await mokbApi.ops(50); } catch { /* 同上 */ }
}

/** 扫描/删除源/全量重建后的数据变化广播：Explore 监听并刷新概览统计（避免数字停留在旧值）。 */
export function notifyDataChanged(): void {
  window.dispatchEvent(new CustomEvent('mokb:data-changed'));
}

// ── 通知中心（V19 第四轮）：页内 notification 会自动消失——feedback 同时入列，
// header 铃铛可回看最近 50 条；未读数在打开面板后清零。 ──
export interface NoticeItem { id: number; title: string; body: string; warn: boolean; time: string }
export const notices = ref<NoticeItem[]>([]);
export const unreadNotices = ref(0);
let noticeSeq = 0;

// ── 浏览视图信号（V19 第四轮）：SourcesPanel「浏览文件」→ Explore 主区浏览态（不再弹抽屉）。 ──
export const browseSignal = ref(0);

/** 相对时间（V18 统一口径）。 */
export function relTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso;
  const diff = Date.now() - t;
  const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  if (diff < MIN) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MIN)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  if (diff < 2 * DAY) return `昨天 ${iso.slice(11, 16)}`;
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天前`;
  return iso.slice(0, 10);
}

/** 操作流水 kind → 中文徽标。 */
export function opKindLabel(kind: string): string {
  return kind === 'scan' ? '扫描' : kind === 'search' ? '检索' : kind === 'source' ? '源' : kind === 'config' ? '配置' : kind === 'graph' ? '图谱' : kind;
}
