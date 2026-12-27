<script setup lang="ts">
// 设置页（2026-12-24 v1.1）：独立页面内联两列分栏（非抽屉/弹窗），左侧竖向分组，
// 右侧内容区独立滚动；清理策略为红色危险区，另有「关于」页。

import { ref, onMounted, inject } from 'vue';
import { NButton, NInputNumber, NModal, NTag, NRadioGroup, NRadio, NRadioButton, NSelect } from 'naive-ui';
import { molensApi, fmtTime, type SettingsView as SettingsViewData, type BridgeLedgerView, type CleanupView, type CleanupPreviewView } from '../api.ts';
import { useUsageFilter } from '../composables/useUsageFilter.ts';
import SettingsExtras from './SettingsExtras.vue';

const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;
const tab = ref<'sources' | 'prefs' | 'pricing' | 'credits' | 'wizard' | 'cleanup' | 'about'>('sources');
const settings = ref<SettingsViewData | null>(null);
const bridge = ref<BridgeLedgerView | null>(null);
const retention = ref<number>(180);
const healthThreshold = ref<number>(0.9);
const saving = ref(false);
const cleaning = ref(false);
const note = ref('');
const error = ref('');
const stats = ref<{ dataDir: string; inboundDir: string; events: number } | null>(null);
const preview = ref<CleanupPreviewView | null>(null);
const previewing = ref(false);
const saveBeforeCleanup = ref(false);
const acknowledgeDanger = ref(false);

// ── 账本导出 / 导入（P3-3）──────────────────────────────────────────
const exportDays = ref<30 | 90 | 0>(30);           // 0 = 全部
const includeRawPayload = ref(false);               // 原始负载可能含提示词，默认不导
const exporting = ref(false);
const importing = ref(false);
const portabilityNote = ref('');
const portabilityProgressText = ref('');

async function doExport(): Promise<void> {
  exporting.value = true;
  portabilityNote.value = '';
  portabilityProgressText.value = '';
  try {
    const res = await molensApi.ledgerExport({ days: exportDays.value, includeRawPayload: includeRawPayload.value });
    if (res.canceled) return;
    if (!res.ok) { portabilityNote.value = `导出失败：${res.error ?? '未知错误'}`; return; }
    portabilityNote.value = `已导出 ${res.count ?? 0} 条事件${res.credits ? ` + ${res.credits} 条积分记录` : ''} → ${res.file ?? ''}`;
  } catch (e) {
    portabilityNote.value = `导出失败：${(e as Error).message}`;
  } finally {
    exporting.value = false;
  }
}

async function doImport(): Promise<void> {
  importing.value = true;
  portabilityNote.value = '';
  portabilityProgressText.value = '';
  try {
    const res = await molensApi.ledgerImport();
    if (res.canceled) return;
    if (!res.ok) { portabilityNote.value = `导入失败：${res.error ?? '未知错误'}`; return; }
    portabilityNote.value = `导入完成：新增 ${res.added ?? 0} 条，重复 ${res.duplicates ?? 0} 条，坏行 ${res.badLines ?? 0} 条${res.credits ? `，积分 ${res.credits} 条` : ''}`;
    await load();
    await f.refresh();
  } catch (e) {
    portabilityNote.value = `导入失败：${(e as Error).message}`;
  } finally {
    importing.value = false;
  }
}

async function load(): Promise<void> {
  error.value = '';
  try {
    const [s, b, st] = await Promise.all([molensApi.settingsGet(), molensApi.bridgeLedger(), molensApi.stats()]);
    settings.value = s;
    f.settings.value = s;
    retention.value = s.retentionDays;
    healthThreshold.value = s.healthDegradedThreshold;
    bridge.value = b;
    stats.value = { dataDir: st.dataDir, inboundDir: st.inboundDir, events: st.events };
    await loadRawUsage();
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
      healthDegradedThreshold: healthThreshold.value,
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

/** 关闭窗口行为：最小化到托盘（后台继续采集）/ 关窗即退出（墨桥踩坑手册 E-07 的家族实现）。 */
async function setCloseBehavior(behavior: 'tray' | 'quit'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ closeBehavior: behavior });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    note.value = behavior === 'tray'
      ? '关闭窗口将最小化到托盘，后台继续自动采集（从托盘图标可再次打开或退出）'
      : '关闭窗口将直接退出软件（托盘图标同时消失）';
  } catch (e) { error.value = (e as Error).message; }
}

