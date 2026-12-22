<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { NButton, NSelect, NInput, NTag, NEmpty, NPopconfirm, NModal, NSpin } from 'naive-ui';
import { mohubApi, SOFTWARE_LABELS, timeText, type MemoryEntry, type SkillPack } from '../api.ts';

const props = defineProps<{ initialTab?: 'memory' | 'skills' }>();
const software = ref('workbuddy');
const tab = ref<'memory' | 'skills'>(props.initialTab ?? 'memory');
const memories = ref<MemoryEntry[]>([]);
const skills = ref<SkillPack[]>([]);
const expandedMemory = ref<string | null>(null);
const expandedSkill = ref<string | null>(null);
const memoryLoading = ref(true);
const skillsLoading = ref(true);
const memoryError = ref('');
const skillsError = ref('');
const installOpen = ref(false);
const sourceDir = ref('');
const skillId = ref('');
const saving = ref(false);
const saveError = ref('');
const options = [
  { label: 'WorkBuddy', value: 'workbuddy' },
  { label: '墨坊', value: 'mofang' },
  { label: 'Qoder', value: 'qoder' },
];

const supported = computed(() => software.value !== 'qoder');
const softwareLabel = computed(() => SOFTWARE_LABELS[software.value] ?? software.value);
const memoryCountLabel = computed(() => memoryLoading.value ? '读取中…' : `${memories.value.length} 条记忆`);
const skillCountLabel = computed(() => skillsLoading.value ? '读取中…' : `${skills.value.length} 个技能`);

async function loadMemories(): Promise<void> {
  memoryLoading.value = true;
  memoryError.value = '';
  memories.value = [];
  expandedMemory.value = null;
  if (!supported.value) { memoryLoading.value = false; return; }
  try {
    memories.value = await mohubApi.memoryRead(software.value);
  } catch (e) {
    memoryError.value = (e as Error).message;
    console.error(`[mohub] ${softwareLabel.value} 记忆读取失败：`, e);
  } finally { memoryLoading.value = false; }
}

async function loadSkills(): Promise<void> {
  skillsLoading.value = true;
  skillsError.value = '';
  skills.value = [];
  expandedSkill.value = null;
  if (!supported.value) { skillsLoading.value = false; return; }
  try {
    skills.value = await mohubApi.skillsList(software.value);
  } catch (e) {
    skillsError.value = (e as Error).message;
    console.error(`[mohub] ${softwareLabel.value} 技能读取失败：`, e);
  } finally { skillsLoading.value = false; }
}

function load(): void {
  void loadMemories();
  void loadSkills();
}

function projectLabel(project: string): string {
  return project.split(/[\\/]/).filter(Boolean).pop() || project;
}

function summaryOf(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > 110 ? `${compact.slice(0, 110)}…` : compact;
}

function openInstall(): void {
  sourceDir.value = '';
  skillId.value = '';
  saveError.value = '';
  installOpen.value = true;
}

async function install(): Promise<void> {
  if (!sourceDir.value.trim() || !skillId.value.trim()) return;
  saving.value = true;
  saveError.value = '';
  try {
    const result = await mohubApi.skillsInstall(software.value, {
      id: skillId.value.trim(), name: skillId.value.trim(), description: '', version: '0.0.0',
      targets: [software.value], sourceDir: sourceDir.value.trim(), checksum: '', owner: 'mohub',
      updated_at: new Date().toISOString(), schema_version: 1,
    }, 'global');
    if (!result.ok) throw new Error(result.error || '安装失败');
    await loadSkills();
    installOpen.value = false;
  } catch (e) {
    saveError.value = (e as Error).message;
    console.error('[mohub] 技能安装失败：', e);
  } finally { saving.value = false; }
}

async function uninstall(pack: SkillPack): Promise<void> {
  saving.value = true;
  skillsError.value = '';
  try {
    const result = await mohubApi.skillsUninstall(software.value, pack, 'global');
    if (!result.ok) throw new Error(result.error || '卸载失败');
    await loadSkills();
  } catch (e) {
    skillsError.value = (e as Error).message;
    console.error('[mohub] 技能卸载失败：', e);
  } finally { saving.value = false; }
}

