<script setup lang="ts">
// 中间知识探索区（V20）：顶部搜索框 + 源过滤 chips + 「列表 ⇄ 图谱」切换。
// 列表态：默认概览（统计/最近更新/枢纽/最近变更）→ 检索态（命中卡片列表 + 内容 + 右侧三块 5:3:2）。
// 图谱态：按项目分簇布局 + belongs 默认隐藏 + 滚轮缩放/拖拽平移（画布撑满无页面滚动），
// 点节点 → 右栏详情；放大后显示全部节点名称（缩放联动）。
// 浏览（文件树→内容）已迁右栏 BrowsePanel（V20 交互重定义，2026-11-25 真机反馈）。
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { NInput, NButton, NButtonGroup, NTag, NCard, NGrid, NGi, NStatistic, NDrawer, NDrawerContent, NTimeline, NTimelineItem, NSelect, NTabs, NTab } from 'naive-ui';
import { mokbApi, type AssembledAnswer, type AnswerChunk, type GraphAllView, type GraphStatsView, type KbStats, type DocSummary, type TimelineEventView, type OpView } from '../api.ts';
import { sources, pickDoc, feedback, refreshOps, relTime, notifyDataChanged } from '../state.ts';
import type { ChunkRowView } from '../api.ts';

// 视图 tab（2026-12-07 用户定案：列表/图谱/时间线 tab 切换；检索走顶部输入框，结果在「列表」tab 内展示）
const view = ref<'list' | 'graph' | 'timeline'>('list');
const query = ref('');
const searchPrefixes = ref<string[]>([]);
const searched = ref(false);
const searching = ref(false);
const answer = ref<AssembledAnswer | null>(null);
const selectedKey = ref<string | null>(null);
const stats = ref<KbStats | null>(null);
const docs = ref<DocSummary[]>([]);
const gstats = ref<GraphStatsView | null>(null);
const gall = ref<GraphAllView | null>(null);
const recentEvents = ref<TimelineEventView[]>([]);
const error = ref('');
const showBelongs = ref(true); // 归属边=聚类骨架（2026-12-06 重绘：默认显示，解决「没有边」）
const selectedProject = ref<string | null>(null);
const selectedNodeId = ref<string | null>(null);
const showLabels = ref(true);

// ── 底部抽屉（两档高度 + 双内容） ──
const drawerOpen = ref(false);
const drawerBig = ref(false);
const drawerMode = ref<'chunk' | 'timeline'>('chunk');
const drawerChunk = ref<AnswerChunk | null>(null);
const tlEvents = ref<TimelineEventView[]>([]);
const tlTotal = ref(0);
const tlOffset = ref(0);
const tlLoading = ref(false);
const TL_PAGE = 50;

async function openChunkDrawer(c: AnswerChunk): Promise<void> {
  drawerMode.value = 'chunk';
  drawerChunk.value = c;
  drawerOpen.value = true;
}

async function loadTimelinePage(reset: boolean): Promise<void> {
  tlLoading.value = true;
  try {
    const offset = reset ? 0 : tlOffset.value;
    const page = await mokbApi.timelinePage(offset, TL_PAGE);
    tlEvents.value = reset ? page.events : [...tlEvents.value, ...page.events];
    tlTotal.value = page.total;
    tlOffset.value = offset + page.events.length;
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    tlLoading.value = false;
  }
}

async function openTimelineDrawer(): Promise<void> {
  drawerMode.value = 'timeline';
  drawerOpen.value = true;
  await loadTimelinePage(true);
}

function hitKey(c: AnswerChunk): string {
  return `${c.doc_path}#${c.section ?? ''}#${c.line_start}`;
}

