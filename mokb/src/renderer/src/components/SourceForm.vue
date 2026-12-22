<script setup lang="ts">
// 添加/编辑源弹窗（V19 第四轮真机反馈）：左侧竖向 tab 便签 + 固定高度内容区滚动 +
// 系统选路径弹窗（dialog.showOpenDialog）+ 行内添加格式（Electron 无 window.prompt）+
// 修复 n-popconfirm 二次确认 + 保存即关弹窗（首扫后台，通知中心回看结果）。
// 编辑语义：路径建源后锁定；可改名称/忽略规则/分片配置/启停。
import { ref, computed, onMounted } from 'vue';
import { NModal, NForm, NFormItem, NInput, NInputNumber, NInputGroup, NSelect, NTag, NButton, NCheckbox, NPopconfirm } from 'naive-ui';
import { mokbApi, type KbSourceView } from '../api.ts';
import { sources, chunking, feedback, refreshSettings, refreshOps, notifyDataChanged, scanningSourcePrefixes } from '../state.ts';

const props = defineProps<{ editing: KbSourceView | null }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const activeTab = ref<'base' | 'ignore' | 'ext' | 'chunk'>('base');
const name = ref('');
const type = ref<'dir' | 'file'>('dir');
const root = ref('');
const ignoreRows = ref<string[]>([]);
const exts = ref<string[]>([]);
const newExt = ref('');
const maxChunkChars = ref<number | null>(null);
const overlapChars = ref<number | null>(null);
const minChunkChars = ref<number | null>(null);
const headingLevel = ref<number | null>(null);
const scanNow = ref(true);
const saving = ref(false);
const error = ref('');

const isEdit = computed(() => !!props.editing);

onMounted(() => {
  const s = props.editing;
  name.value = s?.name ?? '';
  type.value = s?.type ?? 'dir';
  root.value = s?.root ?? '';
  ignoreRows.value = s?.ignores?.length ? [...s.ignores] : ['.git', 'node_modules', 'out', 'dist'];
  exts.value = [...(s?.chunking?.extensions ?? chunking.value.extensions)];
  maxChunkChars.value = s?.chunking?.maxChunkChars ?? chunking.value.maxChunkChars;
  overlapChars.value = s?.chunking?.overlapChars ?? chunking.value.overlapChars;
  minChunkChars.value = s?.chunking?.minChunkChars ?? chunking.value.minChunkChars;
  headingLevel.value = s?.chunking?.headingLevel ?? chunking.value.headingLevel;
});

const tabs = computed(() => {
  const list: Array<{ key: 'base' | 'ignore' | 'ext' | 'chunk'; label: string }> = [
    { key: 'base', label: '基础信息' },
  ];
  if (type.value === 'dir') list.push({ key: 'ignore', label: '忽略规则' });
  list.push({ key: 'ext', label: '入片格式' }, { key: 'chunk', label: '分片参数' });
  return list;
});

function addRule(): void {
  ignoreRows.value.push('');
}
function delRule(idx: number): void {
  ignoreRows.value.splice(idx, 1);
}

/** 行内添加格式（Electron 渲染层没有 window.prompt——之前用它导致添加无效果）。 */
function addExt(): void {
  const t = newExt.value.trim().toLowerCase();
  if (!t) return;
  const ext = t.startsWith('.') ? t : `.${t}`;
  if (/^\.[a-z0-9]+$/.test(ext) && !exts.value.includes(ext)) exts.value.push(ext);
  newExt.value = '';
}
function delExt(ext: string): void {
  if (ext === '.md') return; // md 恒启用
  exts.value = exts.value.filter(e => e !== ext);
}

/** 系统选路径弹窗（目录/单文件按类型联动；嵌入 HTTP 形态返回空 → 手输兜底）。 */
async function pickRoot(): Promise<void> {
  const r = await mokbApi.pickPath(type.value);
  if (r.path) {
    root.value = r.path;
    if (!name.value.trim()) name.value = r.path.split(/[\\/]/).pop() ?? '';
  }
}

