<script setup lang="ts">
// 通知中心（墨桥踩坑手册 U-13：通知不能"4 秒消失看不到历史"）。
// 采集完成 / 采集失败 / 价目初始化结果等关键事件由主进程落盘（dataDir/notifications.json），
// 这里只负责呈现：顶栏铃铛（未读角标）+ 右侧抽屉（历史列表，可标记已读 / 清空）。
// 渲染层不自己造通知——一切以主进程落库的那份为准，避免两套口径。

import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { NBadge, NButton, NDrawer, NDrawerContent, NEmpty, NScrollbar, NTag } from 'naive-ui';
import { molensApi, type NotificationView } from '../api.ts';

const open = ref(false);
/** 相对时间的「现在」：每 30s 走一格，抽屉里的「刚刚 / N 分钟前」才会随时间刷新。 */
const nowTick = ref(Date.now());
let tickTimer: number | null = null;
const list = ref<NotificationView[]>([]);
const unread = ref(0);
let stopBridge: (() => void) | undefined;
/** 启动期兜底轮询的句柄（收到第一次推送就停）。 */
let pollTimer: number | null = null;

function apply(payload: { list: NotificationView[]; unread: number }): void {
  list.value = payload.list ?? [];
  unread.value = payload.unread ?? 0;
}
/** 主进程推送到达：状态已同步，停掉兜底轮询。 */
function applyPush(payload: { list: NotificationView[]; unread: number }): void {
  stopSafetyPoll();
  apply(payload);
}

async function refresh(): Promise<void> {
  try {
    apply(await molensApi.notificationsList());
  } catch { /* 桥没就位时静默 */ }
}

/**
 * 启动期兜底：页面还没加载完时主进程推的消息会被丢掉（preload 里的 ipcRenderer.on 尚未注册），
 * 这段时间主进程产生的通知（首轮采集「采集完成」）就只留在文件里、UI 看不见。
 * 所以在收到第一次推送前用短轮询拉一次；收到推送（或超过启动窗口）就停——之后全靠推送。
 */
const SAFETY_POLL_MS = 2000;
const SAFETY_POLL_LIMIT = 30;      // 最多兜底 60 秒
let safetyPollCount = 0;
function startSafetyPoll(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    safetyPollCount += 1;
    if (safetyPollCount >= SAFETY_POLL_LIMIT) { stopSafetyPoll(); return; }
    void refresh();
  }, SAFETY_POLL_MS);
}
function stopSafetyPoll(): void {
  if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null; }
}

onMounted(() => {
  // 先挂监听再拉列表：反过来（先 await refresh 再监听）会漏掉启动期那一条——
  // 主进程首轮采集在窗口挂载前后完成，推送正好落在「拉列表」和「注册监听」之间。
  stopBridge = molensApi.onNotificationsChanged(applyPush);
  void refresh();
  startSafetyPoll();
  tickTimer = window.setInterval(() => { nowTick.value = Date.now(); }, 30_000);
});
onUnmounted(() => {
  stopSafetyPoll();
  stopBridge?.();
  if (tickTimer !== null) { window.clearInterval(tickTimer); tickTimer = null; }
});

// 打开抽屉时再拉一次：抽屉里的历史永远以主进程落库那份为准（可能比内存新）。
watch(open, value => { if (value) void refresh(); });

async function markRead(item: NotificationView): Promise<void> {
  if (item.read) return;
  try { apply(await molensApi.notificationsRead(item.id)); } catch { /* 忽略 */ }
}
async function markAllRead(): Promise<void> {
  try { apply(await molensApi.notificationsRead()); } catch { /* 忽略 */ }
}
async function clearAll(): Promise<void> {
  try { apply(await molensApi.notificationsClear()); } catch { /* 忽略 */ }
}

/** 级别 → 颜色/文案（与家族语义色一致）。 */
const LEVEL_META: Record<NotificationView['level'], { color: string; icon: string; label: string }> = {
  success: { color: 'var(--success)', icon: '✓', label: '完成' },
  error: { color: 'var(--danger)', icon: '!', label: '失败' },
  warning: { color: 'var(--warning)', icon: '△', label: '注意' },
  info: { color: 'var(--muted)', icon: 'i', label: '提示' },
};
const KIND_LABEL: Record<NotificationView['kind'], string> = {
  ingest: '采集',
  pricing: '价目',
  system: '系统',
};

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 HH:MM / 日期。 */
function relativeTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '—';
  const diff = nowTick.value - t;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const hh = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  if (sameDay) return hh;
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) return `昨天 ${hh}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hh}`;
}