/** 变更流展示降噪：markdown 噪音符号（连续 #/|/`/*）压缩成空格；完整摘要交给 CSS 自然换行。 */
function cleanSummary(s: string): string {
  return s.replace(/[#|`*>]{2,}/g, ' ').replace(/\s+/g, ' ').trim();
}

function previewOf(c: AnswerChunk): string {
  const text = cleanSummary(c.content);
  return text.length > 96 ? `${text.slice(0, 96)}…` : text;
}

/** 滚到底自动补页（名符其实的滚动加载——不需要点按钮）。 */
function onTlScroll(evt: Event): void {
  const el = evt.currentTarget as HTMLElement;
  if (tlLoading.value || tlOffset.value >= tlTotal.value) return;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) void loadTimelinePage(false);
}

const selectedHit = computed(() => hits.value.find(c => hitKey(c) === selectedKey.value) ?? null);
const hits = computed(() => answer.value?.latest ?? []);
const docTimeline = computed(() => selectedHit.value ? answer.value?.timeline.filter(t => t.doc_path === selectedHit.value!.doc_path) ?? [] : []);
const docRelated = computed(() => selectedHit.value ? answer.value?.relatedByDoc?.[selectedHit.value.doc_path] ?? answer.value?.related ?? [] : []);
const docPaths = computed(() => selectedHit.value ? answer.value?.paths.filter(p => p.doc_path === selectedHit.value!.doc_path) ?? [] : []);
const sourceOptions = computed(() => sources.value.filter(s => s.enabled));

async function doSearch(): Promise<void> {
  const q = query.value.trim();
  if (!q) return;
  searching.value = true;
  error.value = '';
  selectedKey.value = null;
  try {
    answer.value = await mokbApi.search(q, 10, searchPrefixes.value);
    searched.value = true;
    view.value = 'list';
    selectedKey.value = answer.value.latest.length ? hitKey(answer.value.latest[0]) : null;
    await feedback('检索完成', `「${q}」命中 ${answer.value.latest.length} 段——结果已就绪，可查看列表`, { system: true });
    await refreshOps();
  } catch (e) {
    error.value = (e as Error).message;
    await feedback('检索失败', (e as Error).message, { warn: true });
  } finally {
    searching.value = false;
  }
}

/** 源过滤单选（2026-12-07 用户定案）：点选一个 chip = 只看该源；再点一次 = 回到全部。
 * 只有两个源时多选没有超出「全部」的表达力，单选语义最直白；后端 search prefixes=[前缀] 语义不变。 */
function srcFilterPick(prefix: string): void {
  searchPrefixes.value = searchPrefixes.value.includes(prefix) ? [] : [prefix];
}

// ── 概览 ──
async function loadOverview(): Promise<void> {
  try {
    [stats.value, docs.value, gall.value, gstats.value] = await Promise.all([
      mokbApi.stats(), mokbApi.docs(), mokbApi.graphAll(), mokbApi.graphStats(),
    ]);
    recentEvents.value = (await mokbApi.timelinePage(0, 4)).events;
  } catch (e) {
    error.value = (e as Error).message;
  }
}

// ── 图谱（2026-12-06 用户反馈重绘）：原网格布局+大气泡+固定视口被指「散掉的圆/没有边/放大不合理」。
// 布局引擎抽在 graph-layout.ts（d3-force 模型 + 项目聚类 + fit-to-view，可单测）。
import { forceRelax, fitCanvas, placeLabels, spreadSmall, packCanvas, dragRelax, labelBox, SIM_W as W, SIM_H as H, type SimNode, type DragLink, type DragNode } from '../graph-layout.ts';
const scale = ref(1);
const panX = ref(0);
const panY = ref(0);
const viewBox = computed(() => `${panX.value} ${panY.value} ${layout.value.width / scale.value} ${layout.value.height / scale.value}`);

/** 工具栏「＋ / −」：以画布中心为基准缩放——正看着的中间那块原地放大。
 *  （以前以左上角为基准：图形居中，按「＋」几次就整个跑到右下角看不见了。） */
function zoomAt(delta: number): void {
  const ns = Math.min(4, Math.max(0.35, scale.value * (delta > 0 ? 1.2 : 1 / 1.2)));
  if (ns === scale.value) return;
  const centerX = panX.value + layout.value.width / scale.value / 2;
  const centerY = panY.value + layout.value.height / scale.value / 2;
  panX.value = centerX - layout.value.width / ns / 2;
  panY.value = centerY - layout.value.height / ns / 2;
  scale.value = ns;
}
function resetView(): void {
  scale.value = 1; panX.value = 0; panY.value = 0;
}
let dragging = false;
let dragMoved = false; // 拖动超过阈值视为平移——松手时不触发节点点击（否则拖完会误开文档）
let dragRect: DOMRect | null = null;
let lastX = 0;
let lastY = 0;
/** viewBox 用 preserveAspectRatio=meet 会 letterbox：屏幕↔用户单位换算必须按实际渲染矩形修正。 */
function canvasFit(rect: DOMRect): { fit: number; offX: number; offY: number } {
  const fit = Math.min(rect.width / layout.value.width, rect.height / layout.value.height);
  return { fit, offX: (rect.width - layout.value.width * fit) / 2, offY: (rect.height - layout.value.height * fit) / 2 };
}
/** 滚轮缩放以光标为中心（U 系交互：光标指着哪，哪里的内容保持不动）。 */
function onWheel(evt: WheelEvent): void {
  const rect = (evt.currentTarget as HTMLElement).getBoundingClientRect();
  const { fit, offX, offY } = canvasFit(rect);
  const ux = panX.value + (evt.clientX - rect.left - offX) / (fit * scale.value);
  const uy = panY.value + (evt.clientY - rect.top - offY) / (fit * scale.value);
  const ns = Math.min(4, Math.max(0.35, scale.value * (evt.deltaY < 0 ? 1.2 : 1 / 1.2)));
  panX.value = ux - (ux - panX.value) * (scale.value / ns);
  panY.value = uy - (uy - panY.value) * (scale.value / ns);
  scale.value = ns;
}
/** 平移（2026-12-07 二次修正「拖动不了+下钻没效果」）：pointerdown 只记起点，**绝不 setPointerCapture**——
 * 指针捕获会把 click 重定向到画布容器，节点的下钻/看详情点击全部失效；移动/抬起挂 window 层，
 * 指针拖到节点、文字甚至窗外都持续平移；映射含 letterbox 修正（跟手 1:1）。 */
function onDown(evt: PointerEvent): void {
  dragging = true;
  dragMoved = false;
  dragRect = (evt.currentTarget as HTMLElement).getBoundingClientRect();
  lastX = evt.clientX;
  lastY = evt.clientY;
}
function onWinMove(evt: PointerEvent): void {
  // 按着的时候收到的移动事件 buttons 才不为 0。按键已经松了（比如在窗口外面松的手）却还有移动进来：
  // 按「已松手」收尾，不要接着拖——否则回到窗口里图还会跟着鼠标走。
  if (evt.buttons === 0) {
    if (nodeDrag || dragging) onWinUp();
    return;
  }
  // 按住的是节点：拖这个节点（见 onNodeDown），不是平移画布
  if (nodeDrag) {
    dragPointer.x = evt.clientX;
    dragPointer.y = evt.clientY;
    if (!dragMoved && Math.hypot(evt.clientX - nodeDrag.pointerX, evt.clientY - nodeDrag.pointerY) > 4) dragMoved = true;
    if (dragMoved && !dragFrame) dragFrame = requestAnimationFrame(stepDrag);
    return;
  }
  if (!dragging || !dragRect) return;
  const dx = evt.clientX - lastX;
  const dy = evt.clientY - lastY;
  if (!dragMoved && Math.hypot(dx, dy) > 4) dragMoved = true;
  if (!dragMoved) return;
  const { fit } = canvasFit(dragRect);
  const k = 1 / (fit * scale.value); // 用户单位/屏幕像素：拖多少屏幕像素，画布平移多少
  panX.value -= dx * k;
  panY.value -= dy * k;
  lastX = evt.clientX;
  lastY = evt.clientY;
}
function onWinUp(): void {
  dragging = false;
  dragRect = null;
  // 松手：相连的节点再自己回位一小段（带一点惯性，不是瞬间跳过去）
  if (nodeDrag) {
    const sim = nodeDrag;
    nodeDrag = null;
    if (dragMoved) settleDrag(sim);
  }
}

interface LNode { id: string; title: string; kind: string; path: string; x: number; y: number; deg: number; r: number; color: string; count?: number; reqs?: number; external?: boolean; baseR?: number }
const PROJECT_COLORS = ['#2a9d8f', '#457b9d', '#e9a23b', '#e76f51', '#7c6fb0', '#5b8e55', '#c36b9b', '#6089a8'];
const REQ_COLOR = '#e9a23b'; // 需求节点固定橙色（项目内视图图例「橙点=需求」）
/** 边类别 → 给人看的名字（悬停连线时显示）。 */
const EDGE_LABEL: Record<string, string> = { references: '引用', 'duplicate-of': '内容相同的副本', supersedes: '取代', 'evolved-to': '演进为', evidence: '同一次提交触及' };
const graphNodes = computed(() => gall.value?.nodes ?? []);
const graphEdges = computed(() => gall.value?.edges ?? []);
const docProject = computed(() => {
  const map = new Map<string, string>();
  for (const e of graphEdges.value) {
    if (e.kind === 'belongs' && e.from_id.startsWith('doc:') && e.to_id.startsWith('project:')) map.set(e.from_id, e.to_id);
  }
  return map;
});
const degree = computed(() => {
  const map = new Map<string, number>();
  for (const e of graphEdges.value) {
    if (e.kind === 'belongs') continue;
    map.set(e.from_id, (map.get(e.from_id) ?? 0) + 1);
    map.set(e.to_id, (map.get(e.to_id) ?? 0) + 1);
  }
  return map;
});
const projects = computed(() => {
  // 源过滤后：没有任何可见文档的项目 hub 一并隐藏（空壳 hub 会误导数量口径）
  const dirs = visibleNodes.value.filter(n => n.kind === 'dir').sort((a, b) => a.id.localeCompare(b.id));
  const withDocs = new Set(visibleNodes.value.filter(n => n.kind !== 'dir').map(n => docProject.value.get(n.id) ?? 'project:(orphan)'));
  const kept = dirs.filter(d => withDocs.has(d.id));
  return visibleNodes.value.some(n => n.kind !== 'dir' && !docProject.value.has(n.id))
    ? [...kept, { id: 'project:(orphan)', kind: 'dir', title: '未归属', path: '(orphan)' }]
    : kept;
});
const projectDocs = (projectId: string): typeof graphNodes.value => visibleNodes.value.filter(n => n.kind !== 'dir' && (projectId === 'project:(orphan)' ? !docProject.value.has(n.id) : docProject.value.get(n.id) === projectId));
const projectOptions = computed(() => projects.value.map(p => ({ label: `${p.title}（${projectDocs(p.id).length}）`, value: p.id })));
const visibleDocCount = computed(() => selectedProject.value ? projectDocs(selectedProject.value).length : visibleNodes.value.filter(n => n.kind !== 'dir').length);

/** 源过滤的路径归属判定（与后端 sourceOfDoc 同语；图谱/概览/检索共用）：
 * 非空前缀=目录根（兼容 \ 和 /），空前缀源=不属于任何其他启用源的文档。 */
function pathInSource(docPath: string): boolean {
  if (!searchPrefixes.value.length) return true;
  const norm = (s: string): string => s.replace(/\\/g, '/');
  const p = norm(docPath);
  const prefixes = searchPrefixes.value;
  const explicit = prefixes.filter(x => x !== '').map(norm);
  const otherRoots = sources.value
    .filter(s => s.enabled && s.prefix !== '' && !prefixes.includes(s.prefix))
    .map(s => norm(s.prefix) + '/');
  if (explicit.length && explicit.some(root => p.startsWith(root))) return true;
  // 空前缀源被选中：文档不属于任何「未选中的其他启用源」才算该源文档
  return prefixes.includes('') && !otherRoots.some(root => p.startsWith(root));
}

/** 源过滤作用于图谱（2026-12-07 用户反馈「源过滤没有效果」）：此前 searchPrefixes 只接入检索。 */
const visibleNodes = computed(() => {
  if (!searchPrefixes.value.length) return graphNodes.value;
  return graphNodes.value.filter(n => n.kind === 'dir' || pathInSource(n.path));
});

const layout = computed(() => {
  const out: LNode[] = [];
  const sim: SimNode[] = [];
  const links: Array<{ s: number; t: number; dist: number }> = [];
  const indexMeta = new Map<string, number>(); // 节点 id -> out/sim 下标
  if (!selectedProject.value) {
    // 总览：真实力导向图——项目 hub（大点）+ 全部文档/需求（小点）。belongs 边作聚类骨架：
    // 即使跨项目引用为 0，每个文档也有指向所属项目的可见连线，不再是「飘着的圆」。
    const hubs = projects.value;
    const hubIndex = new Map(hubs.map((p, i) => [p.id, i] as const));
    const hubColor = new Map(hubs.map((p, i) => [p.id, PROJECT_COLORS[i % PROJECT_COLORS.length]] as const));
    const ring = Math.min(150, 64 + hubs.length * 12);
    hubs.forEach((p, i) => {
      const ang = (i / Math.max(1, hubs.length)) * Math.PI * 2;
      const docs = projectDocs(p.id);
      const reqs = docs.filter(n => n.kind === 'req').length;
      indexMeta.set(p.id, out.length);
      sim.push({ x: W / 2 + Math.cos(ang) * ring, y: H / 2 + Math.sin(ang) * ring, vx: 0, vy: 0, r: 9 + Math.min(11, Math.sqrt(docs.length) * 1.2), hub: true });
      out.push({ ...p, x: 0, y: 0, deg: degree.value.get(p.id) ?? 0, r: 0, color: hubColor.get(p.id) ?? PROJECT_COLORS[0], count: docs.length, reqs });
    });
    const hubDocSeq = new Map<string, number>();
    const orphanHub = hubIndex.get('project:(orphan)') ?? -1;
    for (const n of visibleNodes.value) {
      if (n.kind === 'dir') continue;
      const hubId = docProject.value.get(n.id);
      const hubIdx = hubId != null ? hubIndex.get(hubId) ?? -1 : -1;
      const seq = hubId != null ? hubDocSeq.get(hubId) ?? 0 : 0;
      if (hubId != null) hubDocSeq.set(hubId, seq + 1);
      const anchor = hubIdx >= 0 ? sim[hubIdx] : null;
      const ang = seq * 2.399963 + hubIdx * 0.7; // 黄金角螺旋（确定性初始位）
      const rad = (anchor?.r ?? 10) + 20 + (seq % 7) * 9; // 2026-12-07 密度调优：初始螺旋贴近 hub
      const deg = degree.value.get(n.id) ?? 0;
      indexMeta.set(n.id, out.length);
      sim.push({ x: (anchor ? anchor.x : W / 2) + Math.cos(ang) * rad, y: (anchor ? anchor.y : H / 2) + Math.sin(ang) * rad, vx: 0, vy: 0, r: n.kind === 'req' ? 5 : 3 + Math.min(4, deg), hub: false });
      out.push({ ...n, x: 0, y: 0, deg, r: 0, color: hubId != null && hubIdx >= 0 ? hubColor.get(hubId) ?? '#8A9490' : '#8A9490' });
      const linkTo = hubIdx >= 0 ? hubIdx : orphanHub; // 孤儿文档挂「未归属」hub
      if (linkTo >= 0) links.push({ s: linkTo, t: indexMeta.get(n.id)!, dist: (sim[linkTo]?.r ?? 10) + 22 });
    }
    forceRelax(sim, links);
    out.forEach((n, i) => { n.x = sim[i].x; n.y = sim[i].y; n.r = sim[i].r; });
    return { nodes: out, ...fitCanvas(out) };
  }
  // 下钻（2026-12-11 用户反馈「父节点有很多边，下钻后关联关系没有了」）：此前只画「两端都在本项目」的边，
  // 于是归属边（文档→本项目，总览里项目大圆点的全部连线）与跨项目引用边下钻后凭空消失，
  // 「归属边」开关在项目内也成了摆设。现在与总览同一套画法：
  //   本项目 hub 居中（归属边保留）+ 本项目文档/需求 + 被本项目文档跨项目关联到的其他项目文档（虚线圆，绿色跨线保留）。
  const hubId = selectedProject.value;
  const hub = projects.value.find(p => p.id === hubId) ?? { id: hubId, kind: 'dir', title: hubId.replace(/^project:/, ''), path: hubId.replace(/^project:/, '') };
  const own = projectDocs(hubId);
  const ownIds = new Set(own.map(n => n.id));
  // 其他项目的文档也要过源过滤：总览里被过滤掉的文档，项目内视图里也不该以「虚线圆」的身份冒出来
  const nodeById = new Map(visibleNodes.value.map(n => [n.id, n] as const));
  const externalIds = [...new Set(
    graphEdges.value
      .filter(e => e.kind !== 'belongs' && (ownIds.has(e.from_id) !== ownIds.has(e.to_id)))
      .map(e => (ownIds.has(e.from_id) ? e.to_id : e.from_id)),
  )].filter(id => nodeById.has(id));
  const hubColor = PROJECT_COLORS[projects.value.findIndex(p => p.id === hubId) % PROJECT_COLORS.length] ?? '#8A9490';
  const hubDeg = degree.value.get(hubId) ?? 0;
  indexMeta.set(hubId, out.length);
  sim.push({ x: W / 2, y: H / 2, vx: 0, vy: 0, r: 9 + Math.min(11, Math.sqrt(own.length) * 1.2), hub: true });
  out.push({ ...hub, x: 0, y: 0, deg: hubDeg, r: 0, color: hubColor, count: own.length, reqs: own.filter(n => n.kind === 'req').length });
  own.forEach((n, i) => {
    // 大项目初始半径与弹簧长度随文档数放大（179 个文档若仍按小项目的半径，会挤成画布中央一小团）
    const spread = Math.sqrt(own.length) * 6;
    const ang = i * 2.399963; // 黄金角螺旋（确定性初始位，与总览同款）
    const rad = sim[0].r + 18 + spread + (i % 7) * 9;
    const deg = degree.value.get(n.id) ?? 0;
    indexMeta.set(n.id, out.length);
    sim.push({ x: W / 2 + Math.cos(ang) * rad, y: H / 2 + Math.sin(ang) * rad, vx: 0, vy: 0, r: n.kind === 'req' ? 8 : 5 + Math.min(5, deg), hub: false });
    out.push({ ...n, x: 0, y: 0, deg, r: 0, color: n.kind === 'req' ? REQ_COLOR : hubColor });
    links.push({ s: 0, t: indexMeta.get(n.id)!, dist: sim[0].r + 22 + spread });
  });
  // 其他项目的文档：在本项目节点外围一圈，只用跨项目边连到本项目文档（不画归属边——它们不属于本项目）
  const ring = sim[0].r + 40 + Math.min(170, Math.sqrt(own.length) * 14);
  externalIds.forEach((id, j) => {
    const n = nodeById.get(id)!;
    const ang = (j / externalIds.length) * Math.PI * 2 - Math.PI / 2;
    const deg = degree.value.get(id) ?? 0;
    indexMeta.set(id, out.length);
    sim.push({ x: W / 2 + Math.cos(ang) * ring, y: H / 2 + Math.sin(ang) * ring, vx: 0, vy: 0, r: 7, hub: false });
    out.push({ ...n, x: 0, y: 0, deg, r: 0, color: '#8A9490', external: true });
    links.push({ s: 0, t: indexMeta.get(id)!, dist: ring });
  });
  for (const e of graphEdges.value) {
    if (e.kind === 'belongs') continue;
    const s = indexMeta.get(e.from_id);
    const t = indexMeta.get(e.to_id);
    if (s != null && t != null) links.push({ s, t, dist: 62 });
  }
  forceRelax(sim, links);
  // 铺满画布：小图等比放大（10 个文档的项目原本缩在画布中央一小块）；
  // 节点多的大图横向拉开到与画布同比例、节点长大到刚好的大小（见 packCanvas）。画布尺寸还没量到时先按小图处理。
  const box = layoutBox.value;
  const base = sim.map(n => n.r); // 放大之前的半径：节点「重不重要」按它算，放大不会把普通文档都变成「重要节点」
  if (box) packCanvas(sim, box.w, box.h, { pinHubs: true });
  else spreadSmall(sim, 460, 400);
  out.forEach((n, i) => { n.x = sim[i].x; n.y = sim[i].y; n.r = sim[i].r; n.baseR = base[i]; });
  // 最小画布不超过实际画布：铺满之后图形正好等于画布，若仍按 720×560 的下限给画布，窗口比它小时整张图又会被缩小一圈
  return { nodes: out, ...fitCanvas(out, 34, 48, box ? Math.min(720, box.w) : 720, box ? Math.min(560, box.h) : 560) };
});

// ── 节点拖动（2026-12-12 用户反馈：别的软件能拖动节点，这里只能缩放和平移）──
// 拖过的位置记在 dragPos（键 = 所在视图 + 节点 id），排布时覆盖自动布局的位置；连线、名字都跟着当前位置走。
// 记的时候把「当时的自动布局位置」一起记：自动布局没变（切到别的项目再回来）就还认；自动布局一变（窗口大小变了、
// 数据变了）就对不上了，自动归位——不会出现拖过的节点压在重新排好的节点上。每个视图各记各的；「还原布局」一键归位。
interface DragSpot { x: number; y: number; bx: number; by: number }
const dragPos = ref<Map<string, DragSpot>>(new Map());
const viewPrefix = (): string => `${selectedProject.value ?? ''}|`;
/** 拖过的位置还作数吗：这个节点的自动布局位置还是拖动当时的那个。 */
const spotStillValid = (spot: DragSpot, node: LNode): boolean => Math.abs(spot.bx - node.x) < 0.01 && Math.abs(spot.by - node.y) < 0.01;
/** 当前实际位置上的节点：自动布局的结果 + 还作数的拖动位置。 */
const placedNodes = computed<LNode[]>(() => {
  const moved = dragPos.value;
  if (!moved.size) return layout.value.nodes;
  const prefix = viewPrefix();
  return layout.value.nodes.map(n => {
    const spot = moved.get(`${prefix}${n.id}`);
    return spot && spotStillValid(spot, n) ? { ...n, x: spot.x, y: spot.y } : n;
  });
});
/** 当前视图里有没有拖动过（且还作数）的节点——决定要不要亮出「还原布局」。 */
const hasDragged = computed(() => {
  const prefix = viewPrefix();
  return layout.value.nodes.some(n => {
    const spot = dragPos.value.get(`${prefix}${n.id}`);
    return Boolean(spot && spotStillValid(spot, n));
  });
});
function resetLayout(): void {
  const prefix = viewPrefix();
  // 松手后的回位动画可能还在跑：先叫停，否则它下一帧又会把节点写回拖动后的位置
  dragEpoch++;
  nodeDrag = null;
  dragPos.value = new Map([...dragPos.value].filter(([key]) => !key.startsWith(prefix)));
}

interface DragSim {
  index: number; startX: number; startY: number; pointerX: number; pointerY: number;
  prefix: string; epoch: number; ids: string[]; nodes: DragNode[]; links: DragLink[]; written: boolean[];
  baseX: number[]; baseY: number[]; range: { x: number; y: number; w: number; h: number };
}
let nodeDrag: DragSim | null = null;
let dragEpoch = 0; // 切换视图或数据刷新时 +1：进行中的拖动与回位动画就此停手
const dragPointer = { x: 0, y: 0 };
let dragFrame = 0;

/** 按住节点：开始拖这个节点（不再触发画布平移）。 */
function onNodeDown(n: LNode, evt: PointerEvent): void {
  if (evt.button !== 0) return;
  evt.stopPropagation();
  dragMoved = false;
  const auto = layout.value.nodes;
  const nodes = placedNodes.value;
  const ids = nodes.map(node => node.id);
  const byId = new Map(ids.map((id, index) => [id, index] as const));
  // 项目大圆钉住不动（除非拖的就是它）：否则拖一篇文档会把整个项目带跑
  const simNodes: DragNode[] = nodes.map(node => ({ x: node.x, y: node.y, r: node.r, ax: node.x, ay: node.y, vx: 0, vy: 0, fixed: node.kind === 'dir' }));
  const links: DragLink[] = [];
  for (const edge of layoutEdges.value) {
    const s = byId.get(edge.from.id);
    const t = byId.get(edge.to.id);
    // 弹簧原长 = 现在的长度：没有拖动时整张图处于平衡，不会自己动
    if (s != null && t != null) links.push({ s, t, dist: Math.hypot(edge.to.x - edge.from.x, edge.to.y - edge.from.y) });
  }
  const index = byId.get(n.id);
  if (index == null) return;
  simNodes[index].fixed = true;
  // 可见范围 = 按下那一刻整块画布在画布单位下的范围（含图形两侧的留白）：被拖的节点和被带动的节点都不出这个框——
  // 拖到边上就停在边上，不会拖出视野找不回来。画布尺寸还没量到时退回图形范围
  const seen = canvasBounds.value;
  const range = seen
    ? { x: seen.x1, y: seen.y1, w: seen.x2 - seen.x1, h: seen.y2 - seen.y1 }
    : { x: panX.value, y: panY.value, w: layout.value.width / scale.value, h: layout.value.height / scale.value };
  nodeDrag = { index, startX: n.x, startY: n.y, pointerX: evt.clientX, pointerY: evt.clientY, prefix: viewPrefix(), epoch: dragEpoch, ids, nodes: simNodes, links, written: ids.map(() => false), baseX: auto.map(node => node.x), baseY: auto.map(node => node.y), range };
}
function writeDragPositions(sim: DragSim): void {
  sim.nodes.forEach((node, index) => {
    if (!sim.written[index] && node.x === node.ax && node.y === node.ay) return; // 没动过的节点不记
    sim.written[index] = true;
    dragPos.value.set(`${sim.prefix}${sim.ids[index]}`, { x: node.x, y: node.y, bx: sim.baseX[index], by: sim.baseY[index] });
  });
}
/** 每帧最多算一次：被拖的节点钉在鼠标处（不出可见范围），相连的节点被弹簧带着走。 */
function stepDrag(): void {
  dragFrame = 0;
  const sim = nodeDrag;
  if (!sim || sim.epoch !== dragEpoch) return;
  const unit = pxToUnit.value; // 屏幕 1 像素 = 多少画布单位
  const me = sim.nodes[sim.index];
  const box = sim.range;
  // 拖到可见范围的边上就停在边上（节点圆整个留在视野里）；范围比节点还窄/矮的方向不拦
  const place = (start: number, moved: number, low: number, high: number): number => {
    const at = start + moved * unit;
    return high - low < me.r * 2 ? at : Math.min(high - me.r, Math.max(low + me.r, at));
  };
  me.x = place(sim.startX, dragPointer.x - sim.pointerX, box.x, box.x + box.w);
  me.y = place(sim.startY, dragPointer.y - sim.pointerY, box.y, box.y + box.h);
  for (let step = 0; step < 3; step++) dragRelax(sim.nodes, sim.links, 0.55, box);
  writeDragPositions(sim);
}
/** 松手后相连的节点自己回位（带一点惯性，不是瞬间跳过去）：越来越慢，直到每帧挪动都不到一丁点为止（最多 90 帧）。
 *  拖动时被挤开的无关节点也要靠这一段回到原位——只跑固定的几帧就停的话，它们会停在离原位几像素的地方。 */
function settleDrag(sim: DragSim): void {
  let frame = 0;
  const tick = (): void => {
    if (sim.epoch !== dragEpoch) return;
    const before = sim.nodes.map(node => node.x + node.y);
    dragRelax(sim.nodes, sim.links, 0.6 * Math.max(0.6, 1 - frame / 40), sim.range);
    let worst = 0;
    sim.nodes.forEach((node, index) => { worst = Math.max(worst, Math.abs(node.x + node.y - before[index])); });
    writeDragPositions(sim);
    frame++;
    if (frame < 90 && worst > 0.02 && nodeDrag == null) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
// 切换视图、自动布局重排（窗口大小变了、源过滤变了、数据刷新了）：节点都换到了新位置上，进行中的拖动与回位动画就此停手。
// 拖过的位置不用在这里清：布局没变就还认，变了自动作废（见 placedNodes）
watch(selectedProject, () => { dragEpoch++; nodeDrag = null; });
watch(layout, () => { dragEpoch++; nodeDrag = null; });

const layoutEdges = computed(() => {
  if (!gall.value) return [];
  const pos = new Map(placedNodes.value.map(n => [n.id, n]));
  return graphEdges.value
    .map(e => {
      const from = pos.get(e.from_id);
      const to = pos.get(e.to_id);
      if (!from || !to) return null;
      return { kind: e.kind, from, to, cross: docProject.value.get(e.from_id) !== docProject.value.get(e.to_id) };
    })
    .filter((e): e is { kind: string; from: LNode; to: LNode; cross: boolean } => e !== null);
});
const semanticEdges = computed(() => layoutEdges.value.filter(e => e.kind !== 'belongs'));
const belongsEdges = computed(() => layoutEdges.value.filter(e => e.kind === 'belongs'));
const crossCount = computed(() => semanticEdges.value.filter(e => e.cross).length);
/** 下钻口径：项目内关联边 / 跨项目关联边 / 画出来的其他项目文档数。 */
const drillStats = computed(() => {
  if (!selectedProject.value) return null;
  const own = new Set(projectDocs(selectedProject.value).map(n => n.id));
  const sem = semanticEdges.value;
  return {
    intra: sem.filter(e => own.has(e.from.id) && own.has(e.to.id)).length,
    cross: sem.filter(e => own.has(e.from.id) !== own.has(e.to.id)).length,
    external: layout.value.nodes.filter(n => n.external).length,
  };
});
/** 外部文档旁边显示它来自哪个项目（如「mohub/开发文档.md」）。 */
function nodeLabel(n: LNode): string {
  const title = n.kind === 'dir' ? `${n.title} · ${n.count}` : n.title.slice(0, 20);
  if (!n.external) return title;
  const project = docProject.value.get(n.id);
  const name = project ? project.replace(/^project:/, '') : '';
  return (name ? `${name}/${title}` : title).slice(0, 34);
}

// 源过滤变化时，正在下钻的项目 hub 可能被过滤掉——回到总览（口径诚实：不留空壳视图）
watch(searchPrefixes, () => {
  if (selectedProject.value && !projects.value.some(p => p.id === selectedProject.value)) {
    selectedProject.value = null;
    selectedNodeId.value = null;
    resetView();
  }
});

/** 名字的首选朝向（弧度）：项目内视图里一律「远离本项目节点」（带关联的文档名字若都排在节点下方，
 * 会全挤在本项目节点周围互相压住）；总览里下半场的项目名字放上方、上半场的放下方（同一水平线上的小项目不互相压字）。 */
function labelToward(n: LNode): number | undefined {
  if (selectedProject.value) {
    const hub = placedNodes.value[0];
    if (hub && hub.id !== n.id) return Math.atan2(n.y - hub.y, n.x - hub.x);
    return undefined;
  }
  if (n.kind === 'dir') return n.y > layout.value.height / 2 ? -Math.PI / 2 : Math.PI / 2;
  return undefined;
}
/** 哪些节点要显示名字：项目、其他项目的文档始终显示；项目内小图全部显示；
 * 带关联的文档在放大 1.4 倍后显示（项目内视图不限缩放）；放大 2.5 倍后全部显示。 */
function labelWanted(n: LNode): boolean {
  const drill = Boolean(selectedProject.value);
  return n.kind === 'dir' || n.external
    || (drill && placedNodes.value.length <= 40)
    || (n.deg > 0 && (scale.value >= 1.4 || drill))
    || scale.value >= 2.5;
}
const graphCanvas = ref<HTMLElement | null>(null);
const graphTitle = ref<HTMLElement | null>(null);
const graphLegend = ref<HTMLElement | null>(null);
const graphCanvasSize = ref({ w: 0, h: 0 });
const graphTitleSize = ref({ w: 0, h: 0 });
const graphLegendSize = ref({ w: 0, h: 0 });
let graphCanvasObserver: ResizeObserver | null = null;
/** 画布尺寸（防抖 150ms 后才给布局用）：节点多的大图按它铺满画布——拖动窗口的过程中不反复重排。 */
const layoutBox = ref<{ w: number; h: number } | null>(null);
let layoutBoxTimer: ReturnType<typeof setTimeout> | null = null;
watch(graphCanvasSize, ({ w, h }) => {
  if (layoutBoxTimer) clearTimeout(layoutBoxTimer);
  layoutBoxTimer = setTimeout(() => {
    layoutBox.value = w > 0 && h > 0 ? { w, h } : null;
  }, 150);
});
/** 图形在画布上的适配：屏幕 1 画布单位 = fit 像素。画布与图形长宽比不同时图形居中、两侧留白（offX/offY）——
 * 屏幕 ↔ 画布的换算必须算上这段留白，否则可见范围整体偏出去一截。 */
const canvasFitNow = computed(() => {
  const { w, h } = graphCanvasSize.value;
  const vw = layout.value.width / scale.value;
  const vh = layout.value.height / scale.value;
  const fit = w > 0 && h > 0 ? Math.min(w / vw, h / vh) : 1;
  return { fit, offX: (w - vw * fit) / 2, offY: (h - vh * fit) / 2 };
});
/** 屏幕 1 像素 = 多少画布单位：名字在屏幕上大小固定，换算成画布单位才能算它占多大地方。 */
const pxToUnit = computed(() => 1 / canvasFitNow.value.fit);
/** 画布上的屏幕像素坐标 → 画布坐标。 */
function screenToUnit(sx: number, sy: number): { x: number; y: number } {
  return { x: panX.value + (sx - canvasFitNow.value.offX) * pxToUnit.value, y: panY.value + (sy - canvasFitNow.value.offY) * pxToUnit.value };
}
/** 屏幕像素矩形（相对画布左上角）→ 画布坐标的框。 */
function screenBoxToUnit(left: number, top: number, w: number, h: number): { x1: number; y1: number; x2: number; y2: number } | null {
  if (!(w > 0 && h > 0)) return null;
  const tl = screenToUnit(left, top);
  const br = screenToUnit(left + w, top + h);
  return { x1: tl.x, y1: tl.y, x2: br.x, y2: br.y };
}
/** 当前可见的画布范围（画布单位）：名字尽量不出这个框，免得贴边的名字被切掉一半。 */
const canvasBounds = computed(() => {
  const { w, h } = graphCanvasSize.value;
  return w > 0 && h > 0 ? screenBoxToUnit(0, 0, w, h) ?? undefined : undefined;
});
/** 画布左上角的标题、图例各占的一块（画布单位）：名字不压在文字上。标题在 (14,10)，图例紧随其下（间隔 2px）。 */
const canvasHead = computed(() => {
  const title = graphTitleSize.value;
  const legend = graphLegendSize.value;
  return [
    screenBoxToUnit(14, 10, title.w, title.h),
    screenBoxToUnit(14, 10 + title.h + 2, legend.w, legend.h),
  ].filter((box): box is { x1: number; y1: number; x2: number; y2: number } => box !== null);
});
/** 名字位置（2026-12-11 标签防叠）：先到先得——本项目节点 → 其他项目的文档 → 关联越多的文档越靠前；
 * 放不下的名字不显示（悬停节点仍有完整名字，放大后节点拉开会重新出现）。 */
const labelSpots = computed(() => {
  if (!showLabels.value) return new Map<string, { dx: number; dy: number }>();
  const nodes = placedNodes.value;
  // 盖住节点圆的代价：本项目节点最重，大圆（需求、关联多的文档、其他项目的文档）其次，小点最轻。
  // 「大圆」按放大之前的半径判断：放大过的图里普通文档的半径也会超过 7，按现在的半径算的话所有名字都会被压掉
  const obstacles = nodes.map(n => ({ id: n.id, x: n.x, y: n.y, r: n.r, weight: n.kind === 'dir' ? 1000 : (n.baseR ?? n.r) >= 7 ? 100 : 1 }));
  return placeLabels(obstacles, nodes.filter(labelWanted).map(n => ({
    id: n.id,
    text: nodeLabel(n),
    fontPx: n.kind === 'dir' ? 13 : 10,
    weight: n.kind === 'dir' ? 1000 : n.external ? 200 + n.deg * 10 : 50 + n.deg * 10,
    toward: labelToward(n),
    always: n.kind === 'dir',
  })), pxToUnit.value, canvasBounds.value, canvasHead.value);
});
const labelAt = (n: LNode): { dx: number; dy: number } => labelSpots.value.get(n.id) ?? { dx: 0, dy: n.r + 14 };
/** 名字引线：贴近节点的位置都被占了时，名字只能排到外面一档（离节点 20~30 像素）——这时从节点圆边画一根细线连到名字，
 *  看得出名字说的是哪个点。返回「节点 id → 线段」（画布单位）；名字离节点近的不在表里。 */
const labelLeaders = computed(() => {
  const out = new Map<string, { x1: number; y1: number; x2: number; y2: number }>();
  const spots = labelSpots.value;
  if (!spots.size) return out;
  const unit = pxToUnit.value;
  for (const n of placedNodes.value) {
    const spot = spots.get(n.id);
    if (!spot) continue;
    const box = labelBox(n, nodeLabel(n), n.kind === 'dir' ? 13 : 10, spot, unit);
    // 名字外接框上离节点圆心最近的点
    const px = Math.max(box.cx - box.hw, Math.min(n.x, box.cx + box.hw));
    const py = Math.max(box.cy - box.hh, Math.min(n.y, box.cy + box.hh));
    const dx = px - n.x;
    const dy = py - n.y;
    const d = Math.hypot(dx, dy);
    // 贴近节点的名字：框离圆边只有几个像素；超过 12 像素才画引线
    if (d - n.r < 12 * unit || d === 0) continue;
    const ux = dx / d;
    const uy = dy / d;
    out.set(n.id, { x1: n.x + ux * (n.r + 1), y1: n.y + uy * (n.r + 1), x2: px - ux * 2, y2: py - uy * 2 });
  }
  return out;
});
/** 节点的可按区域：小点外面再留一圈（屏幕上最多到 9px 半径、最多放大到 1.8 倍），小点也容易按住、拖动。 */
const hitRadius = (n: LNode): number => Math.max(n.r, Math.min(9 * pxToUnit.value, n.r * 1.8));
const labelStyle = (n: LNode): Record<string, string> => {
  const hub = n.kind === 'dir';
  // 项目名的描边加粗一档：连线、别的名字从它上面经过时仍然读得清
  return { fontSize: `${((hub ? 13 : 10) / scale.value).toFixed(2)}px`, strokeWidth: `${((hub ? 5 : 3) / scale.value).toFixed(2)}px` };
};

// ── 图谱导航历史（2026-12-07 用户反馈）：鼠标侧键（后退=XButton1/前进=XButton2）+ 栈式历史。
// 仅在图谱视图生效；navRecordSuspended 防止历史跳转本身被再次记栈。
const graphBackStack = ref<Array<string | null>>([]);
const graphFwdStack = ref<Array<string | null>>([]);
let navRecordSuspended = false;
watch(selectedProject, (nv, ov) => {
  if (navRecordSuspended) return;
  graphBackStack.value.push(ov ?? null);
  graphFwdStack.value = []; // 新分支：前进栈作废（与浏览器历史同语义）
});
function goProjectState(state: string | null, dir: 'back' | 'fwd'): void {
  navRecordSuspended = true;
  if (dir === 'back') graphFwdStack.value.push(selectedProject.value);
  else graphBackStack.value.push(selectedProject.value);
  selectedProject.value = state;
  selectedNodeId.value = null;
  resetView();
  navRecordSuspended = false;
}
function graphBack(): void {
  const prev = graphBackStack.value.pop();
  if (prev === undefined) return;
  goProjectState(prev, 'back');
}
function graphForward(): void {
  const next = graphFwdStack.value.pop();
  if (next === undefined) return;
  goProjectState(next, 'fwd');
}
function onGraphMouseNav(evt: MouseEvent): void {
  if (view.value !== 'graph') return;
  // auxclick 只在非主键（中键/侧键）触发，不会与普通点击叠加
  if (evt.button === 3) { graphBack(); evt.preventDefault(); }
  else if (evt.button === 4) { graphForward(); evt.preventDefault(); }
}
onMounted(() => {
  window.addEventListener('pointermove', onWinMove);
  window.addEventListener('pointerup', onWinUp);
  window.addEventListener('auxclick', onGraphMouseNav);
  if (graphCanvas.value) {
    graphCanvasObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (entry.target === graphCanvas.value) graphCanvasSize.value = { w: width, h: height };
        else if (entry.target === graphTitle.value) graphTitleSize.value = { w: width, h: height };
        else if (entry.target === graphLegend.value) graphLegendSize.value = { w: width, h: height };
      }
    });
    graphCanvasObserver.observe(graphCanvas.value);
    if (graphTitle.value) graphCanvasObserver.observe(graphTitle.value);
    if (graphLegend.value) graphCanvasObserver.observe(graphLegend.value);
  }
});
onUnmounted(() => {
  window.removeEventListener('pointermove', onWinMove);
  window.removeEventListener('pointerup', onWinUp);
  window.removeEventListener('auxclick', onGraphMouseNav);
  graphCanvasObserver?.disconnect();
});
const hubs = computed(() => gall.value?.hubs ?? []);

