<script setup lang="ts">
// 右列派发卡：指令输入 + 目标选择 + 智能推荐 + 模板 + 最近派发。
// 逻辑从旧 DispatchView 内聚（推荐 ctx 组装/降级感知/模板），承载形态从整页改右卡。
import { ref, computed, onMounted, watch } from 'vue';
import { NButton, NInput, NSelect, NTag, NEmpty, NModal, NPopconfirm } from 'naive-ui';
import { mohubApi, SOFTWARE_KEYS, SOFTWARE_LABELS, classifyTaskType, type ProbeResult, type AgentStatus, type QuotaDoc, type SessionSummary, type MolensHealthView, type TaskTemplate, type BoardEntry, type PackSummary } from '../api.ts';
import type { Recommendation } from '../../../service/recommend.ts';

const instruction = ref('');
const project = ref('');
const software = ref<string | null>(null);
const dispatching = ref(false);
const lastResult = ref<{ ok: boolean; text: string } | null>(null);
const dispatchConfirm = ref(false);
const templateModal = ref(false);
const templateName = ref('');

const probes = ref<Record<string, ProbeResult>>({});
const statuses = ref<Record<string, AgentStatus>>({});
const quota = ref<QuotaDoc>({});
const sessions = ref<Record<string, SessionSummary[]>>({});
const health = ref<MolensHealthView | null>(null);
const recommendation = ref<Recommendation | null>(null);

const packs = ref<PackSummary[]>([]);
const templates = ref<TaskTemplate[]>([]);
const templateId = ref<string | null>(null);
const board = ref<BoardEntry[]>([]);

const templateOptions = computed(() => templates.value.map(t => ({ label: t.name, value: t.id })));
const packOptions = computed(() => packs.value.map(p => ({ label: `${p.project} · ${p.count} 条`, value: p.file })));
const packFile = ref<string | null>(null);
/** 可派发软件（probe.dispatchChannels 非空）。 */
const dispatchable = computed(() => SOFTWARE_KEYS.filter(sw => (probes.value[sw]?.dispatchChannels ?? []).length > 0));
const softwareOptions = computed(() => dispatchable.value.map(sw => ({ label: SOFTWARE_LABELS[sw], value: sw })));
/** 当前目标余量档位。 */
const currentQuotaLevel = computed(() => quota.value[software.value ?? '']?.level ?? 'normal');
/** 当前指令分类为 heavy 且目标余量紧张 → 派发将被拦截。 */
const quotaBlocked = computed(() => {
  if (!software.value || !instruction.value.trim()) return false;
  return currentQuotaLevel.value === 'tight' && classifyTaskType(instruction.value) === 'heavy';
});

function computeRecommendation(): void {
  const text = instruction.value.trim();
  if (!text || !dispatchable.value.length) { recommendation.value = null; return; }
  const degraded = health.value?.available && health.value.status === 'degraded';
  const quotas: Record<string, string> = {};
  for (const sw of dispatchable.value) quotas[sw] = degraded ? 'tight' : (quota.value[sw]?.level ?? 'normal');
  const ctx = {
    statuses: Object.fromEntries(dispatchable.value.map(sw => [sw, { running: statuses.value[sw]?.running === true }])),
    quotas,
    sessions: Object.fromEntries(dispatchable.value.map(sw => [sw, sessions.value[sw] ?? []])),
    dispatchable: dispatchable.value,
  };
  mohubApi.recommend(text, ctx).then(reco => {
    if (reco && degraded && health.value) {
      reco = { ...reco, reasons: [...reco.reasons, `墨镜账本降级（成功率 ${Math.round((health.value.successRate ?? 0) * 100)}%）——余量按紧张档处理`] };
    }
    recommendation.value = reco;
  });
}

let recoTimer: ReturnType<typeof setTimeout> | null = null;
watch(instruction, () => {
  if (recoTimer) clearTimeout(recoTimer);
  recoTimer = setTimeout(computeRecommendation, 300);
});

function acceptReco(): void {
  const r = recommendation.value;
  if (!r?.software) return;
  software.value = r.software;
  if (r.project) project.value = r.project;
}

function useTemplate(id: string): void {
  const t = templates.value.find(x => x.id === id);
  if (t) instruction.value = t.instruction;
}

function requestDispatch(): void {
  if (instruction.value.trim() && software.value) {
    if (quotaBlocked.value) {
      lastResult.value = { ok: false, text: `余量紧张（${currentQuotaLevel.value}），已拦截重活派发。轻活不受限制；如需强制派发请先调整余量档位。` };
      return;
    }
    dispatchConfirm.value = true;
  }
}

