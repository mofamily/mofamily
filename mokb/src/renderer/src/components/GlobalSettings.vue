<script setup lang="ts">
// 全局设置抽屉（V19 + Naive UI）：n-drawer + n-form——全局分片默认参数（各源可覆盖）+ 系统通知开关。
// 配置入库 kb.db settings 表；保存即生效（下一轮扫描用新参数）。
// agent 标注（2026-12-08 用户定案）：无手拨开关——实时探测墨坊在线状态（状态卡 10s 轮询），
// 扫描收尾墨坊在线即自动增强标注、离线跳过留痕。
import { ref, onMounted, onUnmounted } from 'vue';
import { NDrawer, NDrawerContent, NForm, NFormItem, NSwitch, NInputNumber, NInput, NButton } from 'naive-ui';
import { mokbApi, type ManagedRepoStatusView } from '../api.ts';
import { chunking, notifyEnabled, mofangStatus, feedback, refreshSettings, refreshMofangStatus, refreshOps } from '../state.ts';

const emit = defineEmits<{ (e: 'close'): void }>();
const saving = ref(false);
const error = ref('');
// V21：受管目录（墨库自己管的落库目录——只有这些目录才建仓与版本提交）
const managedDirs = ref<string[]>([]);
const managedStatus = ref<Record<string, ManagedRepoStatusView>>({});
const newManagedDir = ref('');
const committing = ref('');
let statusTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  void refreshSettings();
  void refreshMofangStatus();
  void loadManaged();
  statusTimer = setInterval(() => { void refreshMofangStatus(); }, 10_000);
});
onUnmounted(() => { if (statusTimer) clearInterval(statusTimer); });