// ── 概览/检索的源过滤与每源计数（2026-12-07 用户反馈：列表过滤也要生效，并按源分别计数） ──
const visibleDocs = computed(() => docs.value.filter(d => pathInSource(d.doc_path)));
/** 统计卡随过滤联动：选了源就按可见文档汇总（不再显示全库数字误导）。 */
const filteredStats = computed(() => {
  if (!searchPrefixes.value.length || !docs.value.length) return { docs: stats.value?.docs ?? 0, chunks: stats.value?.chunks ?? 0 };
  return { docs: visibleDocs.value.length, chunks: visibleDocs.value.reduce((sum, d) => sum + d.chunks, 0) };
});
const visibleHubs = computed(() => hubs.value.filter(h => !h.id.startsWith('doc:') || pathInSource(h.id.slice(4))));
const visibleRecentEvents = computed(() => recentEvents.value.filter(e => !e.doc_path || pathInSource(e.doc_path)));
const sourceCountLines = computed(() => sources.value.filter(s => s.enabled).map(s => {
  const norm = (x: string): string => x.replace(/\\/g, '/');
  const count = s.prefix
    ? docs.value.filter(d => norm(d.doc_path).startsWith(`${norm(s.prefix)}/`)).length
    : docs.value.filter(d => !sources.value.some(o => o.enabled && o.prefix && norm(d.doc_path).startsWith(`${norm(o.prefix)}/`))).length;
  return { name: s.name, count };
}));
const hitSourceCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const hit of hits.value) {
    const source = sources.value.find(s => s.prefix && hit.doc_path.replace(/\\/g, '/').startsWith(`${s.prefix.replace(/\\/g, '/')}/`));
    const key = source?.name ?? (sources.value.some(s => !s.prefix) ? (sources.value.find(s => !s.prefix)?.name ?? '默认源') : '默认源');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => `${name} ${count} 段`).join(' · ');
});
const selectedNode = computed(() => placedNodes.value.find(n => n.id === selectedNodeId.value) ?? null);