async function doDispatch(): Promise<void> {
  if (!software.value) return;
  dispatchConfirm.value = false;
  const text = instruction.value.trim();
  if (!text) return;
  dispatching.value = true;
  try {
    const result = await mohubApi.dispatch(software.value, { project: project.value || '（未填项目）', instruction: text, packFile: packFile.value ?? undefined });
    lastResult.value = { ok: result.ok, text: result.ok ? `指令已就位（${result.channel ?? '未知通道'}）：请到 ${SOFTWARE_LABELS[software.value]} 粘贴发送；尚未确认目标已执行` : `派发失败：${result.error ?? '未知原因'}` };
    board.value = await mohubApi.board();
  } catch (e) {
    lastResult.value = { ok: false, text: `派发失败：${(e as Error).message}` };
  } finally { dispatching.value = false; }
}

function saveTemplate(): void {
  if (!instruction.value.trim()) return;
  templateName.value = instruction.value.trim().slice(0, 12);
  templateModal.value = true;
}

async function confirmSaveTemplate(): Promise<void> {
  const name = templateName.value.trim();
  if (!name) return;
  try {
    templates.value = await mohubApi.templatesAdd(name, instruction.value.trim());
    templateModal.value = false;
  } catch (e) {
    lastResult.value = { ok: false, text: `模板保存失败：${(e as Error).message}` };
  }
}

async function removeTemplate(): Promise<void> {
  if (!templateId.value) return;
  try {
    templates.value = await mohubApi.templatesRemove(templateId.value);
    templateId.value = null;
  } catch (e) {
    lastResult.value = { ok: false, text: `模板删除失败：${(e as Error).message}` };
  }
}

async function loadContext(): Promise<void> {
  try {
    const [p, st, q, sess, h, b, pk, tpl] = await Promise.all([
      mohubApi.probeAll(), mohubApi.statusAll(), mohubApi.quotaGet(), mohubApi.sessionsAll(),
      mohubApi.molensHealth().catch(() => null), mohubApi.board(), mohubApi.packs(), mohubApi.templatesGet(),
    ]);
    probes.value = p; statuses.value = st; quota.value = q; sessions.value = sess;
    health.value = h; board.value = b; packs.value = pk; templates.value = tpl;
    if (!software.value && dispatchable.value.length) software.value = dispatchable.value[0];
    computeRecommendation();
  } catch (e) {
    // 上下文加载失败不阻塞派发卡——输入框可用，但目标/推荐可能不全，如实提示
    lastResult.value = { ok: false, text: `上下文加载失败：${(e as Error).message}（可点其他区域重试或重启墨枢）` };
  }
}

onMounted(() => { void loadContext(); });
</script>

