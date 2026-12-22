<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { NTag, NEmpty, NButton } from 'naive-ui';
import { mohubApi, SOFTWARE_KEYS, SOFTWARE_LABELS, timeText, type SessionSummary, type ProbeResult } from '../api.ts';

const sessions = ref<Record<string, SessionSummary[]>>({});
const probes = ref<Record<string, ProbeResult>>({});
const openGroups = ref<Record<string, boolean>>({});
const showAll = ref<Record<string, boolean>>({});
const expanded = ref<string | null>(null);
const loading = ref(true);
const refreshing = ref(false);
const error = ref('');

const groups = computed(() => SOFTWARE_KEYS.map(sw => ({
  key: sw,
  label: SOFTWARE_LABELS[sw],
  installed: probes.value[sw]?.installed === true,
  sessions: sessions.value[sw] ?? [],
})));
const total = computed(() => groups.value.reduce((sum, g) => sum + g.sessions.length, 0));

// 按项目分子组（WorkBuddy/墨坊会话有 project 字段，Qoder 无）
const projectGroups = (sessionsList: SessionSummary[]) => {
  const map = new Map<string, SessionSummary[]>();
  for (const s of sessionsList) {
    const key = s.project || '（无项目）';
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(s);
  }
  return [...map.entries()].sort((a, b) => b[1].length - a[1].length);
};

async function load(initial = false): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  if (initial) loading.value = true;
  error.value = '';
  try {
    const [sess, p] = await Promise.allSettled([mohubApi.sessionsAll(), mohubApi.probeAll()]);
    if (sess.status === 'fulfilled') sessions.value = sess.value;
    if (p.status === 'fulfilled') probes.value = p.value;
    const failures = [sess, p].filter(result => result.status === 'rejected');
    if (failures.length) error.value = failures.map(result => (result as PromiseRejectedResult).reason?.message ?? '读取失败').join('；');
  } catch (e) {
    error.value = (e as Error).message;
    console.error('[mohub] 会话页面加载失败：', e);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

function visibleSessions(key: string, list: SessionSummary[]): SessionSummary[] {
  return showAll.value[key] ? list : list.slice(0, 5);
}

function toggle(id: string): void {
  expanded.value = expanded.value === id ? null : id;
}

onMounted(() => { void load(true); });
</script>

<template>
  <section class="pane sessions-pane">
    <div class="pane-head">
      <div><h3>会话聚合</h3><p class="subtitle">按软件分组，点击来源展开最近会话</p></div>
      <div class="head-actions">
        <span class="dim">{{ loading ? '加载中…' : `共 ${total} 条` }}</span>
        <n-button size="tiny" quaternary :loading="refreshing" :disabled="loading" @click="load()">刷新</n-button>
      </div>
    </div>
    <div class="pane-scroll">
      <p v-if="error" class="error">{{ error }}</p>
      <n-empty v-if="!loading && !total && !error" description="暂未读取到会话" class="empty" />
      <div v-for="g in groups" :key="g.key" class="source-group" :class="{ open: openGroups[g.key] }">
        <button type="button" class="group-head" :aria-expanded="openGroups[g.key] === true" @click="openGroups[g.key] = !openGroups[g.key]">
          <span class="chevron">›</span>
          <b>{{ g.label }}</b>
          <n-tag size="tiny" round :bordered="false" :type="g.sessions.length ? 'info' : 'default'">{{ g.sessions.length }} 条</n-tag>
          <span class="group-state" :class="{ off: !g.installed }">{{ !g.installed ? '未安装' : g.sessions.length ? '已读取' : '暂无记录' }}</span>
        </button>
        <div v-if="openGroups[g.key]" class="group-content">
          <template v-if="g.sessions.length">
            <div v-for="[project, projSessions] in projectGroups(g.sessions)" :key="project" class="proj-group">
              <div class="proj-head">
                <span class="proj-name">{{ project }}</span>
                <n-tag size="tiny" round :bordered="false" type="info">{{ projSessions.length }}</n-tag>
              </div>
              <div v-for="s in visibleSessions(g.key, projSessions)" :key="`${g.key}:${s.id}`" class="session-row" :class="{ expanded: expanded === `${g.key}:${s.id}` }" role="button" tabindex="0"
                :aria-expanded="expanded === `${g.key}:${s.id}`" @click="toggle(`${g.key}:${s.id}`)" @keydown.enter="toggle(`${g.key}:${s.id}`)" @keydown.space.prevent="toggle(`${g.key}:${s.id}`)">
                <div class="session-main">
                  <b class="title">{{ s.title || '(无标题会话)' }}</b>
                  <span class="time">{{ timeText(s.time) }}</span>
                </div>
                <div class="session-meta">
                  <n-tag v-if="s.active" size="tiny" round :bordered="false" type="success">进行中</n-tag>
                </div>
                <div v-if="expanded === `${g.key}:${s.id}`" class="row-detail">
                  <p>会话 ID：{{ s.id }}</p>
                  <p>最近活动：{{ s.time ? s.time.replace('T', ' ').slice(0, 19) : '—' }}</p>
                </div>
              </div>
            </div>
            <n-button v-if="g.sessions.length > 5" size="tiny" quaternary class="more-button" @click="showAll[g.key] = !showAll[g.key]">
              {{ showAll[g.key] ? '收起会话' : `展开其余 ${g.sessions.length - 5} 条` }}
            </n-button>
          </template>
          <p v-else class="group-empty">{{ !g.installed ? '未安装或未检测到数据目录' : g.key === 'qoder' ? (probes.qoder?.note || 'CLI 会话暂无记录；IDE 格式未识别') : '该来源暂无会话记录' }}</p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.pane { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--card-radius); box-shadow: var(--panel-shadow); }