function nodeClick(n: LNode): void {
  if (dragMoved) return; // 刚才是拖拽平移，不是点击
  if (!selectedProject.value && n.kind === 'dir') {
    selectedProject.value = n.id;
    selectedNodeId.value = null; // 下钻后本项目节点常驻在图中央，不沿用点击时的「选中」描边
    resetView();
    return;
  }
  selectedNodeId.value = n.id;
  if (n.kind !== 'dir') pickDoc(n.path);
}

/** 下钻返回（用户反馈"查看了子节点回不到父节点"）：面包屑 + Esc 双通道。 */
function backToOverview(): void {
  selectedProject.value = null;
  selectedNodeId.value = null;
  resetView();
}
function onGraphKeydown(evt: KeyboardEvent): void {
  if (evt.key === 'Escape' && view.value === 'graph' && selectedProject.value) backToOverview();
}

function openDoc(path: string): void {
  void mokbApi.openDoc(path).then(r => { if (!r.ok) error.value = `打开失败: ${r.error ?? '未知'}`; });
}

async function openChunkFile(c: AnswerChunk): Promise<void> {
  await openDoc(c.doc_path);
}

function switchView(v: string | number): void {
  view.value = v as 'list' | 'graph' | 'timeline';
  if (view.value === 'graph') { selectedProject.value = null; selectedNodeId.value = null; resetView(); }
  if (view.value === 'timeline' && !timelineLoaded.value) void loadTimeline();
}

