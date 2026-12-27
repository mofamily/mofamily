<script setup lang="ts">
// 设置页（2026-12-24 v1.1）：独立页面内联两列分栏（非抽屉/弹窗），左侧竖向分组，
// 右侧内容区独立滚动；清理策略为红色危险区，另有「关于」页。

import { ref, onMounted, inject } from 'vue';
import { NButton, NInputNumber, NModal, NTag, NRadioGroup, NRadio } from 'naive-ui';
import { molensApi, fmtTime, type SettingsView as SettingsViewData, type BridgeLedgerView, type CleanupView, type CleanupPreviewView } from '../api.ts';
import { useUsageFilter } from '../composables/useUsageFilter.ts';
import SettingsExtras from './SettingsExtras.vue';

const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;
const tab = ref<'sources' | 'pricing' | 'credits' | 'wizard' | 'cleanup' | 'about'>('sources');
const settings = ref<SettingsViewData | null>(null);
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
const acknowledgeDanger = ref(false);

async function load(): Promise<void> {
  error.value = '';
  try {
    const [s, b, st] = await Promise.all([molensApi.settingsGet(), molensApi.bridgeLedger(), molensApi.stats()]);
    settings.value = s;
    f.settings.value = s;
    retention.value = s.retentionDays;
    bridge.value = b;
    stats.value = { dataDir: st.dataDir, inboundDir: st.inboundDir, events: st.events };
  } catch (e) { error.value = (e as Error).message; }
}

async function save(): Promise<void> {
  saving.value = true;
  note.value = '';
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({
      retentionDays: retention.value,
      defaultPricingMode: settings.value?.defaultPricingMode,
      sourceNavLayout: settings.value?.sourceNavLayout,
      priceUnit: settings.value?.priceUnit,
      timePrecision: settings.value?.timePrecision,
      followCurrentTime: settings.value?.followCurrentTime,
      ingestIntervalSec: settings.value?.ingestIntervalSec,
      showLatency: settings.value?.showLatency,
      colorSlots: settings.value?.colorSlots,
      calendarFollowWindow: settings.value?.calendarFollowWindow,
      calendarIntensityMetric: settings.value?.calendarIntensityMetric,
      sourceSort: settings.value?.sourceSort,
      sourceRailWidth: settings.value?.sourceRailWidth,
    });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    retention.value = saved.retentionDays;
    Object.assign(f.settings.value ?? {}, saved);
    note.value = `已保存：后续清理保留 ${saved.retentionDays} 天；尚未删除任何数据`;
    await load();
  } catch (e) { error.value = (e as Error).message; }
  finally { saving.value = false; }
}

async function setPricingMode(mode: 'builtin' | 'missing'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ defaultPricingMode: mode });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    note.value = mode === 'builtin' ? '已切换为「内置默认价目优先」，未命中仍显示缺价目' : '已切换为「不套用默认价目」，严格按缺价目显示';
  } catch (e) { error.value = (e as Error).message; }
}

async function setNavLayout(layout: 'left' | 'top'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ sourceNavLayout: layout });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    f.sourceNavLayout.value = layout;
    note.value = `来源导航已切换为「${layout === 'left' ? '左侧' : '顶部'}」`;
  } catch (e) { error.value = (e as Error).message; }
}

async function requestCleanup(saveFirst: boolean): Promise<void> {
  saveBeforeCleanup.value = saveFirst;
  acknowledgeDanger.value = false;
  previewing.value = true;
  error.value = '';
  preview.value = null;
  try { preview.value = await molensApi.cleanupPreview(saveFirst ? retention.value : undefined); }
  catch (e) { error.value = (e as Error).message; }
  finally { previewing.value = false; }
}

async function confirmCleanup(): Promise<void> {
  if (!preview.value || !acknowledgeDanger.value) return;
  cleaning.value = true;
  error.value = '';
  try {
    if (saveBeforeCleanup.value) await molensApi.settingsSave({ retentionDays: preview.value.retentionDays });
    const result: CleanupView = await molensApi.cleanup();
    if (!result.ok) { error.value = `清理失败：${result.error ?? '未知'}`; return; }
    note.value = `清理完成：删除 ${result.removedEvents ?? 0} 条明细、${result.removedFiles?.length ?? 0} 个已消费缓冲文件`;
    preview.value = null;
    await load();
  } catch (e) { error.value = (e as Error).message; }
  finally { cleaning.value = false; }
}