/** 账本原始负载占用（设置页回显 + 瘦身预览）。 */
const rawUsage = ref<{ bytes: number; keepRawPayload: boolean }>({ bytes: 0, keepRawPayload: false });
const slimming = ref(false);

/** 是否保留原始负载（源文件那一行原文）：默认关——实测占账本 70%，且每次入账都要全量重写账本。 */
async function setKeepRawPayload(value: boolean): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ keepRawPayload: value });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    rawUsage.value = { ...rawUsage.value, keepRawPayload: value };
    note.value = value
      ? '已开启：账本会保留每一行的原始负载（体积变大、写入变慢，且原始负载可能含提示词片段）'
      : '已关闭：账本只留计量与明细字段；原始行的权威在源文件（可回源现查）';
  } catch (e) { error.value = (e as Error).message; }
}

/** 瘦身：清除账本里已存的原始负载（先整份备份账本，再清——不可撤销）。 */
async function doSlim(): Promise<void> {
  slimming.value = true;
  error.value = '';
  try {
    const res = await molensApi.ledgerSlim();
    if (!res.ok) { error.value = `瘦身失败：${res.error ?? '未知错误'}`; return; }
    note.value = `已清除 ${res.changed ?? 0} 条原始负载（约 ${((res.freed ?? 0) / 1024 / 1024).toFixed(0)}MB），账本备份：${res.backup ? String(res.backup).split(/[\\/]/).pop() : '（无变更）'}`;
    await loadRawUsage();
  } catch (e) { error.value = (e as Error).message; }
  finally { slimming.value = false; }
}

async function loadRawUsage(): Promise<void> {
  rawUsage.value = await molensApi.ledgerRawUsage().catch(() => rawUsage.value);
}

/** 首启引导：标记已完成（引导卡只在第一次出现）。 */
async function finishOnboarding(): Promise<void> {
  try {
    const saved = await molensApi.settingsSave({ onboarded: true });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    note.value = '引导已完成，随时可在设置里查看回填进度与账本管理';
  } catch (e) { error.value = (e as Error).message; }
}

/** health 降级阈值：成功率低于此值时端点返回 degraded（默认 0.9，墨枢据此感知账本健康）。 */
async function setHealthThreshold(value: number): Promise<void> {
  error.value = '';  try {
    const saved = await molensApi.settingsSave({ healthDegradedThreshold: value });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    healthThreshold.value = value;
    note.value = `已保存：health 降级阈值 ${value}（成功率低于此值标 degraded）`;
  } catch (e) { error.value = (e as Error).message; }
}

async function setUiScale(scale: number): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ uiScale: scale });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    f.settings.value = saved;
    document.documentElement.style.zoom = String(scale);
    note.value = `界面字号已调整为 ${Math.round(scale * 100)}%`;
  } catch (e) { error.value = (e as Error).message; }
}