// ── 时间线 tab（2026-12-07 用户定案重做，交互参考墨坊 TracePanel）：
// 按扫描批次分组——组头=扫描流水（含当时的分片规则与结果），组内=该批的文档变更事件（点事件展开分片）；
// 类型筛选 + 展开全部/收起全部 + 滚动加载；源过滤 chips 通用（pathInSource）。
const timeline = ref<TimelineEventView[]>([]);
const timelineLoaded = ref(false);
const expandedDoc = ref<string | null>(null);
const docChunkRows = ref<ChunkRowView[]>([]);
const docChunksLoading = ref(false);
const scanOps = ref<OpView[]>([]);
const tlKind = ref<'all' | 'created' | 'updated' | 'removed'>('all');
// 多开模式（2026-12-07 用户定案）：点开一批保持展开，点其他批互不影响；「收起全部」一键收拢。
// 不做手风琴、不做「展开全部」（业界惯例：大数据量不提供展开全部——需要才加载）。
const openScans = ref<Set<string>>(new Set());
const tlTabTotal = ref(0);
const tlLoadingMore = ref(false);
const TL_TAB_PAGE = 50;      // 分页要小（用户实测 200 条全量渲染点击卡顿）：滚动到底再补一页
const GROUP_PREVIEW = 15;    // 每批默认只渲染前 15 条——其余点击「加载该批全部」才渲染（需要才加载）
const CHUNK_PREVIEW = 15;    // 分片同理：内层滚动到底自动补条

/** 扫描批次组：组头来自 op_log 的 scan 流水（detail.chunking=当时的分片规则），子事件显式关联父操作 id。 */
interface ScanGroup { key: string; time: string; brief: string; text: string; rule: string | null; events: TimelineEventView[] }
const tlGroups = computed<ScanGroup[]>(() => {
  const events = timeline.value
    .filter(e => !e.doc_path || pathInSource(e.doc_path))
    .filter(e => tlKind.value === 'all' || e.event === tlKind.value);
  const scanRows = scanOps.value.filter(o => o.kind === 'scan');
  const byOp = new Map<string, { id: string; time: string; rows: OpView[] }>();
  const legacyRows: OpView[] = [];
  for (const o of scanRows) {
    if (!o.id) { legacyRows.push(o); continue; }
    const entry = byOp.get(o.id) ?? { id: o.id, time: o.time, rows: [] };
    entry.rows.push(o);
    byOp.set(o.id, entry);
  }
  const parseRule = (detail: string | null): string | null => {
    try {
      const c = detail ? (JSON.parse(detail) as { chunking?: Record<string, unknown> }).chunking : undefined;
      return c ? `单片 ${c.maxChunkChars} 字 · 重叠 ${c.overlapChars} 字 · 最小 ${c.minChunkChars} 字 · 标题级别 ${c.headingLevel}` : null;
    } catch { return null; } // detail 坏 JSON 如实略过（组头仍有流水主干）
  };
  const groups: ScanGroup[] = [...byOp.values()].map(entry => {
    const main = entry.rows.find(r => parseRule(r.detail) !== null) ?? entry.rows[0];
    const agentAt = main.text.indexOf('\n· agent');
    return {
      key: entry.id, time: main.time,
      brief: agentAt >= 0 ? main.text.slice(0, agentAt) : main.text,
      text: entry.rows.map(r => r.text).join('\n'),
      rule: parseRule(main.detail), events: [],
    };
  });
  groups.push({
    key: '__early__', time: '', brief: '更早记录（未匹配到批次流水的旧数据）',
    text: legacyRows.map(r => `[${r.time}] ${r.text}`).join('\n'), rule: null, events: [],
  });
  for (const e of events) {
    const owner = e.batch_id ? groups.find(g => g.key === e.batch_id) : undefined;
    (owner ?? groups[groups.length - 1]).events.push(e);
  }
  // 零变更的批次不进时间线（事件 0 条的流水对「变更轨迹」没有内容；完整流水在操作历史里）
  return groups.filter(g => g.events.length > 0);
});
const tlShownCount = computed(() => tlGroups.value.reduce((sum, g) => sum + g.events.length, 0));

/** 组内滚动懒渲染（2026-12-08 用户定案：点击展开后内层列表滚动加载，不做「点击一次全量铺开」）：
 * 每批默认渲染前 15 条，内层滚动到底自动 +15——重渲染面始终与可见 DOM 成正比。 */
const groupShown = ref<Map<string, number>>(new Map());
function visibleGroupEvents(g: ScanGroup): TimelineEventView[] {
  return g.events.slice(0, groupShown.value.get(g.key) ?? GROUP_PREVIEW);
}
function onGroupScroll(key: string, evt: Event): void {
  const el = evt.currentTarget as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 30) {
    const group = tlGroups.value.find(x => x.key === key);
    if (!group) return;
    const shown = groupShown.value.get(key) ?? GROUP_PREVIEW;
    if (shown >= group.events.length) return;
    const next = new Map(groupShown.value);
    next.set(key, shown + GROUP_PREVIEW);
    groupShown.value = next;
  }
}

async function loadTimeline(): Promise<void> {
  try {
    // ops 窗口要足够大（200 条流水≈几十次操作）：批次流水若被挤出窗口，其下事件会退化进「更早记录」组
    const [page, ops] = await Promise.all([mokbApi.timelinePage(0, TL_TAB_PAGE), mokbApi.ops(200)]);
    timeline.value = page.events;
    tlTabTotal.value = page.total;
    scanOps.value = ops;
    timelineLoaded.value = true;
    openScans.value = new Set(tlGroups.value.slice(0, 1).map(g => g.key)); // 默认展开最近一批（组内滚动懒渲染）
    groupShown.value = new Map();
  } catch (e) { error.value = (e as Error).message; }
}
async function loadMoreTimeline(): Promise<void> {
  if (tlLoadingMore.value || timeline.value.length >= tlTabTotal.value) return;
  tlLoadingMore.value = true;
  try {
    const page = await mokbApi.timelinePage(timeline.value.length, TL_TAB_PAGE);
    timeline.value = [...timeline.value, ...page.events];
    tlTabTotal.value = page.total;
  } catch (e) { error.value = (e as Error).message; }
  finally { tlLoadingMore.value = false; }
}
function onTabTlScroll(evt: Event): void {
  const el = evt.currentTarget as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) void loadMoreTimeline();
}
/** 多开切换：点开保持展开，互不影响；「收起全部」统一收拢。 */
function toggleScan(key: string): void {
  const next = new Set(openScans.value);
  if (next.has(key)) next.delete(key); else next.add(key);
  openScans.value = next;
}
function collapseAllScans(): void { openScans.value = new Set(); }

async function toggleDocChunks(docPath: string | null | undefined): Promise<void> {
  if (!docPath) return;
  if (expandedDoc.value === docPath) { expandedDoc.value = null; return; }
  expandedDoc.value = docPath;
  docChunksLoading.value = true;
  chunkShown.value = CHUNK_PREVIEW; // 分片内层滚动懒渲染：重开文档从预览量开始
  try { docChunkRows.value = await mokbApi.docChunks(docPath); }
  catch (e) { error.value = (e as Error).message; }
  finally { docChunksLoading.value = false; }
}
const chunkShown = ref(CHUNK_PREVIEW);
const visibleChunkRows = computed(() => docChunkRows.value.slice(0, chunkShown.value));
function onChunkScroll(evt: Event): void {
  const el = evt.currentTarget as HTMLElement;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 30 && chunkShown.value < docChunkRows.value.length) {
    chunkShown.value = Math.min(docChunkRows.value.length, chunkShown.value + CHUNK_PREVIEW);
  }
}

// 源过滤变化时，已检索的结果自动重检索（过滤语义贯通：chips 是全局过滤不是一次性参数）
watch(searchPrefixes, () => {
  if (searched.value && query.value.trim()) void doSearch();
});

watch(view, v => {
  if (v === 'graph' && !gall.value) void loadOverview();
});

onMounted(() => {
  void loadOverview();
  // 扫描/删除源/全量重建后刷新概览（SourcesPanel/SourceForm 广播 mokb:data-changed）
  window.addEventListener('mokb:data-changed', onDataChanged);
  window.addEventListener('keydown', onGraphKeydown); // Esc 返回项目总览
});
onUnmounted(() => {
  window.removeEventListener('mokb:data-changed', onDataChanged);
  window.removeEventListener('keydown', onGraphKeydown);
});
function onDataChanged(): void {
  void loadOverview();
}
</script>