const settingsAction = inject('settingsAction', ref<string | null>(null));
onMounted(async () => {
  await load();
  if (settingsAction.value === 'init') {
    settingsAction.value = null;
    tab.value = 'wizard';
  }
});
</script>

<template>
  <div class="settings-shell">
    <aside class="settings-nav">
      <div class="settings-nav-title">设置</div>
      <button class="settings-nav-item" :class="{ active: tab === 'sources' }" @click="tab = 'sources'">数据来源</button>
      <button class="settings-nav-item" :class="{ active: tab === 'pricing' }" @click="tab = 'pricing'">费率与定价</button>
      <button class="settings-nav-item" :class="{ active: tab === 'credits' }" @click="tab = 'credits'">积分消耗</button>
      <button class="settings-nav-item" :class="{ active: tab === 'wizard' }" @click="tab = 'wizard'">初始化向导</button>
      <button class="settings-nav-item danger-nav" :class="{ active: tab === 'cleanup' }" @click="tab = 'cleanup'">清理策略</button>
      <button class="settings-nav-item" :class="{ active: tab === 'about' }" @click="tab = 'about'">关于</button>
    </aside>

    <section class="settings-content">
      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="note" class="ok">{{ note }}</p>

      <template v-if="tab === 'sources'">
        <div class="pref-row">
          <span class="pref-label">来源导航位置</span>
          <NRadioGroup :value="settings?.sourceNavLayout ?? 'left'" size="small"
            @update:value="(v: 'left' | 'top') => setNavLayout(v)">
            <NRadio value="left">左侧竖向导航</NRadio>
            <NRadio value="top">顶部来源胶囊</NRadio>
          </NRadioGroup>
        </div>
        <SettingsExtras @open-wizard="tab = 'wizard'" />
      </template>

      <template v-else-if="tab === 'pricing'">
        <div class="pref-row">
          <span class="pref-label">默认价目模式</span>
          <NRadioGroup :value="settings?.defaultPricingMode ?? 'builtin'" size="small"
            @update:value="(v: 'builtin' | 'missing') => setPricingMode(v)">
            <NRadio value="builtin">内置默认价目优先（可覆盖）</NRadio>
            <NRadio value="missing">不套用默认价目（缺价目不猜数）</NRadio>
          </NRadioGroup>
        </div>
        <SettingsExtras pricing-only />
      </template>

      <template v-else-if="tab === 'credits'">
        <SettingsExtras credits-only />
      </template>

      <template v-else-if="tab === 'wizard'">
        <SettingsExtras wizard-only />
      </template>

      <template v-else-if="tab === 'cleanup'">
        <div class="danger-zone">
          <div class="danger-head">
            <span class="danger-icon">!</span>
            <div>
              <h3 class="seg-title" style="margin: 0; color: var(--danger)">危险区 · 清理策略</h3>
              <p class="note" style="margin: 4px 0 0">仅清理墨镜自身存储（ledger.db 明细与墨镜 inbound 缓冲），不触碰任何第三方 Agent 的数据文件；删除不可撤销。</p>
            </div>
          </div>
          <div class="setting-row" data-testid="retention-row">
            <span class="setting-label">本机明细保留天数</span>
            <NInputNumber v-model:value="retention" size="small" style="width: 130px"
              :min="settings?.bounds.min ?? 30" :max="settings?.bounds.max ?? 720" :step="10" />
            <NButton size="small" :loading="saving" :disabled="cleaning || previewing" @click="save">仅保存</NButton>
            <NButton size="small" type="error" :loading="previewing" :disabled="saving || cleaning" @click="requestCleanup(true)">保存并清理…</NButton>
            <NButton size="small" type="error" quaternary :loading="previewing" :disabled="saving || cleaning" @click="requestCleanup(false)">只清理…</NButton>
          </div>
          <p class="note setting-hint">
            默认 {{ settings?.bounds.default ?? 180 }} 天（范围 {{ settings?.bounds.min ?? 30 }} ~ {{ settings?.bounds.max ?? 720 }} 天）。
            只删墨镜 ledger.db 中超过保留期的 events 明细与墨镜 inbound 缓冲文件；汇总按保留期内明细实时重算，清理后同步缩小。绝不修改或删除第三方 Agent 的用量文件。
            <span v-if="settings?.lastCleanup" class="mono">上次清理：{{ fmtTime(settings.lastCleanup.at) }}（{{ settings.lastCleanup.removedEvents }} 条）</span>
          </p>
        </div>
      </template>

      <template v-else>
        <h3 class="seg-title">关于墨镜 MoLens</h3>
        <p class="note">造语：墨镜 · 洞观 —— 跨 agent 调用观测与用量审计，墨家族成员。</p>
        <div class="about-grid">
          <div><span class="dim">账本事件</span><b class="mono">{{ stats?.events ?? '—' }}</b></div>
          <div><span class="dim">账本数据根</span><span class="mono">{{ stats?.dataDir }}</span></div>
          <div><span class="dim">入站缓冲</span><span class="mono">{{ stats?.inboundDir }}</span></div>
          <div><span class="dim">墨桥账本钩子</span>
            <NTag v-if="bridge?.found" size="small" :type="bridge.ledgerEnabled ? 'success' : 'warning'">
              {{ bridge.ledgerEnabled ? '已开启（墨桥设置）' : '已在墨桥关闭' }}
            </NTag>
            <span v-else class="tag-pill">未检测到墨桥</span>
          </div>
        </div>
        <p class="note" style="margin-top: 16px">家族红线：永不上云（数据、费率表、积分账本全本地，无账号体系与遥测）；跨产品只读采集；缺失字段记 null 不猜数。</p>
        <p class="note">许可 MIT · 免责声明见 `mokernel/DISCLAIMER.md` · AI 声明见 `mokernel/AI.md`。名称与标识不随代码授权。</p>
        <p class="note">设计文档：`docs/molens/design/墨镜用量观测优化清单与设计方案-2026-12-24 17-43-11.md`</p>
      </template>
    </section>

    <NModal v-if="preview" :show="true" preset="card" title="确认清理数据（不可撤销）" style="width: 520px; max-width: calc(100vw - 32px)"
      @update:show="show => { if (!show) preview = null; }">
      <template #header-extra><NTag type="error" size="small">危险操作</NTag></template>
      <p>将按保留 <strong>{{ preview?.retentionDays }}</strong> 天执行：</p>
      <ul>
        <li>删除超过保留期的明细：<strong>{{ preview?.removedEvents ?? 0 }}</strong> 条</li>
        <li>删除已消费且超过保留期的缓冲文件：<strong>{{ preview?.removedFiles.length ?? 0 }}</strong> 个</li>
      </ul>
      <label class="danger-ack"><input type="checkbox" v-model="acknowledgeDanger" /> 我已了解此操作不可恢复</label>
      <template #footer>
        <div class="dialog-actions">
          <NButton :disabled="cleaning" @click="preview = null">取消</NButton>
          <NButton type="error" :disabled="!acknowledgeDanger" :loading="cleaning" @click="confirmCleanup">确认删除</NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style>