const hasAny = computed(() => list.value.length > 0);
</script>

<template>
  <NBadge :value="unread" :max="99" :show="unread > 0" :offset="[-2, 4]">
    <NButton quaternary size="small" class="hdr-btn notif-bell" data-action="notifications"
      title="通知中心：采集完成 / 采集失败 / 价目初始化结果" @click="open = true">
      🔔<span v-if="unread > 0" class="notif-unread">{{ unread > 99 ? '99+' : unread }}</span>
    </NButton>
  </NBadge>

  <NDrawer v-model:show="open" :width="400" placement="right" class="notif-drawer">
    <NDrawerContent title="通知中心" closable>
      <div class="notif-toolbar">
        <span class="notif-summary">{{ hasAny ? `共 ${list.length} 条历史，未读 ${unread} 条` : '暂无通知' }}</span>
        <span class="notif-actions">
          <NButton size="tiny" quaternary :disabled="unread === 0" @click="markAllRead">全部已读</NButton>
          <NButton size="tiny" quaternary type="error" :disabled="!hasAny" @click="clearAll">清空历史</NButton>
        </span>
      </div>
      <NScrollbar class="notif-scroll">
        <NEmpty v-if="!hasAny" description="还没有通知——采集完成、采集失败、价目初始化结果都会出现在这里" class="notif-empty" />
        <ul v-else class="notif-list">
          <li v-for="item in list" :key="item.id" class="notif-item" :class="{ unread: !item.read, [`lv-${item.level}`]: true }"
            :data-notification-id="item.id" @click="markRead(item)">
            <span class="notif-dot" :style="{ background: LEVEL_META[item.level].color }">{{ LEVEL_META[item.level].icon }}</span>
            <div class="notif-body">
              <div class="notif-head">
                <span class="notif-title">{{ item.title }}</span>
                <NTag size="tiny" :bordered="false" class="notif-kind">{{ KIND_LABEL[item.kind] }}</NTag>
                <span v-if="item.count > 1" class="notif-count">×{{ item.count }}</span>
                <span class="notif-time">{{ relativeTime(item.at) }}</span>
              </div>
              <p class="notif-detail">{{ item.detail }}</p>
            </div>
          </li>
        </ul>
      </NScrollbar>
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped>
.notif-bell { position: relative; font-size: 15px; line-height: 1; }
.notif-unread {
  position: absolute; top: -4px; right: -6px; min-width: 16px; height: 16px; padding: 0 4px;
  border-radius: 8px; background: var(--danger); color: #fff; font-size: 10px; line-height: 16px;
  text-align: center; pointer-events: none;
}
.notif-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.notif-summary { color: var(--muted); font-size: 12px; }
.notif-actions { display: flex; gap: 4px; }
.notif-scroll { max-height: calc(100vh - 202px); }
.notif-empty { padding: 40px 12px; }
.notif-list { list-style: none; margin: 0; padding: 0; }
.notif-item {
  display: flex; gap: 9px; padding: 9px 10px; margin-bottom: 6px; border: 1px solid var(--border-soft);
  border-radius: 10px; background: var(--panel); cursor: pointer;
}
.notif-item:hover { background: var(--surface-hover); }
.notif-item.unread { border-color: var(--primary-weak); background: var(--panel-glass); }
.notif-dot {
  flex: 0 0 18px; width: 18px; height: 18px; margin-top: 2px; border-radius: 50%;
  color: #fff; font-size: 11px; line-height: 18px; text-align: center;
}
.notif-body { flex: 1; min-width: 0; }
.notif-head { display: flex; align-items: center; gap: 6px; }
.notif-title { font-size: 13px; font-weight: 600; color: var(--ink); }
.notif-kind { font-size: 10px; }
.notif-count { font-size: 11px; color: var(--muted); }
.notif-time { margin-left: auto; font-size: 11px; color: var(--faint); white-space: nowrap; }
.notif-detail { margin: 3px 0 0; font-size: 12px; color: var(--muted); line-height: 1.55; overflow-wrap: anywhere; }
</style>

<style>
/* NDrawer teleport 到 body，避开 Windows 自定义标题栏 52px 的窗口控制区 */
.notif-drawer.n-drawer { top: 52px !important; height: calc(100vh - 52px) !important; }
</style>