<template>
  <div class="explore">
    <!-- 搜索栏 + 视图 tab + 源过滤 -->
    <div class="explore-top">
      <n-input v-model:value="query" round clearable placeholder="输入关键字，或描述要找的知识，回车检索…" @keyup.enter="doSearch" />
      <n-tabs type="segment" size="small" :value="view" class="view-tabs" @update:value="switchView">
        <n-tab name="list">列表</n-tab>
        <n-tab name="graph">图谱</n-tab>
        <n-tab name="timeline">时间线</n-tab>
      </n-tabs>
      <n-button type="primary" :loading="searching" @click="doSearch">检索</n-button>
    </div>
    <div class="src-filter">
      <span class="mono dim2">源过滤：</span>
      <n-tag size="small" round checkable :checked="!searchPrefixes.length" @click="searchPrefixes = []">全部</n-tag>
      <n-tag v-for="s in sourceOptions" :key="s.prefix" size="small" round checkable :checked="searchPrefixes.includes(s.prefix)" @click="srcFilterPick(s.prefix)">{{ s.name }}</n-tag>
    </div>
    <p v-if="error" class="error">{{ error }}</p>

    <div class="explore-body">
      <!-- 列表态 -->
      <div v-show="view === 'list'" class="list-body" :class="{ 'has-hits': searched }">
        <!-- 默认概览（未检索） -->
        <div v-if="!searched">
          <div v-if="!sources.length" class="empty-note">左侧添加数据源并扫描后，这里就是你的知识库概览。</div>
          <template v-else>
            <n-grid :cols="4" :x-gap="12" :y-gap="12" class="ov-grid">
              <n-gi><n-card size="small" class="stat-card"><n-statistic label="文档" :value="filteredStats.docs" /></n-card></n-gi>
              <n-gi><n-card size="small" class="stat-card"><n-statistic label="分片" :value="filteredStats.chunks" /></n-card></n-gi>
              <n-gi><n-card size="small" class="stat-card"><n-statistic label="数据源" :value="sources.filter(s => s.enabled).length" /></n-card></n-gi>
              <n-gi>
                <n-card size="small" class="stat-card">
                  <n-statistic label="引用边（文档间链接）" :value="gstats ? (gstats.edges - (gstats.byKind.belongs ?? 0)) : '—'" />
                  <p class="mono dim2 stat-note">{{ gstats && gstats.edges - (gstats.byKind.belongs ?? 0) === 0 ? '文档间还没有 Markdown 互链——在文档里链接其他文档并重新扫描即生成' : '文档间引用/演进关系的连线' }}</p>
                </n-card>
              </n-gi>
            </n-grid>
            <div class="three-col">
              <div class="card">
                <h4>最近更新文档 <span class="mono dim2">（{{ searchPrefixes.length ? '已按源过滤' : '全部源' }}）</span></h4>
                <div class="src-count-line">
                  <span v-for="line in sourceCountLines" :key="line.name" class="mono dim2">{{ line.name }} {{ line.count }} 篇</span>
                </div>
                <div v-for="d in visibleDocs.slice(0, 5)" :key="d.doc_path" class="mini-row" @click="pickDoc(d.doc_path)">
                  <span class="mr-t">{{ d.doc_path.split('/').pop() }}</span><span class="mono">{{ relTime(d.updated_at) }}</span>
                </div>
                <p v-if="!visibleDocs.length" class="dim">{{ searchPrefixes.length ? '当前源过滤下没有文档。' : '还没有文档——先扫描。' }}</p>
              </div>
              <div class="card">
                <h4>枢纽文档（被引用最多）<span class="mono dim2" v-if="searchPrefixes.length">（已按源过滤）</span></h4>
                <div v-for="h in visibleHubs.slice(0, 5)" :key="h.id" class="mini-row" @click="h.id.startsWith('doc:') && pickDoc(h.id.slice(4))">
                  <span class="mr-t">{{ h.title }}</span><span class="mono">{{ h.degree }}</span>
                </div>
                <p v-if="!visibleHubs.length" class="dim">{{ searchPrefixes.length ? '当前源过滤下没有枢纽文档。' : '还没有引用边——文档间加 Markdown 链接即可成图。' }}</p>
              </div>
              <div class="card">
                <h4>最近变更 <span class="mono dim2">（时间线入口{{ searchPrefixes.length ? ' · 已按源过滤' : '' }}）</span></h4>
                <div v-for="(e, idx) in visibleRecentEvents" :key="idx" class="doc-ev">
                  <span class="ev-badge" :class="`b-${e.event}`">{{ e.event }}</span>
                  <span class="mono dim2">{{ relTime(e.time) }}</span>
                  <span class="de-doc" :title="e.summary">{{ (e.doc_path ?? '').split('/').pop() }} · {{ cleanSummary(e.summary) }}</span>
                </div>
                <p v-if="!visibleRecentEvents.length" class="dim">{{ searchPrefixes.length ? '当前源过滤下没有变更事件。' : '还没有变更事件。' }}</p>
                <span class="see-all" @click="openTimelineDrawer">查看全部变更 →</span>
              </div>
            </div>
          </template>
        </div>
        <!-- 检索态（V19 第四轮三栏）：左命中列表（选中收窄）+ 中正文（可关闭回列表）+ 右信息栏 -->
        <div v-else class="hit-layout">
          <div v-if="!hits.length" class="empty-note" style="width: 100%">「{{ answer?.query }}」没有命中——换个说法，或先增量扫描。</div>
          <template v-else>
            <div class="hit-rail" :class="{ narrow: !!selectedHit }">
              <p v-if="hitSourceCounts" class="mono dim2" style="margin:0 0 6px 2px">命中 {{ hits.length }} 段 · {{ hitSourceCounts }}</p>
              <div v-for="c in hits" :key="hitKey(c)" class="hit-row" :class="{ active: selectedKey === hitKey(c) }" @click="selectedKey = hitKey(c)">
                <span class="tag dir">{{ c.project }}</span><span class="mono dim2">#{{ c.score_rank }}</span>
                <div class="t">{{ c.heading || c.section || '(无标题节)' }}</div>
                <div class="preview" :title="cleanSummary(c.content)">{{ previewOf(c) }}</div>
                <div class="p mono"><span>{{ c.doc_path.split('/').pop() }}</span><span>L{{ c.line_start }}–{{ c.line_end }}</span></div>
              </div>
            </div>
            <div v-if="selectedHit" class="hit-main">
              <div class="seg-head">
                内容
                <span class="mono dim2">{{ selectedHit.doc_path }}:{{ selectedHit.line_start }}-{{ selectedHit.line_end }}</span>
                <span class="spacer" />
                <n-button size="tiny" secondary @click="openChunkFile(selectedHit)">打开文件</n-button>
                <n-button size="tiny" secondary @click="openChunkDrawer(selectedHit)">底部抽屉放大看</n-button>
                <n-button size="tiny" quaternary circle title="关闭正文，恢复列表全宽" @click="selectedKey = null">×</n-button>
              </div>
              <pre class="hit-content">{{ selectedHit.content }}</pre>
            </div>
            <div v-if="selectedHit" class="hit-side">
              <!-- 三块 5:3:2（真机反馈 2026-11-25）：高度按比例分配，各自独立滚动不互相撑高 -->
              <div class="card hs-timeline">
                <h4>该文档变更时间线（{{ docTimeline.length }}）</h4>
                <div class="card-body">
                  <div v-for="(t, idx) in docTimeline" :key="idx" class="doc-ev">
                    <span class="ev-badge" :class="`b-${t.event}`">{{ t.event }}</span>
                    <span class="mono dim2">{{ relTime(t.time) }}</span>
                    <span>{{ cleanSummary(t.summary) }}</span>
                  </div>
                  <p v-if="!docTimeline.length" class="dim">该文档暂无变更事件。</p>
                </div>
              </div>
              <div class="card hs-related">
                <h4>关联文档（同项目 · {{ docRelated.length }}）</h4>
                <div class="card-body">
                  <div v-for="r in docRelated" :key="r.doc_path" class="mini-row" :title="`查看 ${r.doc_path}`" @click="pickDoc(r.doc_path)">
                    <span class="mr-t mono">{{ r.doc_path }}</span><span class="mono">{{ r.chunks }} 片</span>
                  </div>
                  <p v-if="!docRelated.length" class="dim">同项目暂无其他文档。</p>
                </div>
              </div>
              <div class="card hs-paths">
                <h4>路径直达（{{ docPaths.length }}）</h4>
                <div class="card-body">
                  <div
                    v-for="p in docPaths"
                    :key="p.doc_path + p.line_start"
                    class="mini-row"
                    :title="`${p.doc_path}:${p.line_start}-${p.line_end}`"
                    @click="pickDoc(p.doc_path)"
                  >
                    <span class="mr-t mono">{{ p.doc_path }}</span><span class="mono">L{{ p.line_start }}</span>
                  </div>
                  <p v-if="!docPaths.length" class="dim">无直达路径。</p>
                </div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 图谱态：画布撑满无滚动 + zoom/pan -->
      <div v-show="view === 'graph'" class="graph-wrap">
        <div class="graph-toolbar">
          <n-button-group size="tiny">
            <n-button secondary @click="zoomAt(-1)">−</n-button>
            <n-button secondary @click="zoomAt(1)">＋</n-button>
            <n-button secondary @click="resetView">重置</n-button>
          </n-button-group>
          <!-- 拖过节点之后才亮出来：把当前视图里拖动过的节点放回自动排好的位置。
               位置一直留着（没拖过时只是看不见）：按钮突然出现/消失会挤动工具栏 → 画布高度变 → 自动布局重排 → 刚拖的位置全作废 -->
          <n-button size="tiny" secondary title="把拖动过的节点放回自动排好的位置" :style="hasDragged ? undefined : 'visibility: hidden'" :tabindex="hasDragged ? 0 : -1" @click="resetLayout">还原布局</n-button>
          <!-- 面包屑导航：下钻后一键回总览（Esc 同效） -->
          <n-button v-if="selectedProject" size="tiny" secondary type="primary" title="返回项目总览（Esc / 鼠标侧键后退）" @click="backToOverview">‹ 返回总览</n-button>
          <n-select v-if="selectedProject" :value="selectedProject" :options="projectOptions" size="tiny" style="width: 190px" @update:value="selectedProject = $event; resetView(); selectedNodeId = null" />
          <n-button v-else size="tiny" secondary disabled>项目总览</n-button>
          <n-tag size="small" round checkable :checked="showLabels" @click="showLabels = !showLabels">标签</n-tag>
          <n-tag size="small" round checkable :checked="showBelongs" @click="showBelongs = !showBelongs">归属边</n-tag>
          <span class="mono dim2" style="margin-left:auto">{{ selectedProject && drillStats
            ? `本项目 ${visibleDocCount} 个节点 · ${drillStats.intra + drillStats.cross} 条关联边（跨项目 ${drillStats.cross}）${drillStats.external ? ` · 另有 ${drillStats.external} 个其他项目的文档` : ''}`
            : `${projects.length} 个项目 · ${visibleDocCount} 个文档/需求节点 · ${semanticEdges.length} 条引用边（跨项目 ${crossCount}）` }}</span>
        </div>
        <div ref="graphCanvas" class="graph-canvas" @wheel.prevent="onWheel" @pointerdown="onDown">
          <!-- 标题/图例用 HTML 覆盖层（不再放进 SVG viewBox）——缩放、平移都不会被裁掉 -->
          <div class="graph-head">
            <b ref="graphTitle">{{ selectedProject ? '项目内图谱' : '知识版图' }}</b>
            <span ref="graphLegend">{{ selectedProject ? '大圆=本项目 · 小点=文档 · 橙点=需求 · 淡线=归属 · 实线=引用/副本/演进 · 绿实线+虚线圆=其他项目的文档 · 点击文档看详情 · 按住节点可拖动' : '大点=项目 · 小点=文档/需求 · 淡线=归属 · 绿实线=跨项目引用 · 点击项目下钻 · 按住节点可拖动' }}</span>
          </div>
          <svg v-if="gall" :viewBox="viewBox" preserveAspectRatio="xMidYMid meet">
            <!-- 归属边（文档→所属项目）：聚类的骨架——每个文档都有可见连线，不再出现「飘着的圆」 -->
            <g v-if="showBelongs">
              <line v-for="(e, idx) in belongsEdges" :key="'b' + idx" :x1="e.from.x" :y1="e.from.y" :x2="e.to.x" :y2="e.to.y" class="belongs-edge" />
            </g>
            <!-- 引用/副本/演进边：跨项目的用主色高亮；悬停任意一条都能看到两端与关系类型 -->
            <line v-for="(e, idx) in semanticEdges" :key="'e' + idx" :x1="e.from.x" :y1="e.from.y" :x2="e.to.x" :y2="e.to.y" class="sem-edge" :class="{ cross: e.cross }">
              <title>{{ `${e.from.path} → ${e.to.path}：${EDGE_LABEL[e.kind] ?? e.kind}${e.cross ? '（跨项目）' : ''}` }}</title>
            </line>
            <!-- 节点（圆）：按住拖动调整位置；点一下是下钻 / 看详情 -->
            <g v-for="n in placedNodes" :key="n.id" class="node-hit" :class="{ sel: selectedNodeId === n.id }" @pointerdown="onNodeDown(n, $event)" @click="nodeClick(n)">
              <title>{{ n.kind === 'dir'
                ? (selectedProject ? `${n.title}：当前项目，${n.count} 个节点（含 ${n.reqs} 个需求）` : `${n.title}：${n.count} 个节点（含 ${n.reqs} 个需求），点击下钻`)
                : `${n.external ? `其他项目的文档：${n.path}` : n.path}（语义关联 ${n.deg}）` }}</title>
              <circle :cx="n.x" :cy="n.y" :r="hitRadius(n)" class="node-hit-area" />
              <circle class="node-dot" :cx="n.x" :cy="n.y" :r="n.r" :fill="n.color" :fill-opacity="n.external ? 0.28 : 1" :stroke="n.external ? '#8A9490' : 'var(--panel)'" :stroke-width="n.external ? 1.6 : 1.5" :stroke-dasharray="n.external ? '4 3' : undefined" />
            </g>
            <!-- 名字的引线：名字排得离节点较远时，从节点圆边画到名字（见 labelLeaders） -->
            <line v-for="[id, seg] in labelLeaders" :key="`leader:${id}`" :x1="seg.x1" :y1="seg.y1" :x2="seg.x2" :y2="seg.y2" class="node-leader" />
            <!-- 名字单独一层、画在所有节点之上：别的节点后画也不会把名字压掉；点名字同样选中这个节点，按住名字也能拖 -->
            <g v-for="n in placedNodes" :key="`label:${n.id}`" class="node-hit" @pointerdown="onNodeDown(n, $event)" @click="nodeClick(n)">
              <text v-if="labelSpots.has(n.id)" :x="n.x + labelAt(n).dx" :y="n.y + labelAt(n).dy" text-anchor="middle" class="node-label" :class="{ 'node-label-hub': n.kind === 'dir' }" :style="labelStyle(n)">{{ nodeLabel(n) }}</text>
            </g>
            <g v-if="!selectedProject && !layout.nodes.length" class="graph-empty">
              <text :x="W / 2" :y="H / 2" text-anchor="middle">暂无图谱数据，请先扫描数据源。</text>
            </g>
          </svg>
        </div>
        <p v-if="selectedProject && drillStats" class="mono dim2 zoom-hint">本项目 {{ visibleDocCount }} 个节点 · {{ drillStats.intra + drillStats.cross }} 条关联边（跨项目 {{ drillStats.cross }}）<template v-if="drillStats.external"> · 虚线圆是其他项目的文档（{{ drillStats.external }} 个）</template> · 橙色为需求 · 滚轮缩放（以光标为中心）· 按住节点可拖动 · Esc 或「‹ 返回总览」返回 · 鼠标侧键后退/前进</p>
        <p v-else class="mono dim2 zoom-hint">力导向布局（文档向所属项目聚类）· 滚轮缩放（以光标为中心）· 拖空白处平移 · 按住节点可拖动 · 点击项目下钻 · 鼠标侧键后退/前进 · Esc 返回总览</p>
      </div>

      <!-- 时间线态（参考墨坊 TracePanel 交互）：按扫描批次分组——组头=扫描流水（含当时分片规则/结果/agent 标注），
           组内=该批文档变更事件（点事件展开分片）；批次可多开，组内/分片内层滚动懒加载；外层滚动加载更早批次 -->
      <div v-show="view === 'timeline'" class="timeline-wrap">
        <div class="tl-toolbar">
          <n-radio-group v-model:value="tlKind" size="small">
            <n-radio-button value="all">全部</n-radio-button>
            <n-radio-button value="created">新增</n-radio-button>
            <n-radio-button value="updated">更新</n-radio-button>
            <n-radio-button value="removed">移除</n-radio-button>
          </n-radio-group>
          <n-button v-if="openScans.size" size="small" quaternary @click="collapseAllScans">收起全部（{{ openScans.size }}）</n-button>
          <span class="mono dim2 tl-hint">点批次头展开该批流水与变更，可同时展开多批</span>
          <span class="mono dim2 tl-count">展示 {{ tlShownCount }} 条变更 · 共 {{ tlTabTotal }} 条（滚动加载更早）</span>
        </div>
        <div class="tl-scroll" @scroll="onTabTlScroll">
          <div v-if="!tlGroups.length" class="dim">还没有变更事件——扫描后这里就是完整的分片轨迹。</div>
          <div v-for="g in tlGroups" :key="g.key" class="scan-group" :class="{ open: openScans.has(g.key) }">
            <div class="scan-head" @click="toggleScan(g.key)">
              <span class="scan-caret">{{ openScans.has(g.key) ? '▾' : '▸' }}</span>
              <span class="scan-brief" :title="g.brief">{{ g.brief }}</span>
              <span v-if="g.time" class="mono dim2">{{ relTime(g.time) }}</span>
              <span class="scan-count">{{ g.events.length }}</span>
            </div>
            <div v-if="openScans.has(g.key)" class="scan-body tl-inner" @scroll="onGroupScroll(g.key, $event)">
              <p v-if="g.rule" class="mono dim2 scan-rule">分片规则：{{ g.rule }}</p>
              <p v-if="g.text" class="scan-flow">{{ g.text }}</p>
              <template v-for="(e, idx) in visibleGroupEvents(g)" :key="`${g.key}-${idx}`">
                <div class="doc-ev tl-row" :title="e.doc_path" @click="toggleDocChunks(e.doc_path)">
                  <span class="ev-badge" :class="`b-${e.event}`">{{ e.event }}</span>
                  <b class="de-doc">{{ (e.doc_path ?? '').split('/').pop() }}</b>
                  <span class="mono dim2 tl-summary">{{ cleanSummary(e.summary) }}</span>
                </div>
                <div v-if="expandedDoc && expandedDoc === e.doc_path" class="tl-chunks tl-inner" @scroll="onChunkScroll($event)">
                  <p v-if="docChunksLoading" class="dim">分片读取中…</p>
                  <p v-else-if="!docChunkRows.length" class="dim">该文档没有分片。</p>
                  <template v-else>
                    <div v-for="(chunk, ci) in visibleChunkRows" :key="ci" class="tl-chunk" :title="`${chunk.doc_path}:${chunk.line_start}-${chunk.line_end}`" @click="pickDoc(chunk.doc_path)">
                      <span class="mono dim2 tl-chunk-anchor">L{{ chunk.line_start }}–{{ chunk.line_end }}</span>
                      <span class="tl-chunk-text">{{ chunk.content.slice(0, 200) }}{{ chunk.content.length > 200 ? '…' : '' }}</span>
                    </div>
                    <p v-if="chunkShown < docChunkRows.length" class="mono dim2 tl-inner-foot">继续下滑加载剩余 {{ docChunkRows.length - chunkShown }} 片（共 {{ docChunkRows.length }} 片）</p>
                  </template>
                </div>
              </template>
              <p v-if="visibleGroupEvents(g).length < g.events.length" class="mono dim2 tl-inner-foot">继续下滑加载该批剩余 {{ g.events.length - visibleGroupEvents(g).length }} 条（共 {{ g.events.length }} 条）</p>
            </div>
          </div>
          <p v-if="tlLoadingMore" class="mono dim2 tl-foot">加载更早的记录…</p>
          <p v-else-if="timeline.length >= tlTabTotal && tlTabTotal > 0" class="mono dim2 tl-foot">已到最早（共 {{ tlTabTotal }} 条）</p>
        </div>
      </div>
    </div>

    <!-- 底部详情抽屉（n-drawer：bottom + resizable，放大一键 82%） -->
    <n-drawer :show="drawerOpen" placement="bottom" :height="drawerBig ? '82%' : '42%'" resizable
      @update:show="(v: boolean) => { drawerOpen = v; if (!v) drawerBig = false; }">
      <n-drawer-content :title="drawerMode === 'timeline' ? `全局变更流——历史全在库（${tlTotal} 条），滚动加载` : '分片原文 / 事件 diff——行号可回溯'" closable>
        <div v-if="drawerMode === 'chunk' && drawerChunk" class="chunk-detail">
          <p class="mono dim2" style="margin:4px 0">{{ drawerChunk.doc_path }} · 行 {{ drawerChunk.line_start }}-{{ drawerChunk.line_end }} · 起止行号可回溯原文任意上下文</p>
          <pre class="chunk-pre">{{ drawerChunk.content }}</pre>
          <n-button size="tiny" secondary style="margin-top:8px" @click="openChunkFile(drawerChunk)">打开源文件</n-button>
        </div>
        <div v-else-if="drawerMode === 'timeline'" class="tl-scroll" @scroll="onTlScroll">
          <n-timeline class="tl-stream" :icon-size="11">
            <n-timeline-item
              v-for="(e, idx) in tlEvents"
              :key="idx"
              :type="e.event === 'created' ? 'success' : e.event === 'updated' ? 'warning' : 'error'"
              :time="relTime(e.time)"
            >
              <template #header>
                <span class="tl-doc mono" :title="e.doc_path" @click="e.doc_path && pickDoc(e.doc_path)">{{ e.doc_path ?? '(未知文档)' }}</span>
                <n-tag size="tiny" round :bordered="false" :type="e.event === 'created' ? 'success' : e.event === 'updated' ? 'warning' : 'error'">{{ e.event }}</n-tag>
              </template>
              <span class="tl-sum">{{ cleanSummary(e.summary) }}</span>
            </n-timeline-item>
          </n-timeline>
          <p v-if="tlLoading" class="mono dim2" style="text-align:center;padding:10px">加载中…</p>
          <p v-if="tlOffset >= tlTotal" class="mono dim2" style="text-align:center;padding:8px">已到最早（共 {{ tlTotal }} 条）</p>
        </div>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<style>