onMounted(load);
</script>

<template>
  <section class="pane memory-panel">
    <div class="pane-head">
      <div><h3>记忆与技能</h3><p class="subtitle">按软件查看，长内容按需展开</p></div>
      <n-select v-model:value="software" :options="options" size="small" class="source-select" @update:value="load" />
    </div>
    <div class="panel-toolbar">
      <div class="tabs" role="tablist" aria-label="记忆与技能">
        <button type="button" role="tab" :aria-selected="tab === 'memory'" :class="{ active: tab === 'memory' }" @click="tab = 'memory'">记忆 <span>{{ memoryCountLabel }}</span></button>
        <button type="button" role="tab" :aria-selected="tab === 'skills'" :class="{ active: tab === 'skills' }" @click="tab = 'skills'">技能 <span>{{ skillCountLabel }}</span></button>
      </div>
      <n-button v-if="tab === 'skills' && supported" size="tiny" type="primary" :disabled="saving" @click="openInstall">安装技能</n-button>
    </div>
    <div class="list-scroll">
      <n-empty v-if="!supported" :description="`${softwareLabel} 的记忆与技能读取尚未支持，不展示推测数据`" class="empty" />
      <template v-else-if="tab === 'memory'">
        <p class="hint">只读展示；墨坊记忆写回因缺少安全并发 SQLite 契约暂不开放。</p>
        <p v-if="memoryError" class="error">{{ memoryError }}</p>
        <n-spin v-if="memoryLoading" class="loading" />
        <n-empty v-else-if="!memories.length && !memoryError" description="没有读取到记忆" class="empty" />
        <article v-for="entry in memories" :key="`${entry.software}:${entry.source_path}:${entry.id}`" class="item-card">
          <button type="button" class="item-head" :aria-expanded="expandedMemory === entry.id" @click="expandedMemory = expandedMemory === entry.id ? null : entry.id">
            <span class="item-title"><b>{{ projectLabel(entry.project) }}</b><n-tag size="tiny" :bordered="false">{{ entry.confidence === 'high' ? '高置信' : entry.confidence === 'low' ? '原始记录' : entry.confidence }}</n-tag></span>
            <span class="item-side"><span class="dim">{{ timeText(entry.time) }}</span><span class="chevron">›</span></span>
          </button>
          <p class="summary">{{ summaryOf(entry.content) || '（空内容）' }}</p>
          <div v-if="expandedMemory === entry.id" class="detail">
            <pre>{{ entry.content }}</pre>
            <p class="source-path">来源：{{ entry.source_path }}</p>
          </div>
        </article>
      </template>
      <template v-else>
        <p class="hint">仅安装到 global；外部技能不覆盖，墨枢安装的技能卸载前自动备份。</p>
        <p v-if="skillsError" class="error">{{ skillsError }}</p>
        <n-spin v-if="skillsLoading" class="loading" />
        <n-empty v-else-if="!skills.length && !skillsError" description="没有技能" class="empty" />
        <article v-for="pack in skills" :key="`${pack.owner}:${pack.id}`" class="item-card">
          <div class="skill-head">
            <button type="button" class="item-head skill-toggle" :aria-expanded="expandedSkill === pack.id" @click="expandedSkill = expandedSkill === pack.id ? null : pack.id">
              <span class="item-title"><b>{{ pack.name }}</b><n-tag size="tiny" :bordered="false" :type="pack.owner === 'mohub' ? 'info' : 'default'">{{ pack.owner === 'mohub' ? '墨枢安装' : '外部' }}</n-tag></span>
              <span class="chevron">›</span>
            </button>
            <n-popconfirm v-if="pack.owner === 'mohub'" @positive-click="uninstall(pack)">
              <template #trigger><n-button size="tiny" quaternary type="error" :disabled="saving">卸载</n-button></template>
              <template #default>卸载并备份 {{ pack.id }}？</template>
            </n-popconfirm>
          </div>
          <p v-if="pack.description" class="summary">{{ pack.description }}</p>
          <p v-else class="summary dim">暂无技能描述</p>
          <div v-if="expandedSkill === pack.id" class="detail">
            <p>ID：{{ pack.id }}</p>
            <p>版本：{{ pack.version || '未声明' }}</p>
            <p>适用：{{ pack.targets?.join('、') || softwareLabel }}</p>
            <p>更新：{{ pack.updated_at ? pack.updated_at.replace('T', ' ').slice(0, 19) : '未知' }}</p>
            <p class="source-path">来源：{{ pack.sourceDir || '未记录' }}</p>
          </div>
        </article>
      </template>
    </div>
    <n-modal v-model:show="installOpen" preset="card" title="安装技能" style="width: 460px">
      <div class="install-form">
        <label>技能 ID<n-input v-model:value="skillId" placeholder="例如 my-skill" /></label>
        <label>技能源目录<n-input v-model:value="sourceDir" placeholder="含 SKILL.md 的目录，或墨坊 .md 路径" /></label>
        <p class="hint">目标：{{ softwareLabel }} · global。已有外部技能不会被覆盖。</p>
        <p v-if="saveError" class="error">{{ saveError }}</p>
        <div class="form-actions"><n-button size="small" @click="installOpen = false">取消</n-button><n-button size="small" type="primary" :loading="saving" :disabled="!skillId.trim() || !sourceDir.trim()" @click="install">确认安装</n-button></div>
      </div>
    </n-modal>
  </section>