.pane-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px 18px 13px; border-bottom: 1px solid var(--line); flex-shrink: 0; }
.pane-head h3 { font-size: 15px; margin: 0; color: var(--ink); }
.subtitle { margin: 5px 0 0; font-size: 11px; color: var(--muted); }
.head-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; font-size: 11px; }
.pane-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px; }
.source-group { border: 1px solid var(--line); border-radius: 12px; margin-bottom: 10px; overflow: hidden; background: var(--panel); }
.source-group.open { background: var(--panel2); }
.group-head { width: 100%; display: flex; align-items: center; gap: 10px; padding: 15px 16px; border: 0; background: transparent; color: var(--ink); cursor: pointer; text-align: left; font: inherit; }
.group-head:hover { background: var(--surface-hover); }
.group-head b { font-size: 13px; }
.chevron { width: 12px; color: var(--muted); transition: transform .15s ease; }
.open .chevron { transform: rotate(90deg); }
.group-state { margin-left: auto; font-size: 11px; color: var(--muted); }
.group-state.off { color: var(--faint); }
.group-content { padding: 0 10px 10px; }
.proj-group { margin-bottom: 4px; }
.proj-head { display: flex; align-items: center; gap: 6px; padding: 8px 12px 4px; }
.proj-name { font-size: 11px; color: var(--muted); font-weight: 600; }
.session-row { padding: 11px 12px; border-top: 1px solid var(--line); cursor: pointer; border-radius: 8px; min-width: 0; }
.session-row:hover, .session-row.expanded { background: var(--panel); }
.session-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
.title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.time { flex-shrink: 0; font-size: 11px; color: var(--muted); }
.session-meta { display: flex; align-items: center; gap: 8px; margin-top: 5px; }
.project { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--muted); }
.row-detail { margin-top: 8px; padding: 8px; border-radius: 6px; background: var(--panel2); }
.row-detail p { margin: 0 0 3px; font-size: 11px; color: var(--muted); font-family: Consolas, monospace; overflow-wrap: anywhere; }
.row-detail p:last-child { margin-bottom: 0; }
.more-button { display: block; margin: 4px auto 0; }
.group-empty { margin: 4px 8px 8px; font-size: 12px; color: var(--muted); }
.empty { margin-top: 60px; }
.error { margin: 0 0 10px; color: var(--danger); font-size: 12px; overflow-wrap: anywhere; }
</style>