.explore { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.explore .explore-top { display: flex; gap: 10px; padding: 14px 16px 8px; align-items: center; }
.explore .explore-top .n-input { flex: 1; }
.explore .src-filter { display: flex; gap: 6px; padding: 0 16px 10px; flex-wrap: wrap; align-items: center; }
.explore .error { color: var(--danger); font-size: 12px; margin: 0 16px 8px; }
.explore .explore-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.explore .list-body { flex: 1; overflow: auto; padding: 4px 16px 16px; min-height: 0; overscroll-behavior: contain; }
.explore .list-body.has-hits { overflow: hidden; }
.explore .empty-note { color: var(--muted); font-size: 12px; line-height: 1.7; border: 1px dashed var(--line); border-radius: 12px; padding: 18px; text-align: center; background: var(--panel2); }
.explore .ov-grid { margin-bottom: 12px; }
.explore .ov-grid .stat-card { height: 100%; }
.explore .stat-note { margin: 6px 0 0; font-size: 10px; line-height: 1.6; }
.explore .ov-grid .n-statistic .n-statistic-label { letter-spacing: .02em; }
.explore .ov-grid .n-statistic-value { font-variant-numeric: tabular-nums; }
.explore .three-col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.2fr); gap: 12px; }
.explore .card {
  border: 1px solid var(--line); border-radius: var(--card-radius); padding: var(--card-padding);
  background: var(--card-bg); box-shadow: var(--card-shadow), inset 0 1px 0 var(--card-highlight);
  min-width: 0; overflow: hidden; backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
}
.explore .card h4 { font-size: 13px; color: var(--ink); margin-bottom: 10px; font-weight: 700; line-height: 1.5; }
.explore .card h4 .dim2 { font-weight: 500; }
.explore .mini-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; padding: 6px 0; border-bottom: 1px dashed var(--line); font-size: 12px; line-height: 1.5; cursor: pointer; color: var(--ink2); }
.explore .src-count-line { display: flex; flex-wrap: wrap; gap: 4px 10px; margin: 2px 0 6px; }
.explore .mini-row:hover { color: var(--primary); }
.explore .mini-row .mr-t { flex: 1; min-width: 0; font-weight: 600; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.explore .mini-row > .mono:last-child { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.explore .doc-ev { display: flex; gap: 7px; align-items: baseline; font-size: 11px; line-height: 1.55; padding: 5px 0; border-bottom: 1px dashed var(--line); }
.explore .de-doc { color: var(--ink2); flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.explore .see-all { color: var(--primary); font-size: 12px; font-weight: 600; cursor: pointer; margin-top: 10px; display: inline-block; }
.explore .hit-layout { height: 100%; display: grid; grid-template-columns: 220px minmax(0, 1fr) 300px; gap: 12px; padding: 4px 16px 16px; min-height: 0; overflow: hidden; }
.explore .hit-layout:not(:has(.hit-main)) { grid-template-columns: minmax(0, 1fr); }
.explore .hit-rail { min-width: 0; overflow: auto; min-height: 0; overscroll-behavior: contain; padding-right: 2px; }
.explore .hit-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.explore .hit-side { min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: 12px; overflow: hidden; }
/* 三块 5:3:2：flex 比例分配高度，各卡独立滚动（内容再多也撑不爆） */
.explore .hit-side .card { display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.explore .hit-side .card h4 { flex-shrink: 0; margin-bottom: 6px; }
.explore .hit-side .card-body { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; }
.explore .hit-side .mini-row { align-items: flex-start; }
.explore .hit-side .mini-row .mr-t { flex: 1; min-width: 0; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.explore .hit-side .mini-row > .mono:last-child { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.explore .hit-side .doc-ev { flex-wrap: wrap; }
.explore .hit-side .doc-ev > span:last-child { min-width: 0; flex-basis: 100%; overflow-wrap: anywhere; word-break: break-word; }
.explore .hs-timeline { flex: 5 1 0; }
.explore .hs-related { flex: 3 1 0; }
.explore .hs-paths { flex: 2 1 0; }
.explore .hit-row {
  border: 1px solid var(--line); border-radius: var(--card-radius); padding: 14px 16px; margin-bottom: 12px; cursor: pointer;
  background: var(--card-bg); box-shadow: var(--card-shadow), inset 0 1px 0 var(--card-highlight);
  backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
  transition: border-color .12s, background .12s, box-shadow .12s;
}
.explore .hit-row:hover { border-color: var(--primary); box-shadow: 0 8px 24px rgba(46, 125, 107, .11), inset 0 1px 0 var(--card-highlight); }
.explore .hit-row.active { border-color: var(--primary); background: var(--primary-weak); box-shadow: inset 3px 0 0 var(--primary), var(--card-shadow); }
.explore .hit-row .t { font-size: 13px; line-height: 1.5; font-weight: 650; margin: 4px 0; color: var(--ink); overflow-wrap: anywhere; }
.explore .hit-row .preview { color: var(--muted); font-size: 11px; line-height: 1.6; margin-top: 6px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.explore .hit-row .p { color: var(--muted); overflow-wrap: anywhere; display: flex; justify-content: space-between; gap: 8px; margin-top: 6px; }
.explore .hit-row .p span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.explore .hit-row .p span:last-child { flex-shrink: 0; }
.explore .hit-row .tag { font-size: 11px; font-weight: 600; border-radius: 999px; padding: 2px 8px; background: var(--primary-weak); color: var(--primary); margin-right: 6px; }
.explore .seg-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; font-weight: 700; color: var(--ink); margin: 8px 0 10px; flex-shrink: 0; }
.explore .seg-head .mono.dim2 { min-width: 0; max-width: 100%; flex: 0 1 360px; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.explore .hit-content { flex: 1; min-height: 0; white-space: pre-wrap; word-break: break-word; font-size: 12px; line-height: 1.75; color: var(--ink2); margin: 0; padding: 16px; background: var(--panel2); border: 1px solid var(--line); border-radius: 12px; overflow: auto; overscroll-behavior: contain; }
.explore .related-line { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
.explore .related-item { color: var(--ink2); background: var(--panel2); border: 1px solid var(--line); border-radius: 4px; padding: 2px 8px; font-size: 11px; }
.explore .spacer { flex: 1; }
/* 图谱 */
.explore .graph-wrap { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 4px 16px 12px; }
.explore .graph-toolbar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; flex-shrink: 0; margin-bottom: 10px; }
.explore .graph-canvas { position: relative; border: 1px solid var(--line); border-radius: var(--card-radius); background: var(--panel2); flex: 1; min-height: 0; overflow: hidden; cursor: grab; }
.explore .graph-canvas:active { cursor: grabbing; }
.explore .graph-canvas svg { width: 100%; height: 100%; display: block; user-select: none; -webkit-user-select: none; }
/* 标题/图例覆盖层：固定在画布左上角，随缩放平移不动、永不裁剪 */
.explore .graph-head { position: absolute; top: 10px; left: 14px; display: flex; flex-direction: column; gap: 2px; pointer-events: none; z-index: 1; }
.explore .graph-head b { font-size: 16px; color: var(--ink); letter-spacing: .04em; }
.explore .graph-head span { font-size: 11px; color: var(--muted); }
.explore .node-hit { cursor: grab; }
.explore .node-hit:active { cursor: grabbing; }
/* 节点的可按区域（透明的一圈）：只用来接住鼠标，不画出来 */
.explore .node-hit-area { fill: none; pointer-events: all; }
/* 连线宽度按屏幕像素计（non-scaling-stroke）：画布被压缩进窗口或放得很大时，线都不会细到看不见、也不会粗成一根棍。
   2026-12-11 实锤：179 个节点的项目内视图里，22 条关联线被缩到不足 0.4px、又是 40% 透明度，肉眼只剩 1 条。 */
.explore .belongs-edge { stroke: var(--line); stroke-width: 1; opacity: .8; vector-effect: non-scaling-stroke; }
.explore .sem-edge { stroke: var(--muted); stroke-width: 1.8; opacity: .7; transition: opacity .12s, stroke-width .12s; vector-effect: non-scaling-stroke; }
.explore .sem-edge:hover { opacity: 1; stroke-width: 3; }
.explore .sem-edge.cross { stroke: var(--primary); stroke-width: 2.2; opacity: .95; }
.explore .node-leader { stroke: var(--muted); stroke-width: 1; opacity: .75; vector-effect: non-scaling-stroke; pointer-events: none; }
.explore .node-hit:hover circle.node-dot { stroke: var(--primary); stroke-width: 2.5; }
.explore .node-hit.sel circle.node-dot { stroke: var(--danger); stroke-width: 3; }
.explore .node-label { font-size: 10px; fill: var(--ink2); paint-order: stroke; stroke: var(--panel2); stroke-width: 3px; stroke-linejoin: round; }
/* 项目名的描边加粗一档（粗细在 labelStyle 里随缩放给）：连线、别的名字从它上面经过时仍然读得清 */
.explore .node-label-hub { font-weight: 600; fill: var(--ink); }
.explore .graph-empty { fill: var(--muted); font-size: 13px; }
.explore .zoom-hint { text-align: center; margin: 6px 0 0; }
/* 视图 tab + 时间线（2026-12-07 用户定案：列表/图谱/时间线 tab 切换；分片轨迹按扫描批次分组，交互参考墨坊 TracePanel） */
.explore .view-tabs { width: auto; min-width: 220px; }
.explore .timeline-wrap { height: 100%; display: flex; flex-direction: column; gap: 10px; overflow: hidden; font-size: 12px; }
.explore .timeline-wrap .n-timeline-item { font-size: 12px; }
.explore .timeline-wrap .n-timeline-item-content { font-size: 12px; }
.explore .tl-row b.de-doc { font-size: 12px; }
.explore .tl-summary { font-size: 11px; }
.explore .tl-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; flex-shrink: 0; padding-right: 6px; }
.explore .tl-count { margin-left: auto; }
.explore .tl-hint { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.explore .tl-scroll { flex: 1; min-height: 0; overflow: auto; overscroll-behavior: contain; padding-right: 6px; }
.explore .scan-group { border: 1px solid var(--line); border-radius: 12px; margin-bottom: 8px; background: var(--panel-glass); overflow: hidden; }
.explore .scan-head { display: flex; gap: 8px; align-items: center; padding: 8px 12px; cursor: pointer; user-select: none; }
.explore .scan-head:hover { background: var(--panel2); }
.explore .scan-caret { color: var(--muted); flex-shrink: 0; }
.explore .scan-brief { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--ink); }
.explore .scan-count { flex-shrink: 0; font-size: 11px; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 0 7px; line-height: 18px; }
.explore .scan-body { padding: 6px 12px 10px; border-top: 1px solid var(--line); }
.explore .scan-rule { margin: 4px 0 6px; }
.explore .scan-flow { white-space: pre-wrap; font-size: 11px; line-height: 1.7; color: var(--muted); background: var(--panel2); border-radius: 8px; padding: 8px 10px; margin: 0 0 8px; overflow-wrap: anywhere; }
.explore .tl-foot { text-align: center; padding: 10px; margin: 0; }
/* 内层滚动列表（2026-12-08 用户定案）：批次体/分片列表各自滚动到底自动补条，不做点击全量铺开 */
.explore .tl-inner { max-height: 46vh; overflow-y: auto; overscroll-behavior: contain; }
.explore .tl-chunks.tl-inner { max-height: 300px; margin-bottom: 4px; }
.explore .tl-inner-foot { text-align: center; padding: 6px 0 2px; margin: 0; font-size: 11px; }
.explore .tl-row { display: flex; align-items: baseline; gap: 8px; cursor: pointer; padding: 2px 0; }
.explore .tl-row:hover .de-doc { color: var(--primary); }
.explore .tl-summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.explore .tl-chunks { margin: 6px 0 4px 14px; border-left: 2px solid var(--line); padding-left: 10px; display: flex; flex-direction: column; gap: 4px; }
.explore .tl-chunk { display: flex; gap: 8px; align-items: baseline; font-size: 12px; }
.explore .tl-chunk-anchor { flex-shrink: 0; }
.explore .tl-chunk-text { color: var(--ink2); overflow-wrap: anywhere; }
@container explore (max-width: 1080px) {
  .explore .hit-layout { grid-template-columns: 190px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(190px, .8fr); }
  .explore .hit-layout:not(:has(.hit-main)) { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }
  .explore .hit-side { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .explore .three-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .explore .three-col .card:last-child { grid-column: 1 / -1; }
}
@container explore (max-width: 760px) {
  .explore .tl-hint { display: none; }
  .explore .hit-layout { grid-template-columns: 150px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(240px, .9fr); gap: 8px; padding-inline: 10px; }
  .explore .hit-side { display: flex; flex-direction: column; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; }
  .explore .hit-side .card { flex: 0 0 150px; }
  .explore .explore-top { flex-wrap: wrap; }
  .explore .explore-top .n-input { flex-basis: 100%; }
  .explore .three-col { grid-template-columns: minmax(0, 1fr); }
  .explore .three-col .card:last-child { grid-column: auto; }
}
/* 抽屉内容（n-drawer teleport 到 body，不在 .explore 子树内——选择器必须顶级化，
   否则样式整体失效：家族铁律「共享弹窗骨架定义在全局 CSS」） */
.chunk-detail { font-size: 12px; }
.chunk-pre { white-space: pre-wrap; font-size: 12px; color: var(--ink2); background: var(--panel2); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; margin: 6px 0 0; }
.tl-scroll { height: 100%; overflow: auto; }
.tl-stream { padding: 2px 4px 0; }
.tl-stream .tl-doc { color: var(--primary); cursor: pointer; margin-right: 8px; font-size: 11px; max-width: 100%; display: inline; overflow-wrap: anywhere; word-break: break-word; vertical-align: baseline; }
.tl-stream .tl-doc:hover { text-decoration: underline; }
.tl-stream .tl-sum { color: var(--ink2); font-size: 12px; line-height: 1.75; display: block; overflow-wrap: anywhere; }
.explore .ev-badge { font-size: 10px; font-weight: 600; border-radius: 5px; padding: 1px 6px; flex-shrink: 0; }
.explore .b-created { background: #eef8f1; color: #1a7a42; }
.explore .b-updated { background: #fdf6e6; color: #b26a00; }
.explore .b-removed { background: #fdeaea; color: #c0392b; }
html.dark .b-created { background: #1d3328; color: #6fce9c; }
html.dark .b-updated { background: #3d2f1c; color: #d9a441; }
html.dark .b-removed { background: #3b2226; color: #e88080; }
.explore .dim2 { color: var(--muted); font-size: 11px; }
/* 抽屉挂 body 后 .explore .dim2 不匹配——顶级兜底 */
.dim2 { color: var(--muted); font-size: 11px; }
.explore .mono { font-family: Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
</style>