</template>

<style scoped>
.pane { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; background: var(--panel-glass); border: 1px solid var(--line); border-radius: var(--card-radius); box-shadow: var(--panel-shadow); }
.pane-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px 18px 13px; border-bottom: 1px solid var(--line); flex-shrink: 0; }
.pane-head h3 { font-size: 15px; margin: 0; }
.subtitle { margin: 5px 0 0; font-size: 11px; color: var(--muted); }
.source-select { width: 120px; flex-shrink: 0; }
.panel-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--line); flex-shrink: 0; }
.tabs { display: flex; gap: 4px; }
.tabs button { border: 0; border-radius: 6px; padding: 6px 10px; background: transparent; color: var(--muted); font: inherit; cursor: pointer; }
.tabs button.active { background: var(--panel2); color: var(--primary); font-weight: 600; }
.tabs button span { margin-left: 4px; font-size: 11px; font-weight: 400; }
.list-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 10px 12px 14px; }
.hint { margin: 0 0 10px; font-size: 11px; line-height: 1.6; color: var(--muted); }
.item-card { border: 1px solid var(--line); border-radius: 12px; margin-bottom: 10px; overflow: hidden; background: var(--panel); }
.item-head { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px 4px; border: 0; background: transparent; color: var(--ink); font: inherit; text-align: left; cursor: pointer; }
.item-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.item-title b { font-size: 12px; overflow-wrap: anywhere; }
.item-side { display: flex; align-items: center; gap: 8px; flex-shrink: 0; font-size: 11px; }
.chevron { color: var(--muted); transition: transform .15s ease; }
[aria-expanded="true"] > .item-side > .chevron, [aria-expanded="true"] > .chevron { transform: rotate(90deg); }
.summary { margin: 4px 12px 10px; color: var(--ink2); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.detail { padding: 0 12px 10px; }
.detail pre { max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: 12px; line-height: 1.6; background: var(--panel2); border-radius: 6px; padding: 10px; margin: 0 0 6px; }
.detail p { margin: 3px 0; font-size: 11px; color: var(--muted); }
.source-path { overflow-wrap: anywhere; }
.skill-head { display: flex; align-items: center; gap: 6px; padding-right: 8px; }
.skill-toggle { flex: 1; min-width: 0; }
.install-form { display: flex; flex-direction: column; gap: 14px; }
.install-form label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; }
.form-actions { display: flex; justify-content: flex-end; gap: 8px; }
.error { margin: 0 0 10px; color: var(--danger); font-size: 12px; overflow-wrap: anywhere; }
.empty { margin-top: 48px; }
.loading { display: block; margin: 32px auto; }
.dim { color: var(--muted); }
</style>