async function setNavLayout(layout: 'left' | 'top'): Promise<void> {  error.value = '';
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
      <button class="settings-nav-item" :class="{ active: tab === 'sources' }" @click="tab = 'sources'">数据来源</button>
      <button class="settings-nav-item" :class="{ active: tab === 'prefs' }" @click="tab = 'prefs'">通用偏好</button>
      <button class="settings-nav-item" :class="{ active: tab === 'pricing' }" @click="tab = 'pricing'">费率与定价</button>
      <button class="settings-nav-item" :class="{ active: tab === 'credits' }" @click="tab = 'credits'">积分消耗</button>
      <button class="settings-nav-item" :class="{ active: tab === 'wizard' }" @click="tab = 'wizard'">初始化向导</button>
      <button class="settings-nav-item danger-nav" :class="{ active: tab === 'cleanup' }" @click="tab = 'cleanup'">清理策略</button>
      <button class="settings-nav-item" :class="{ active: tab === 'about' }" @click="tab = 'about'">关于</button>
    </aside>

    <section class="settings-content">
      <p v-if="error" class="error">{{ error }}</p>
      <p v-if="note" class="ok">{{ note }}</p>

      <!-- 首启引导（2026-12-27）：把「首次要加载全部历史」这件事讲清楚，别让用户以为出了故障 -->
      <div v-if="settings && !settings.onboarded" class="onboard-card">
        <h3 class="seg-title">第一次使用：三步走</h3>
        <ol class="onboard-steps">
          <li><b>加载本机历史</b>：首次运行会把各 agent 写在本机的调用历史一次读进账本（实测几万条、几十秒）——
            进度条在「用量」页顶部实时显示，<b>数据一条不丢</b>，边读边入账。</li>
          <li><b>导入内置价目表</b>：没有价目就没有成本。点「费率与定价 → 导入内置价目表」即可（284 条，只写本机）。</li>
          <li><b>看统计</b>：KPI 的「Tokens」是输入/输出；<b>「含缓存读总消耗」才是与 cc-switch 对账的口径</b>。</li>
        </ol>
        <NButton size="small" @click="finishOnboarding">我知道了</NButton>
      </div>

      <template v-if="tab === 'sources'">
        <SettingsExtras @open-wizard="tab = 'wizard'" @open-pricing="tab = 'pricing'" />
      </template>

      <template v-else-if="tab === 'prefs'">
        <div class="pref-row">
          <span class="pref-label">界面字号</span>
          <NSelect :value="settings?.uiScale ?? 1" size="small" style="width: 140px"
            :options="[{ label: '小（85%）', value: 0.85 }, { label: '标准（100%）', value: 1 },
              { label: '大（115%）', value: 1.15 }, { label: '更大（125%）', value: 1.25 }, { label: '最大（135%）', value: 1.35 }]"
            @update:value="(v: number) => setUiScale(v)" />
          <span class="pref-hint">调整整软件字号与间距（85%~135%）</span>
        </div>
        <div class="pref-row">
          <span class="pref-label">来源导航位置</span>
          <NRadioGroup :value="settings?.sourceNavLayout ?? 'left'" size="small"
            @update:value="(v: 'left' | 'top') => setNavLayout(v)">
            <NRadio value="left">左侧竖向导航</NRadio>
            <NRadio value="top">顶部来源胶囊</NRadio>
          </NRadioGroup>
        </div>
        <div class="pref-row">
          <span class="pref-label">关闭窗口时</span>
          <NRadioGroup :value="settings?.closeBehavior ?? 'tray'" size="small"
            @update:value="(v: 'tray' | 'quit') => setCloseBehavior(v)">
            <NRadio value="tray">最小化到托盘（后台继续采集）</NRadio>
            <NRadio value="quit">直接退出软件</NRadio>
          </NRadioGroup>
        </div>
        <div class="pref-row">
          <span class="pref-label">Health 降级阈值</span>
          <NInputNumber :value="healthThreshold" size="small" style="width: 120px" :step="0.05" :min="0" :max="1"
            @update:value="(v: number | null) => { if (v !== null) void setHealthThreshold(v); }" />
          <span class="pref-hint">成功率低于此值 → /ledger/health 返回 degraded（默认 0.9）</span>
        </div>
        <SettingsExtras prefs-only />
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
        <SettingsExtras wizard-only @open-pricing="tab = 'pricing'" />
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

        <!-- 账本管理（P3-3）：换机不丢数据 -->
        <h3 class="seg-title" style="margin-top: 22px">账本管理（导出 / 导入）</h3>
        <div class="pref-row">
          <span class="setting-label">导出范围</span>
          <NRadioGroup v-model:value="exportDays" size="small">
            <NRadioButton value="30">近 30 天</NRadioButton>
            <NRadioButton value="90">近 90 天</NRadioButton>
            <NRadioButton value="0">全部</NRadioButton>
          </NRadioGroup>
          <label class="danger-ack" style="margin-top: 0">
            <input type="checkbox" v-model="includeRawPayload" /> 含原始负载（可能含提示词/回复片段，导出文件明文保存）
          </label>
        </div>
        <div class="pref-row">
          <NButton size="small" :loading="exporting" @click="doExport">导出账本…</NButton>
          <NButton size="small" :loading="importing" @click="doImport">导入账本…</NButton>
          <span class="note">导出为 JSONL（含事件与积分记录）；导入按主键去重，重复导入不会重复计数。</span>
        </div>
        <p class="note">换机/重装：先在旧机器「导出账本…」得到 JSONL，再在新机器「导入账本…」——
          积分记录一并带走，重复导入安全（首行是 manifest，版本不符会明确拒绝）。</p>
        <p v-if="portabilityNote" class="note">{{ portabilityNote }}</p>

        <!-- 明细原始负载：默认不留（体积/写入/隐私），可按需打开或一次性瘦身 -->
        <h3 class="seg-title" style="margin-top: 18px">明细原始负载</h3>
        <div class="pref-row">
          <label class="danger-ack" style="margin-top: 0">
            <input type="checkbox" :checked="rawUsage.keepRawPayload" @change="(e: Event) => setKeepRawPayload((e.target as HTMLInputElement).checked)" />
            在账本里保留每一行的原始负载（源文件原文）
          </label>
          <span class="note">当前占用 {{ (rawUsage.bytes / 1024 / 1024).toFixed(1) }}MB。
            原始行只用于溯源，明细统计不需要它；权威始终在源文件（按「来源 + 会话 + 时间」可回源现查）。</span>
        </div>
        <div class="pref-row">
          <NButton size="small" :loading="slimming" :disabled="rawUsage.bytes <= 0" @click="doSlim">清除已存的原始负载（先备份账本）</NButton>
          <span class="note">不可撤销；执行前会把账本整份复制一份 <code>ledger.db.bak-slim-*</code>。</span>
        </div>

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
.pref-hint { font-size: 11px; color: var(--muted); }
.danger-zone { border: 1.5px solid var(--danger); border-radius: 14px; padding: 18px; background: var(--danger-surface, transparent); }
.danger-head { display: flex; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
.danger-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: var(--danger); color: #fff; font-weight: 700; }
.setting-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.setting-label { font-size: 13px; color: var(--text-secondary); min-width: 110px; }
.setting-hint { margin: 8px 0 0; font-size: 12px; max-width: 760px; }
.danger-ack { display: flex; align-items: center; gap: 8px; margin-top: 14px; font-size: 12px; color: var(--danger); cursor: pointer; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.about-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 18px; padding: 14px; border: 1px solid var(--line); border-radius: 10px; font-size: 12px; }
/* 首启引导卡 */
.onboard-card { margin-bottom: 16px; padding: 14px 16px; border: 1px solid var(--primary-weak); border-radius: 12px; background: var(--primary-weak); }
.onboard-steps { margin: 0 0 10px; padding-left: 18px; font-size: 12px; line-height: 1.8; color: var(--ink); }
.onboard-steps b { color: var(--primary); }
.about-grid > div { display: flex; flex-direction: column; gap: 4px; }
.dim { color: var(--muted); }
.tag-pill { display: inline-block; padding: 2px 8px; border-radius: 6px; background: var(--primary-weak); color: var(--ink); font-size: 11px; width: fit-content; }
</style>