/** 全量重建：清空该源已入库数据 → 立即重扫（修复用，popconfirm 二次确认）。 */
async function rebuild(): Promise<void> {
  if (!props.editing) return;
  saving.value = true;
  error.value = '';
  try {
    const r = await mokbApi.scan([props.editing.prefix], 'full');
    if (r.aborted) {
      // 被停止的扫描不算结论（S-20）：全量重建半途停止时如实反馈
      await feedback('全量重建已停止', `${props.editing.name}：已重扫入库 ${r.docs} 文档（部分完成）——再次「修复」或增量扫描可补齐`, { warn: true });
    } else {
      await feedback('全量重建完成', `${props.editing.name}：清空后重扫 ${r.docs} 文档 / ${r.chunks} 分片`, { system: true, warn: r.perSource?.some(s => !!s.error) });
    }
    await refreshOps();
    notifyDataChanged();
    emit('close');
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}

async function save(): Promise<void> {
  if (!name.value.trim() || !root.value.trim()) {
    error.value = '源名称与路径必填。';
    activeTab.value = 'base';
    return;
  }
  // 前缀唯一性：新增源与既有追加源同名会混写 doc_path——建源时拦下
  if (!props.editing && sources.value.some(s => s.prefix !== '' && s.prefix === name.value.trim())) {
    error.value = `已存在名为「${name.value.trim()}」的源——源名是数据归属前缀，必须唯一。`;
    return;
  }
  saving.value = true;
  error.value = '';
  try {
    const entry: KbSourceView = {
      name: name.value.trim(),
      root: root.value.trim(),
      type: type.value,
      ignores: type.value === 'dir' ? ignoreRows.value.map(v => v.trim()).filter(Boolean) : [],
      enabled: props.editing?.enabled ?? true,
      // prefix 建源时定死（编辑保持原 prefix；新增=名称，服务端归一化兜底）
      prefix: props.editing?.prefix ?? name.value.trim(),
      chunking: {
        extensions: exts.value,
        maxChunkChars: maxChunkChars.value ?? 2000,
        overlapChars: overlapChars.value ?? 200,
        minChunkChars: minChunkChars.value ?? 100,
        headingLevel: headingLevel.value ?? 6,
      },
    };
    const next = props.editing
      ? sources.value.map(s => s.prefix === props.editing!.prefix ? entry : s)
      : [...sources.value, entry];
    const saved = await mokbApi.settingsSet({ sources: next });
    sources.value = saved.sources;
    // 保存即关弹窗——保存按钮的 loading 只覆盖配置写入，扫描/刷新全部后台
    emit('close');
    if (!props.editing && scanNow.value) {
      const pfx = entry.prefix;
      scanningSourcePrefixes.value = [...scanningSourcePrefixes.value, pfx];
      void (async () => {
        try {
          const r = await mokbApi.scan([pfx]); // 首扫只扫新源（per-source）
          if (r.aborted) {
            await feedback(`源「${entry.name}」扫描已停止`, `已入库 ${r.docs} 文档（部分完成）——结果不作为完整结论，可增量扫描继续`, { warn: true });
          } else {
            await feedback(`源「${entry.name}」扫描完成`, `入库 ${r.docs} 文档 / ${r.chunks} 分片（事件 ${r.events} 条）——检索/图谱/时间线已可用`, { system: true });
          }
        } catch (e) {
          await feedback(`源「${entry.name}」扫描失败`, (e as Error).message, { warn: true });
        } finally {
          scanningSourcePrefixes.value = scanningSourcePrefixes.value.filter(p => p !== pfx);
          await refreshOps();
          notifyDataChanged();
        }
      })();
    } else {
      void feedback(`源「${entry.name}」配置已保存`, '下一轮扫描即用新配置；需要应用新分片策略时可执行全量扫描', { system: false });
      void Promise.all([refreshSettings(), refreshOps()]);
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <n-modal :show="true" preset="card" :style="{ width: '760px' }" :title="isEdit ? `编辑源「${editing!.name}」` : '添加数据源'"
    @update:show="(v: boolean) => { if (!v) emit('close'); }">
    <div class="sf-body">
      <aside class="sf-tabs">
        <div v-for="t in tabs" :key="t.key" class="sf-tab" :class="{ active: activeTab === t.key }" @click="activeTab = t.key">{{ t.label }}</div>
      </aside>
      <div class="sf-pane">
        <p v-if="error" class="error">{{ error }}</p>

        <template v-if="activeTab === 'base'">
          <p class="mono dim">首启无源时这就是第一步——保存后自动增量扫描入库</p>
          <n-form label-placement="top" size="small">
            <div class="fld-row">
              <n-form-item label="源名称" class="grow">
                <n-input v-model:value="name" placeholder="如：家族文档库" />
              </n-form-item>
              <n-form-item label="类型" style="width: 150px">
                <n-select v-model:value="type" :disabled="isEdit" :options="[{ label: '目录', value: 'dir' }, { label: '单文件', value: 'file' }]" />
              </n-form-item>
            </div>
            <n-form-item label="路径（目录或单个可读文本文件）">
              <n-input-group>
                <n-input v-model:value="root" :readonly="isEdit" :placeholder="isEdit ? '' : '点「选择」或直接粘贴路径'"
                  :title="isEdit ? '路径建源后锁定——换目录请删除重建（可保留数据）' : ''" />
                <n-button type="primary" ghost :disabled="isEdit" @click="pickRoot">选择</n-button>
              </n-input-group>
            </n-form-item>
          </n-form>
          <div class="fld-tip">
            目录源：递归扫描目录下全部可读文本；单文件源：只入库这一个文件。点「选择」调系统弹窗选目录/文件。
          </div>
        </template>

        <template v-else-if="activeTab === 'ignore'">
          <n-form label-placement="top" size="small">
            <n-form-item label="忽略规则（一行一条：目录名或相对路径前缀）">
              <div class="rule-rows">
                <div v-for="(r, idx) in ignoreRows" :key="idx" class="rule-row">
                  <n-input v-model:value="ignoreRows[idx]" size="small" placeholder="目录名或相对路径前缀" />
                  <n-button size="tiny" quaternary type="error" @click="delRule(idx)">×</n-button>
                </div>
                <n-button size="tiny" dashed @click="addRule">＋ 添加规则</n-button>
              </div>
            </n-form-item>
          </n-form>
          <div class="fld-tip">命中的目录与子树整段跳过，不读文件——.git、node_modules 这类默认已带。</div>
        </template>

        <template v-else-if="activeTab === 'ext'">
          <n-form label-placement="top" size="small">
            <n-form-item label="入片格式（点 × 移除；.md 恒启用）">
              <div class="ext-block">
                <div class="ext-chips">
                  <n-tag v-for="ext in exts" :key="ext" size="small" round :closable="ext !== '.md'" type="info" @close="delExt(ext)">{{ ext }}</n-tag>
                </div>
                <n-input-group class="ext-add-row">
                  <n-input v-model:value="newExt" size="small" placeholder="输入扩展名如 .csv，回车添加" @keyup.enter="addExt" />
                  <n-button size="small" @click="addExt">添加</n-button>
                </n-input-group>
              </div>
            </n-form-item>
          </n-form>
          <div class="fld-tip">exe、图片等二进制格式加了也不会入片（只有可读文本能确定性切分）；白名单外的扩展名扫描时直接跳过。默认 .md/.txt 最常用——知识库以 markdown 为主，主流 RAG 方案也是按格式分发切分器。</div>
        </template>

        <template v-else>
          <div class="strategy-grid">
            <span class="f">.md</span><span class="d">标题结构切分（代码围栏内不切）——「md 标题级别」仅对它生效</span>
            <span class="f">代码</span><span class="d">代码块切分（顶层函数/类定义边界）</span>
            <span class="f">.json/.yaml</span><span class="d">结构节点切分（顶层 key 一片）</span>
            <span class="f">.txt/其他</span><span class="d">段落切分 + 超长按字符降级</span>
          </div>
          <n-form label-placement="top" size="small" style="margin-top: 8px">
            <div class="fld-row">
              <n-form-item label="最大片长（字符）" class="grow">
                <n-input-number v-model:value="maxChunkChars" :min="200" style="width: 100%" />
              </n-form-item>
              <n-form-item label="重叠长度（字符）" class="grow">
                <n-input-number v-model:value="overlapChars" :min="0" style="width: 100%" />
              </n-form-item>
              <n-form-item label="最小片长（并入阈值）" class="grow">
                <n-input-number v-model:value="minChunkChars" :min="0" style="width: 100%" />
              </n-form-item>
            </div>
            <div class="fld-row">
              <n-form-item label="md 标题级别（1-6）" style="width: 180px">
                <n-input-number v-model:value="headingLevel" :min="1" :max="6" style="width: 100%" />
              </n-form-item>
              <n-form-item label="分片策略" class="grow">
                <n-select disabled :value="'rule'" :options="[{ label: '规则切分（默认 · 推荐 · 确定性可回溯）', value: 'rule' }, { label: 'agent 辅助边界建议（后续版本 · 墨坊 CLI 通道）', value: 'agent' }]" />
              </n-form-item>
            </div>
          </n-form>
          <div class="fld-tip">
            <b>语义完整性三重保障</b>：① 切分沿结构边界下刀；② 相邻片有重叠，边界语义至少在一片中完整；③ 每片带原文起止行号，随时回溯全文。
          </div>
        </template>
      </div>
    </div>

    <template #footer>
      <div class="sf-foot">
        <n-checkbox v-if="!isEdit" v-model:checked="scanNow">保存后立即增量扫描（后台进行）</n-checkbox>
        <n-popconfirm v-if="isEdit" @positive-click="rebuild">
          <template #trigger>
            <span class="repair-link" title="清空该源已入库数据后重扫——仅修复用">修复：全量重建此源（清数据重扫）</span>
          </template>
          确认清空源「{{ editing!.name }}」全部已入库数据并立即重扫？不可恢复。
        </n-popconfirm>
        <span class="spacer" />
        <n-button quaternary @click="emit('close')">取消</n-button>
        <n-button type="primary" :loading="saving" @click="save">保存</n-button>
      </div>
    </template>
  </n-modal>
</template>

<style>
.sf-body { display: flex; gap: 16px; height: 480px; }
.sf-body .sf-tabs { width: 112px; flex-shrink: 0; border-right: 1px solid var(--line); padding-right: 12px; display: flex; flex-direction: column; gap: 5px; }
.sf-body .sf-tab { padding: 8px 12px; border-radius: 10px; font-size: 13px; font-weight: 500; color: var(--ink2); cursor: pointer; user-select: none; transition: background .12s, color .12s; }
.sf-body .sf-tab:hover { background: var(--panel2); }
.sf-body .sf-tab.active { background: var(--primary-weak); color: var(--primary); font-weight: 650; }
.sf-body .sf-pane { flex: 1; min-width: 0; overflow-y: auto; padding-right: 6px; }
.sf-body .dim { color: var(--muted); font-size: 11px; line-height: 1.65; }
.sf-body .error { color: var(--danger); font-size: 12px; margin: 0 0 8px; }
.sf-body .fld-row { display: flex; gap: 12px; }
.sf-body .fld-row .grow { flex: 1; min-width: 0; }
.sf-body .fld-tip { background: var(--panel2); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; font-size: 11px; color: var(--muted); line-height: 1.75; margin-top: 12px; }
.sf-body .rule-rows { display: flex; flex-direction: column; gap: 7px; width: 100%; }
.sf-body .rule-row { display: flex; gap: 7px; align-items: center; }
.sf-body .rule-row .n-input { flex: 1; }
.sf-body .ext-block { width: 100%; }
.sf-body .ext-chips { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; margin-bottom: 10px; }
.sf-body .ext-add-row { width: 240px; }
.sf-body .strategy-grid { display: grid; grid-template-columns: 104px 1fr; gap: 6px 12px; font-size: 11px; background: var(--panel2); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; }
.sf-body .strategy-grid .f { font-family: Consolas, monospace; font-weight: 600; color: var(--primary); }
.sf-body .strategy-grid .d { color: var(--muted); line-height: 1.7; }
.sf-body .mono { font-family: Consolas, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }
.sf-foot { display: flex; align-items: center; gap: 10px; }
.sf-foot .spacer { flex: 1; }
.sf-foot .repair-link { color: #9a5b00; font-size: 11px; font-weight: 600; cursor: pointer; text-decoration: underline; }
html.dark .sf-foot .repair-link { color: #d9a441; }
</style>