async function loadManaged(): Promise<void> {
  try {
    const r = await mokbApi.managedDirs();
    managedDirs.value = r.managedDirs ?? [];
    for (const dir of managedDirs.value) {
      const s = await mokbApi.managedRepoStatus(dir) as ManagedRepoStatusView;
      managedStatus.value = { ...managedStatus.value, [dir]: s };
    }
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function addManaged(): Promise<void> {
  const dir = newManagedDir.value.trim();
  if (!dir) return;
  try {
    const r = await mokbApi.managedDirsSet([...managedDirs.value, dir]);
    managedDirs.value = r.managedDirs ?? [];
    newManagedDir.value = '';
    await loadManaged();
    await feedback('已加入受管目录', dir, { system: false });
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function removeManaged(dir: string): Promise<void> {
  try {
    const r = await mokbApi.managedDirsSet(managedDirs.value.filter(d => d !== dir));
    managedDirs.value = r.managedDirs ?? [];
    await loadManaged();
    await feedback('已移出受管目录', `${dir}（目录内容与 git 仓库保持原样，墨库不再为其提交版本）`, { system: false });
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function commitNow(dir: string): Promise<void> {
  committing.value = dir;
  try {
    const r = await mokbApi.managedRepoCommit(dir);
    await feedback(r.ok ? (r.sha ? `已提交 ${r.short}` : '无内容变更') : '提交失败', r.ok ? (r.reason ?? `${r.committed} 个文件`) : (r.reason ?? '未知'), { system: false, warn: !r.ok });
    await loadManaged();
    await refreshOps();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    committing.value = '';
  }
}

function statusText(dir: string): string {
  const s = managedStatus.value[dir];
  if (!s) return '状态未知';
  if (!s.isRepo) return '尚未建仓（下次入库批次自动初始化）';
  if (s.dirty) return `有 ${s.pending.length} 处未提交变更`;
  return s.lastCommit ? `最近版本 ${s.lastCommit.short} · ${s.lastCommit.subject}` : '已建仓，暂无提交';
}

async function save(): Promise<void> {
  saving.value = true;
  error.value = '';
  try {
    const saved = await mokbApi.settingsSet({ chunking: chunking.value, notifyEnabled: notifyEnabled.value });
    chunking.value = saved.chunking;
    notifyEnabled.value = saved.notifyEnabled;
    await feedback('全局设置已保存', '下一轮扫描即用新分片参数；需要应用新分片策略时可执行全量扫描', { system: false });
    await refreshOps();
    emit('close');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <n-drawer class="mokb-side-drawer gs-drawer" :show="true" :width="430" placement="right" @update:show="(v: boolean) => { if (!v) emit('close'); }">
    <n-drawer-content title="全局设置" closable>
      <p class="mono dim">配置入库 kb.db（随库备份）；各数据源可在源编辑里覆盖这些默认值</p>
      <p v-if="error" class="error">{{ error }}</p>
      <n-form label-placement="top" size="small">
        <n-form-item label="通知">
          <div class="check-row">
            <n-switch v-model:value="notifyEnabled" size="small" />
            <span class="check-text">扫描/检索完成弹系统通知（页内提示恒开）</span>
          </div>
        </n-form-item>
        <n-form-item label="agent 标注（墨坊驱动，实时状态）">
          <div class="check-col">
            <div class="check-row">
              <span class="status-dot" :class="mofangStatus?.online ? 'on' : 'off'" />
              <span class="check-text">{{ mofangStatus ? (mofangStatus.online ? '墨坊在线 — agent 标注启用' : '墨坊离线 — agent 标注停用') : '探测中…' }}</span>
            </div>
            <span class="check-sub">无手拨开关：扫描收尾自动检测墨坊——在线时对有变更的文档（最多 10 篇）调用家族统一模型通道（墨坊 /family/chat）生成一行摘要与关键词，写入扫描流水；离线时跳过并如实留痕，墨坊恢复在线后的下一轮扫描自动恢复标注。切分仍由确定性分片器完成，agent 只做标注不做切分。<template v-if="mofangStatus && !mofangStatus.online">（{{ mofangStatus.detail }}）</template></span>
          </div>
        </n-form-item>
        <n-form-item label="受管目录与版本">
          <div class="check-col">
            <span class="check-sub">受管目录 = 墨库自己管的落库目录（外部文件复制进来后索引）。只有受管目录会被墨库 git init，并在每次入库批次结束时提交一个版本（批次一提交）；其它目录一律只读，墨库不写入、不建仓、不提交。</span>
            <div v-for="d in managedDirs" :key="d" class="managed-row">
              <span class="managed-dir mono">{{ d }}</span>
              <span class="status-dot" :class="managedStatus[d]?.isRepo && !managedStatus[d]?.dirty ? 'on' : 'off'" />
              <span class="check-text grow">{{ statusText(d) }}</span>
              <n-button size="tiny" secondary :loading="committing === d" @click="commitNow(d)">提交版本</n-button>
              <n-button size="tiny" quaternary @click="removeManaged(d)">移除</n-button>
            </div>
            <div class="fld-row">
              <n-input v-model:value="newManagedDir" placeholder="受管目录绝对路径" class="grow" @keyup.enter="addManaged" />
              <n-button size="small" secondary @click="addManaged">加入受管</n-button>
            </div>
          </div>
        </n-form-item>
        <n-form-item label="全局分片默认（切分器随格式自动匹配）">
          <div class="fld-row">
            <n-form-item label="最大片长（字符）" class="grow">
              <n-input-number v-model:value="chunking.maxChunkChars" :min="200" style="width: 100%" />
            </n-form-item>
            <n-form-item label="重叠长度（字符）" class="grow">
              <n-input-number v-model:value="chunking.overlapChars" :min="0" style="width: 100%" />
            </n-form-item>
            <n-form-item label="最小片长" class="grow">
              <n-input-number v-model:value="chunking.minChunkChars" :min="0" style="width: 100%" />
            </n-form-item>
          </div>
        </n-form-item>
        <div class="fld-row">
          <n-form-item label="md 标题级别（1-6）" style="width: 170px">
            <n-input-number v-model:value="chunking.headingLevel" :min="1" :max="6" style="width: 100%" />
          </n-form-item>
          <n-form-item label="入片格式（全局默认）" class="grow">
            <p class="mono dim">{{ chunking.extensions.join(' / ') }}</p>
          </n-form-item>
        </div>
      </n-form>
      <template #footer>
        <n-button type="primary" :loading="saving" @click="save">保存</n-button>
        <n-button quaternary @click="emit('close')">取消</n-button>
      </template>
    </n-drawer-content>
  </n-drawer>
</template>

<style>
.gs-drawer .dim { color: var(--muted); font-size: 11px; line-height: 1.7; }
.gs-drawer .error { color: var(--danger); font-size: 12px; margin: 8px 0; }
.gs-drawer .check-row { display: flex; align-items: center; gap: 10px; }
.gs-drawer .status-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.gs-drawer .status-dot.on { background: #18a058; box-shadow: 0 0 5px rgba(24, 160, 88, 0.55); }
.gs-drawer .status-dot.off { background: transparent; border: 1.5px solid var(--muted); }
.gs-drawer .check-col { display: flex; flex-direction: column; gap: 6px; width: 100%; }
.gs-drawer .check-sub { font-size: 11px; line-height: 1.7; color: var(--muted); }
.gs-drawer .check-text { font-size: 12px; line-height: 1.6; color: var(--ink2); }
.gs-drawer .fld-row { display: flex; gap: 12px; width: 100%; }
.gs-drawer .fld-row .grow { flex: 1; min-width: 0; }
.gs-drawer .managed-row { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 0; border-bottom: 1px dashed var(--line); }
.gs-drawer .managed-row .grow { flex: 1; min-width: 0; }
.gs-drawer .managed-dir { flex: 0 1 auto; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gs-drawer .mono { font-family: Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
</style>
