<script setup lang="ts">
// 设置页（T2.4）：清理保留天数（30~720，默认 180）+ 墨桥钩子开关回显 + 数据位置。
// 墨桥开关是墨桥的设置，墨镜只读不写（跨产品只读不写纪律）——要改去墨桥面板。

import { ref, onMounted } from 'vue';
import { NButton, NTag, NInputNumber, NModal } from 'naive-ui';
import { molensApi, fmtTime, type SettingsView, type BridgeLedgerView, type CleanupView, type CleanupPreviewView } from '../api.ts';

const settings = ref<SettingsView | null>(null);
const bridge = ref<BridgeLedgerView | null>(null);
const retention = ref<number>(180);
const saving = ref(false);
const cleaning = ref(false);
const note = ref('');
const error = ref('');
const stats = ref<{ dataDir: string; inboundDir: string; events: number } | null>(null);
const preview = ref<CleanupPreviewView | null>(null);
const previewing = ref(false);
const saveBeforeCleanup = ref(false);

async function load(): Promise<void> {
  error.value = '';
  try {
    const [s, b, st] = await Promise.all([molensApi.settingsGet(), molensApi.bridgeLedger(), molensApi.stats()]);
    settings.value = s;
    retention.value = s.retentionDays;
    bridge.value = b;
    stats.value = { dataDir: st.dataDir, inboundDir: st.inboundDir, events: st.events };
  } catch (e) {
    error.value = (e as Error).message;
  }
}

async function save(): Promise<void> {
  saving.value = true;
  note.value = '';
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ retentionDays: retention.value });
    retention.value = saved.retentionDays;
    note.value = `已保存：后续清理保留 ${saved.retentionDays} 天；尚未删除任何数据`;
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    saving.value = false;
  }
}

async function requestCleanup(saveFirst: boolean): Promise<void> {
  saveBeforeCleanup.value = saveFirst;
  previewing.value = true;
  error.value = '';
  preview.value = null;
  try {
    preview.value = await molensApi.cleanupPreview(saveFirst ? retention.value : undefined);
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    previewing.value = false;
  }
}

async function confirmCleanup(): Promise<void> {
  if (!preview.value) return;
  cleaning.value = true;
  error.value = '';
  try {
    if (saveBeforeCleanup.value) await molensApi.settingsSave({ retentionDays: preview.value.retentionDays });
    const result: CleanupView = await molensApi.cleanup();
    if (!result.ok) {
      error.value = `清理失败：${result.error ?? '未知'}`;
      return;
    }
    const files = result.removedFiles?.length ?? 0;
    const skipped = result.skippedFiles?.length ?? 0;
    note.value = `清理完成：删除 ${result.removedEvents ?? 0} 条明细、${files} 个已消费缓冲文件${skipped ? `（${skipped} 个文件被占用跳过，下轮重试）` : ''}`;
    preview.value = null;
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    cleaning.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="settings-view">
    <div class="view-head">
      <h2>设置</h2>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="note" class="ok">{{ note }}</p>

    <h3 class="seg-title">清理策略</h3>
    <div class="setting-row" data-testid="retention-row">
      <span class="setting-label">明细保留天数</span>
      <NInputNumber v-model:value="retention" size="small" style="width: 130px"
        :min="settings?.bounds.min ?? 30" :max="settings?.bounds.max ?? 720" :step="10" />
      <NButton size="small" type="primary" :loading="saving" :disabled="cleaning || previewing" class="save-btn" @click="save">仅保存</NButton>
      <NButton size="small" :loading="previewing" :disabled="saving || cleaning" @click="requestCleanup(true)">保存并清理…</NButton>
      <NButton size="small" :loading="previewing" :disabled="saving || cleaning" @click="requestCleanup(false)">只清理…</NButton>
    </div>
    <p class="note setting-hint">
      默认 {{ settings?.bounds.default ?? 180 }} 天（范围 {{ settings?.bounds.min ?? 30 }} ~ {{ settings?.bounds.max ?? 720 }} 天）。
      清理只删 events 明细；聚合按需重算，无独立留存。已消费的旧缓冲文件超过保留天数自动回收（被数据源占用时跳过，下轮重试）。
      <span v-if="settings?.lastCleanup" class="mono">上次清理：{{ fmtTime(settings.lastCleanup.at) }}（{{ settings.lastCleanup.removedEvents }} 条）</span>
    </p>

    <h3 class="seg-title">数据来源</h3>
    <div class="setting-row">
      <span class="setting-label">墨桥账本钩子</span>
      <NTag v-if="bridge?.found" size="small" :type="bridge.ledgerEnabled ? 'success' : 'warning'" class="bridge-tag">
        {{ bridge.ledgerEnabled ? '已开启（墨桥设置）' : '已在墨桥关闭' }}
      </NTag>
      <NTag v-else size="small" :bordered="false" class="bridge-tag">未检测到墨桥（未安装或未运行）</NTag>
      <span class="note mono bridge-path">{{ bridge?.path }}</span>
    </div>
    <p class="note setting-hint">开关在墨桥设置面板里改（墨镜跨产品只读，不代写）。关闭后墨桥不再落盘新调用，已落账的历史不受影响。</p>

    <h3 class="seg-title">数据位置</h3>
    <p class="note mono">{{ stats?.dataDir }}（ledger.db 共 {{ stats?.events ?? 0 }} 条）</p>
    <p class="note mono">{{ stats?.inboundDir }}</p>
  </div>

  <NModal :show="Boolean(preview)" preset="card" title="确认清理数据" style="width: 520px; max-width: calc(100vw - 32px)"
    @update:show="show => { if (!show) preview = null; }">
    <template #header-extra>
      <NTag type="warning" size="small">不可撤销</NTag>
    </template>
    <p>将按保留 <strong>{{ preview?.retentionDays }}</strong> 天执行：</p>
    <ul>
      <li>删除超过保留期的明细：<strong>{{ preview?.removedEvents ?? 0 }}</strong> 条</li>
      <li>删除已消费且超过保留期（{{ preview?.retentionDays }} 天）的缓冲文件：<strong>{{ preview?.removedFiles.length ?? 0 }}</strong> 个</li>
    </ul>
    <p class="note">聚合数据无需删除，会按剩余明细重新计算；未消费到底的文件不会删除。</p>
    <details v-if="preview?.removedFiles.length">
      <summary class="note">查看待删除文件</summary>
      <div class="file-list">{{ preview.removedFiles.join('\n') }}</div>
    </details>
    <template #footer>
      <div class="dialog-actions">
        <NButton :disabled="cleaning" @click="preview = null">取消</NButton>
        <NButton type="error" :loading="cleaning" @click="confirmCleanup">确认删除</NButton>
      </div>
    </template>
  </NModal>
</template>

<style>
.settings-view .setting-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.settings-view .setting-label { font-size: 13px; color: var(--text-secondary); min-width: 110px; }
.settings-view .setting-hint { margin: 6px 0 0; font-size: 12px; max-width: 720px; }
.settings-view .save-btn { margin-left: 8px; }
.settings-view .bridge-path { font-size: 11px; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.file-list { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 180px; overflow: auto; margin-top: 8px; font-family: Consolas, monospace; font-size: 11px; color: var(--text-secondary); }
</style>