<template>
  <section class="pane">
    <div class="pane-head">
      <h3>派发</h3>
      <span v-if="!dispatchable.length" class="dim small">暂无可派发目标</span>
    </div>
    <div class="pane-scroll">
      <n-empty v-if="!dispatchable.length" description="没有已安装且可派发的目标——安装 WorkBuddy 或墨坊后再来" class="empty" />
      <template v-else>
        <label class="field-label">指令</label>
        <n-input v-model:value="instruction" type="textarea" size="small" :rows="4" placeholder="要把什么指令发给哪个项目…" />
        <div class="row">
          <div class="row-item">
            <label class="field-label">目标</label>
            <n-select v-model:value="software" size="small" :options="softwareOptions" placeholder="选择目标" />
          </div>
          <div class="row-item">
            <label class="field-label">项目</label>
            <n-input v-model:value="project" size="small" placeholder="项目名（推荐会自动填）" />
          </div>
        </div>
        <div v-if="packOptions.length" class="pack-select">
          <label class="field-label">随附墨忆记忆包（不选则不随附）</label>
          <n-select v-model:value="packFile" size="small" clearable :options="packOptions" placeholder="不随附记忆包" />
        </div>

        <!-- 智能推荐（为什么推荐它——家族诚实口径） -->
        <div v-if="recommendation" class="reco">
          <div class="reco-head">
            <n-tag size="tiny" round :bordered="false" type="info">推荐 {{ SOFTWARE_LABELS[recommendation.software] }}</n-tag>
            <n-button size="tiny" quaternary @click="acceptReco">采纳</n-button>
          </div>
          <p v-for="(r, i) in recommendation.reasons" :key="i" class="dim reco-reason">· {{ r }}</p>
        </div>

        <!-- 紧张档 + 重活：派发将被拦截 -->
        <div v-if="quotaBlocked" class="quota-warn">
          <n-tag size="tiny" round :bordered="false" type="warning">余量紧张</n-tag>
          <span class="dim small">当前指令被分类为重活，紧张档已拦截派发。轻活不受限制；如需强制派发请先调整余量档位。</span>
        </div>

        <div class="acts">
          <n-button type="primary" size="small" block :disabled="dispatching || !instruction.trim() || !software" :loading="dispatching" @click="requestDispatch">
            派发
          </n-button>
          <n-button size="small" quaternary :disabled="!instruction.trim()" @click="saveTemplate">存为模板</n-button>
        </div>
        <p v-if="lastResult" class="result" :class="{ ok: lastResult.ok, err: !lastResult.ok }">{{ lastResult.text }}</p>

        <div v-if="templates.length" class="tpl">
          <div class="row">
            <n-select v-model:value="templateId" size="tiny" :options="templateOptions" placeholder="任务模板" class="tpl-select" @update:value="useTemplate(templateId ?? '')" />
            <n-popconfirm @positive-click="removeTemplate">
              <template #trigger><n-button size="tiny" quaternary type="error" :disabled="!templateId">删除</n-button></template>
              <template #default>删除选中的任务模板？此操作不可撤销。</template>
            </n-popconfirm>
          </div>
        </div>

        <div v-if="board.length" class="board">
          <div class="board-head">
            <span class="dim small">最近派发（{{ board.length }} 条记录，展示前 5）</span>
          </div>
          <div v-for="(b, i) in board.slice(0, 5)" :key="i" class="board-row">
            <n-tag size="tiny" round :bordered="false" :type="b.state === 'delivered' ? 'success' : 'error'">{{ b.state === 'delivered' ? '指令就位' : '失败' }}</n-tag>
            <span class="dim small">{{ SOFTWARE_LABELS[b.software] ?? b.software }} · {{ b.project }}</span>
            <span class="dim small time">{{ timeText(b.time) }}</span>
          </div>
        </div>
      </template>
    </div>
    <n-modal v-model:show="dispatchConfirm" preset="card" title="确认派发" style="width: 420px">
      <p>目标：<b>{{ software ? SOFTWARE_LABELS[software] : '' }}</b></p>
      <p>项目：{{ project || '（未填项目）' }}</p>
      <p>方式：写入剪贴板并尝试调起应用；你需要粘贴发送，墨枢不会声称目标已执行。</p>
      <p>指令：{{ instruction.slice(0, 120) }}{{ instruction.length > 120 ? '…' : '' }}</p>
      <p v-if="packFile">随附记忆包：{{ packFile.split(/[\\/]/).pop() }}</p>
      <div class="acts"><n-button size="small" @click="dispatchConfirm = false">取消</n-button><n-button size="small" type="primary" :loading="dispatching" @click="doDispatch">确认派发</n-button></div>
    </n-modal>
    <n-modal v-model:show="templateModal" preset="card" title="保存任务模板" style="width: 360px">
      <n-input v-model:value="templateName" placeholder="模板名称" />
      <div class="acts"><n-button size="small" @click="templateModal = false">取消</n-button><n-button size="small" type="primary" :disabled="!templateName.trim()" @click="confirmSaveTemplate">保存</n-button></div>
    </n-modal>
  </section>
</template>

<style scoped>
.pane { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--card-radius); box-shadow: var(--panel-shadow); }
.pane-head { display: flex; align-items: center; justify-content: space-between; padding: 16px 18px 11px; }
.pane-head h3 { font-size: 15px; margin: 0; color: var(--ink); }
.pane-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 0 16px 16px; display: flex; flex-direction: column; gap: 10px; }
.field-label { font-size: 11px; color: var(--muted); display: block; margin-bottom: 4px; }
.row { display: flex; gap: 8px; }
.pane-scroll > .row { flex-direction: column; }
.row-item { flex: 1; min-width: 0; }
.pack-select { align-self: stretch; }
.pack-note { align-self: flex-start; }
.reco { border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; background: var(--primary-weak); }
.reco-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.reco-reason { margin: 0; font-size: 11px; line-height: 1.5; }
.acts { display: flex; gap: 8px; }
.quota-warn { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--warning-weak, rgba(0,0,0,0.04)); }
.result { margin: 0; font-size: 12px; }
.result.ok { color: var(--success); }
.result.err { color: var(--danger); }
.tpl { border-top: 1px dashed var(--line); padding-top: 8px; }
.tpl-select { flex: 1; }
.board { border-top: 1px dashed var(--line); padding-top: 8px; }
.board-row { display: flex; align-items: center; gap: 6px; padding: 3px 0; }
.time { margin-left: auto; }
.small { font-size: 11px; }
.empty { margin-top: 60px; }
</style>
