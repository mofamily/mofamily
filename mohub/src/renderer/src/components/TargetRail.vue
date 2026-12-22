<script setup lang="ts">
// 左列目标栏：三源状态（运行/安装/余量三档）+ 墨镜健康。家族状态点 + NSelect（naive-ui 铁律）。
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { NSelect, NButton } from 'naive-ui';
import { mohubApi, SOFTWARE_KEYS, SOFTWARE_LABELS, type ProbeResult, type AgentStatus, type QuotaDoc, type MolensHealthView } from '../api.ts';

const props = defineProps<{ centerPage: 'sessions' | 'memory' | 'skills' }>();
const emit = defineEmits<{ navigate: [page: 'sessions' | 'memory' | 'skills'] }>();

const probes = ref<Record<string, ProbeResult>>({});
const statuses = ref<Record<string, AgentStatus>>({});
const quota = ref<QuotaDoc>({});
const molens = ref<MolensHealthView | null>(null);
const molensError = ref('');
const quotaError = ref('');

const LEVEL_OPTIONS = [
  { label: '充足', value: 'plenty' },
  { label: '正常', value: 'normal' },
  { label: '紧张', value: 'tight' },
];

async function refresh(): Promise<void> {
  // 15s 轮询必须吞掉瞬时失败（主进程未就绪/IPC 抖动）——否则每轮刷一个未处理 rejection
  try {
    const [p, st, q, h] = await Promise.all([
      mohubApi.probeAll(), mohubApi.statusAll(), mohubApi.quotaGet(),
      mohubApi.molensHealth().catch((e: Error) => ({ available: false, suggestedLevel: 'tight' as const, fetchedAt: '', error: e.message })),
    ]);
    probes.value = p; statuses.value = st; quota.value = q; molens.value = h;
  } catch { /* 本轮失败静默——状态点保持上一轮结果，15s 后重试 */ }
}

async function setLevel(software: string, level: string): Promise<void> {
  quotaError.value = '';
  try { quota.value = await mohubApi.quotaSet(software, level); }
  catch (e) { quotaError.value = `余量保存失败：${(e as Error).message}`; }
}

const molensText = computed(() => {
  const m = molens.value;
  if (!m) return { ok: false, label: '未检测' };
  if (!m.available) return { ok: false, label: m.error ? '不可用' : '未运行' };
  if (m.status === 'degraded') return { ok: false, label: `降级 ${Math.round((m.successRate ?? 0) * 100)}%` };
  return { ok: true, label: `正常 · ${m.calls ?? 0} 次/${m.windowHours ?? 24}h` };
});

let refreshTimer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  void refresh();
  refreshTimer = setInterval(() => { void refresh(); }, 15_000);
});
onUnmounted(() => { if (refreshTimer) clearInterval(refreshTimer); });
</script>

<template>
  <aside class="rail">
    <h3 class="rail-title">目标状态</h3>
    <div v-for="sw in SOFTWARE_KEYS" :key="sw" class="target-card">
      <div class="target-head">
        <span class="mo-dot" :class="statuses[sw]?.running ? 'ok' : (probes[sw]?.installed ? 'idle' : 'off')" />
        <b>{{ SOFTWARE_LABELS[sw] }}</b>
        <span class="dim state">{{ statuses[sw]?.running ? '运行中' : (probes[sw]?.installed ? '已安装' : '未安装') }}</span>
      </div>
      <p class="dim note">{{ probes[sw]?.note || '—' }}</p>
      <div class="quota-row">
        <span class="dim quota-label">积分</span>
        <n-select
          size="tiny"
          :value="quota[sw]?.level ?? 'normal'"
          :options="LEVEL_OPTIONS"
          class="quota-select"
          @update:value="(v: string) => setLevel(sw, v)"
        />
      </div>
      <p v-if="quotaError" class="error note">{{ quotaError }}</p>
    </div>
    <div class="target-card">
      <div class="target-head">
        <span class="mo-dot" :class="molensText.ok ? 'ok' : 'off'" />
        <b>墨镜</b>
        <span class="dim state">{{ molensText.label }}</span>
      </div>
      <p v-if="molensError" class="error note">{{ molensError }}</p>
    </div>
    <p class="dim rail-foot">状态每 15s 自动刷新</p>
    <nav class="rail-nav" aria-label="工作台导航">
      <n-button quaternary size="small" class="nav-btn" :class="{ active: props.centerPage === 'sessions' }" @click="emit('navigate', 'sessions')">会话聚合</n-button>
      <n-button quaternary size="small" class="nav-btn" :class="{ active: props.centerPage === 'memory' }" @click="emit('navigate', 'memory')">记忆</n-button>
      <n-button quaternary size="small" class="nav-btn" :class="{ active: props.centerPage === 'skills' }" @click="emit('navigate', 'skills')">技能</n-button>
    </nav>
  </aside>
</template>

<style scoped>
.rail {
  display: flex; flex-direction: column; gap: 10px; min-height: 0; overflow-y: auto;
  padding: 14px 12px; background: var(--panel-glass); border: 1px solid var(--line);
  border-radius: var(--card-radius); box-shadow: var(--panel-shadow);
}
.rail-nav { display: flex; flex-direction: column; gap: 4px; margin-top: auto; padding-top: 10px; border-top: 1px solid var(--line); flex-shrink: 0; }
/* naive 化（家族铁律：交互组件一律 naive-ui）：quaternary 按钮 + 墨青激活态 */
.nav-btn { justify-content: flex-start; width: 100%; color: var(--muted); }
.nav-btn.active { background: var(--primary-weak); color: var(--primary); font-weight: 650; }
.nav-btn:hover { color: var(--ink); }
.rail-title { font-size: 14px; margin: 0 0 2px; color: var(--ink); }
.target-card { background: var(--panel2); border: 1px solid var(--line); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 7px; }
.target-head { display: flex; align-items: center; gap: 8px; }
.target-head b { font-size: 13px; }
.state { margin-left: auto; font-size: 11px; white-space: nowrap; }
.note { margin: 0; font-size: 11px; line-height: 1.6; overflow-wrap: anywhere; }
.quota-row { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.quota-select { width: 116px; margin-left: auto; }
.rail-foot { margin: 2px 0 0; font-size: 11px; }
.mo-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
.mo-dot.ok { background: #2E9E72; box-shadow: 0 0 0 3px rgba(46, 158, 114, .14); }
.mo-dot.idle { background: #D69B2D; }
.mo-dot.off { background: #9AA39D; }
</style>