.settings-shell { display: flex; gap: 16px; min-height: 100%; }
.settings-nav { width: 168px; flex-shrink: 0; border-right: 1px solid var(--line); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
.settings-nav-title { font-size: 13px; color: var(--muted); padding: 6px; }
.settings-nav-item { display: block; width: 100%; text-align: left; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--ink); font-size: 13px; cursor: pointer; }
.settings-nav-item:hover { background: var(--primary-weak); }
.settings-nav-item.active { background: var(--primary-weak); color: var(--primary); font-weight: 600; }
.settings-nav-item.danger-nav.active { background: var(--danger-surface, #fdecec); color: var(--danger); }
.settings-content { flex: 1; min-width: 0; height: 100%; overflow-y: auto; overscroll-behavior: contain; padding-right: 6px; }
.settings-nav { position: sticky; top: 0; align-self: flex-start; }
.pref-row { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 10px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; }
.pref-label { font-size: 13px; color: var(--ink); min-width: 96px; }
.danger-zone { border: 1.5px solid var(--danger); border-radius: 14px; padding: 18px; background: var(--danger-surface, transparent); }
.danger-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
.danger-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: var(--danger); color: #fff; font-weight: 700; }
.setting-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.setting-label { font-size: 13px; color: var(--text-secondary); min-width: 110px; }
.setting-hint { margin: 8px 0 0; font-size: 12px; max-width: 760px; }
.danger-ack { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 12px; color: var(--danger); cursor: pointer; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.about-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 18px; padding: 14px; border: 1px solid var(--line); border-radius: 10px; font-size: 12px; }
.about-grid > div { display: flex; flex-direction: column; gap: 4px; }
.dim { color: var(--muted); }
.tag-pill { display: inline-block; padding: 2px 8px; border-radius: 6px; background: var(--primary-weak); color: var(--ink); font-size: 11px; width: fit-content; }
</style>
