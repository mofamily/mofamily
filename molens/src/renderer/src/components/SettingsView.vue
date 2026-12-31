<script setup lang="ts">
// 设置页（2026-12-24 v1.1）：独立页面内联两列分栏（非抽屉/弹窗），左侧竖向分组，
// 右侧内容区独立滚动；清理策略为红色危险区，另有「关于」页。

import { ref, onMounted, inject } from 'vue';
import { NButton, NInputNumber, NModal, NTag, NRadioGroup, NRadio, NRadioButton, NSelect } from 'naive-ui';
import { molensApi, fmtTime, type SettingsView as SettingsViewData, type CleanupView, type CleanupPreviewView } from '../api.ts';
import { friendlyError } from '../errors.ts';
import { useUsageFilter } from '../composables/useUsageFilter.ts';
import SettingsExtras from './SettingsExtras.vue';
import disclaimerDoc from '../../../../resources/docs/DISCLAIMER.md?raw';
import aiDoc from '../../../../resources/docs/AI.md?raw';
import productGuideDoc from '../../../../resources/docs/PRODUCT_GUIDE.md?raw';
import devGuideDoc from '../../../../resources/docs/DEV_GUIDE.md?raw';
import designIndexDoc from '../../../../resources/docs/DESIGN_INDEX.md?raw';

const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;
const tab = ref<'sources' | 'prefs' | 'pricing' | 'credits' | 'wizard' | 'cleanup' | 'about'>('sources');
const settings = ref<SettingsViewData | null>(null);
const retention = ref<number>(180);
const healthThreshold = ref<number>(0.9);
const saving = ref(false);
const cleaning = ref(false);
const note = ref('');
const error = ref('');
const stats = ref<{ dataDir: string; inboundDir: string; events: number } | null>(null);
const envPaths = ref<{ home: string; appData: string; dataDir: string } | null>(null);
/** 内置文档弹窗（随安装包打包，不展示开发机路径）。 */
const docView = ref<{ title: string; text: string } | null>(null);
function openDoc(title: string, text: string): void { docView.value = { title, text }; }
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
    portabilityNote.value = `导出失败：${friendlyError(e)}`;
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
    portabilityNote.value = `导入失败：${friendlyError(e)}`;
  } finally {
    importing.value = false;
  }
}

async function load(): Promise<void> {
  error.value = '';
  try {
    const [s, st, ep] = await Promise.all([molensApi.settingsGet(), molensApi.stats(), molensApi.envPaths().catch(() => null)]);
    settings.value = s;
    f.settings.value = s;
    retention.value = s.retentionDays;
    healthThreshold.value = s.healthDegradedThreshold;
    stats.value = { dataDir: st.dataDir, inboundDir: st.inboundDir, events: st.events };
    envPaths.value = ep;
    await loadRawUsage();
  } catch (e) { error.value = friendlyError(e); }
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
  } catch (e) { error.value = friendlyError(e); }
  finally { saving.value = false; }
}

async function setPricingMode(mode: 'builtin' | 'missing'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ defaultPricingMode: mode });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    // 只影响之后入库的事件——历史成本不会跟着变（P1-1：别让用户以为切换后历史也变了）
    note.value = (mode === 'builtin'
      ? '已切换为「内置默认价目优先」，未命中仍显示缺价目'
      : '已切换为「不套用默认价目」，严格按缺价目显示')
      + '；只影响之后入库的事件，已有历史不变（要改历史用「历史成本重算」）';
  } catch (e) { error.value = friendlyError(e); }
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
  } catch (e) { error.value = friendlyError(e); }
}

/** 账本原始负载占用（设置页回显 + 瘦身预览）。 */
const rawUsage = ref<{ bytes: number; keepRawPayload: boolean }>({ bytes: 0, keepRawPayload: false });
const slimming = ref(false);

/** 是否保留原始负载（源文件那一行原文）：默认关（与 settings 默认值一致）——实测占账本 70%，且每次入账都要全量重写账本。 */
async function setKeepRawPayload(value: boolean): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ keepRawPayload: value });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    rawUsage.value = { ...rawUsage.value, keepRawPayload: value };
    note.value = value
      ? '已开启：账本会保留每一行的原始负载（体积变大、写入变慢，且原始负载可能含提示词片段）'
      : '已关闭：账本只留计量与明细字段；原始行的权威在源文件（可回源现查）';
  } catch (e) { error.value = friendlyError(e); }
}

/** Trae 临时缓存归档（默认开）：墨镜监听 Trae 的 hub_event_cache 并把完整行复制到 dataDir/trae-archive；关掉则只推告知通知。 */
async function setTraeArchiveConsent(value: boolean): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ traeArchiveConsent: value });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    note.value = value
      ? '已开启：墨镜会监听 Trae 临时缓存（hub_event_cache）并把完整行复制到墨镜数据目录（trae-archive）；Trae 任务结束后删除临时文件也不丢历史'
      : '已关闭：不再复制 Trae 临时缓存（Trae 删临时文件后这部分用量采不到）；已归档的历史仍保留在墨镜数据目录';
  } catch (e) { error.value = friendlyError(e); }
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
  } catch (e) { error.value = friendlyError(e); }
  finally { slimming.value = false; }
}

async function loadRawUsage(): Promise<void> {
  rawUsage.value = await molensApi.ledgerRawUsage().catch(() => rawUsage.value);
}

// ── 运行日志（2026-12-28）：主进程关键事件写 <dataDir>/logs/molens-YYYY-MM-DD.log，这里能直接看 ──
const logText = ref('');
const logsLoading = ref(false);
const logsDir = ref('');
const logsMeta = ref<{ bootAt: string; pid: number } | null>(null);
const logModal = ref(false);
async function showLogs(): Promise<void> {
  logsLoading.value = true;
  error.value = '';
  try {
    const info = await molensApi.logsInfo();
    logsDir.value = info.dir || logsDir.value;
    logsMeta.value = { bootAt: info.bootAt, pid: info.pid };
    logText.value = (await molensApi.logsRecent(200)) || '（日志还是空的）';
    logModal.value = true;
  } catch (e) { error.value = friendlyError(e); }
  finally { logsLoading.value = false; }
}
async function openLogsDir(): Promise<void> {
  error.value = '';
  try {
    const res = await molensApi.logsOpen();
    if (!res.ok) error.value = `打开日志目录失败：${res.error ?? '未知错误'}`;
  } catch (e) { error.value = friendlyError(e); }
}

/** 首启引导：标记已完成（引导卡只在第一次出现）。 */
async function finishOnboarding(): Promise<void> {
  try {
    const saved = await molensApi.settingsSave({ onboarded: true });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    note.value = '引导已完成，随时可在设置里查看回填进度与账本管理';
  } catch (e) { error.value = friendlyError(e); }
}

/** health 降级阈值：成功率低于此值时端点返回 degraded（默认 0.9，墨枢据此感知账本健康）。 */
async function setHealthThreshold(value: number): Promise<void> {
  error.value = '';  try {
    const saved = await molensApi.settingsSave({ healthDegradedThreshold: value });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    healthThreshold.value = value;
    note.value = `已保存：health 降级阈值 ${value}（成功率低于此值标 degraded）`;
  } catch (e) { error.value = friendlyError(e); }
}

async function setUiScale(scale: number): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ uiScale: scale });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    f.settings.value = saved;
    document.documentElement.style.zoom = String(scale);
    note.value = `界面字号已调整为 ${Math.round(scale * 100)}%`;
  } catch (e) { error.value = friendlyError(e); }
}

async function setTokenNumberUnit(unit: 'cn' | 'si'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ tokenNumberUnit: unit });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    if (f.settings.value) Object.assign(f.settings.value, saved);
    note.value = `Token 数量单位已切换为「${unit === 'cn' ? '中文量级（万/亿）' : '国际单位（k/M/B）'}」`;
  } catch (e) { error.value = (e as Error).message; }
}

async function setNavLayout(layout: 'left' | 'top'): Promise<void> {  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ sourceNavLayout: layout });
    settings.value = { ...settings.value, ...saved } as SettingsViewData;
    f.sourceNavLayout.value = layout;
    note.value = `来源导航已切换为「${layout === 'left' ? '左侧' : '顶部'}」`;
  } catch (e) { error.value = friendlyError(e); }
}

async function requestCleanup(saveFirst: boolean): Promise<void> {
  saveBeforeCleanup.value = saveFirst;
  acknowledgeDanger.value = false;
  previewing.value = true;
  error.value = '';
  preview.value = null;
  try { preview.value = await molensApi.cleanupPreview(saveFirst ? retention.value : undefined); }
  catch (e) { error.value = friendlyError(e); }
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
    note.value = `清理完成：删除 ${result.removedEvents ?? 0} 条明细、${result.removedFiles?.length ?? 0} 个已消费缓冲/归档文件`;
    preview.value = null;
    await load();
  } catch (e) { error.value = friendlyError(e); }
  finally { cleaning.value = false; }
}

const settingsAction = inject('settingsAction', ref<string | null>(null));
onMounted(async () => {
  await load();
  // 'init' 与 'wizard' 都指向「初始化向导」tab（2026-12-28 修）：
  // 用量页首启引导条点「去完成引导」传的是 'wizard'，旧代码只认 'init' ⇒ 静默失效，
  // 落在「数据来源」第一项，用户看到的是 20 行来源表而不是三步向导。
  if (settingsAction.value === 'init' || settingsAction.value === 'wizard') {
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
      <button class="settings-nav-item" :class="{ active: tab === 'cleanup' }" @click="tab = 'cleanup'">数据管理</button>
      <button class="settings-nav-item" :class="{ active: tab === 'about' }" @click="tab = 'about'">关于</button>
    </aside>

    <section class="settings-content">
      <p v-if="error" class="error settings-msg">{{ error }}</p>
      <p v-if="note" class="ok settings-msg">{{ note }}</p>

      <!-- 首启引导：只在第一次出现，可一键关掉 -->
      <div v-if="settings && !settings.onboarded" class="onboard-card">
        <h3 class="seg-title" style="margin-top:0">第一次使用：三步走</h3>
        <ol class="onboard-steps">
          <li><b>加载本机历史</b>：首次运行会把各 agent 写在本机的调用历史一次读进账本（实测几万条、几十秒）——
            进度条在「用量」页顶部实时显示，<b>数据一条不丢</b>，边读边入账。</li>
          <li><b>导入内置价目表</b>：没有价目就没有成本。点「费率与定价 → 导入内置价目表」即可（284 条，只写本机）。</li>
          <li><b>看统计</b>：KPI 的「Tokens」是输入/输出；<b>「含缓存读总消耗」才是与 cc-switch 对账的口径</b>。</li>
        </ol>
        <NButton size="small" @click="finishOnboarding">我知道了</NButton>
      </div>

      <template v-if="tab === 'sources'">
        <div class="settings-page settings-page-fill">
          <SettingsExtras @open-wizard="tab = 'wizard'" @open-pricing="tab = 'pricing'" />
        </div>
      </template>

      <template v-else-if="tab === 'prefs'">
        <div class="settings-page">
          <div class="settings-page-scroll">
            <div class="pref-row">
              <span class="pref-label">界面字号</span>
              <NSelect :value="settings?.uiScale ?? 1" size="small" style="width: 140px"
                :options="[{ label: '小（85%）', value: 0.85 }, { label: '标准（100%）', value: 1 },
                  { label: '大（115%）', value: 1.15 }, { label: '更大（125%）', value: 1.25 }, { label: '最大（135%）', value: 1.35 }]"
                @update:value="(v: number) => setUiScale(v)" />
              <span class="pref-hint">调整整软件字号与间距（85%~135%）</span>
            </div>
            <div class="pref-row">
              <span class="pref-label">Token 数量单位</span>
              <NSelect :value="settings?.tokenNumberUnit ?? 'cn'" size="small" style="width: 170px"
                :options="[{ label: '中文量级（万/亿）', value: 'cn' }, { label: '国际单位（k/M/B）', value: 'si' }]"
                @update:value="(v: 'cn' | 'si') => setTokenNumberUnit(v)" />
              <span class="pref-hint">默认中文量级；与 cc-switch 对账可切国际单位，悬浮层始终保留精确数字</span>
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
            <div class="pref-row" data-testid="pref-keep-raw">
              <span class="pref-label">明细原始负载</span>
              <NRadioGroup :value="rawUsage.keepRawPayload ? 'on' : 'off'" size="small"
                @update:value="(v: 'on' | 'off') => setKeepRawPayload(v === 'on')">
                <NRadio value="off">不保留（默认，省空间）</NRadio>
                <NRadio value="on">保留每行原始负载（可溯源）</NRadio>
              </NRadioGroup>
              <span class="pref-hint">已占 {{ (rawUsage.bytes / 1024 / 1024).toFixed(1) }} MB · 原始负载可能含提示词片段；清除已存原始负载在「数据管理 → 明细原始负载」</span>
            </div>
            <div class="pref-row" data-testid="pref-trae-archive">
              <span class="pref-label">Trae 临时缓存归档</span>
              <NRadioGroup :value="settings?.traeArchiveConsent ? 'on' : 'off'" size="small"
                @update:value="(v: 'on' | 'off') => setTraeArchiveConsent(v === 'on')">
                <NRadio value="off">不归档</NRadio>
                <NRadio value="on">自动归档（默认，把完整行复制到墨镜数据目录）</NRadio>
              </NRadioGroup>
              <span class="pref-hint">Trae 的 hub_event_cache 会在任务结束后被 Trae 删除 ⇒ 不归档就采不到。默认开启：墨镜常驻监听并把完整行复制到 dataDir/trae-archive，删了也能回读；关掉后只推一条告知通知、不再复制。</span>
            </div>
            <div class="pref-row">
              <span class="pref-label">Health 降级阈值</span>
              <NInputNumber :value="healthThreshold" size="small" style="width: 120px" :step="0.05" :min="0" :max="1"
                @update:value="(v: number | null) => { if (v !== null) void setHealthThreshold(v); }" />
              <span class="pref-hint">成功率低于此值 → /ledger/health 返回 degraded（默认 0.9）</span>
            </div>
            <SettingsExtras prefs-only />
          </div>
        </div>
      </template>

      <template v-else-if="tab === 'pricing'">
        <div class="settings-page settings-page-fill pricing-host">
          <div class="pref-row pricing-mode-row">
            <span class="pref-label">默认价目模式</span>
            <NRadioGroup :value="settings?.defaultPricingMode ?? 'builtin'" size="small"
              @update:value="(v: 'builtin' | 'missing') => setPricingMode(v)">
              <NRadio value="builtin">内置默认价目优先（可覆盖）</NRadio>
              <NRadio value="missing">不套用默认价目（缺价目不猜数）</NRadio>
            </NRadioGroup>
          </div>
          <SettingsExtras pricing-only />
        </div>
      </template>

      <template v-else-if="tab === 'credits'">
        <div class="settings-page">
          <div class="settings-page-scroll">
            <SettingsExtras credits-only />
          </div>
        </div>
      </template>

      <template v-else-if="tab === 'wizard'">
        <div class="settings-page settings-page-fill">
          <SettingsExtras wizard-only @open-pricing="tab = 'pricing'" />
        </div>
      </template>

      <template v-else-if="tab === 'cleanup'">
        <div class="settings-page">
          <div class="settings-page-scroll data-manage-page">
            <!-- 存储清理 -->
            <div class="danger-zone">
              <div class="danger-head">
                <span class="danger-icon">!</span>
                <div>
                  <h3 class="seg-title" style="margin: 0; color: var(--danger)">存储清理 · 危险区</h3>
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
              <p class="note setting-hint" title="只删墨镜 ledger.db 中超过保留期的 events 明细与墨镜 inbound 缓冲文件；汇总按保留期内明细实时重算，清理后同步缩小。绝不修改或删除第三方 Agent 的用量文件。">
                默认 {{ settings?.bounds.default ?? 180 }} 天（范围 {{ settings?.bounds.min ?? 30 }} ~ {{ settings?.bounds.max ?? 720 }} 天）；清理只影响墨镜账本与入站缓冲，不动第三方源文件。
                <span v-if="settings?.lastCleanup" class="mono">上次清理：{{ fmtTime(settings.lastCleanup.at) }}（{{ settings.lastCleanup.removedEvents }} 条）</span>
              </p>
            </div>

            <!-- 账本迁移（导出 / 导入） -->
            <div class="manage-card">
              <div class="section-head">
                <h3 class="seg-title" style="margin:0">账本迁移（导出 / 导入）</h3>
                <span class="info-dot" title="导出为 JSONL（含事件与积分记录）；导入按主键去重，重复导入不会重复计数。首行是 manifest，版本不符会明确拒绝。换机/重装：先在旧机器导出，再在新机器导入。">ⓘ</span>
              </div>
              <div class="pref-row" style="margin-top:8px">
                <span class="setting-label">导出范围</span>
                <NRadioGroup v-model:value="exportDays" size="small">
                  <NRadioButton :value="30">近 30 天</NRadioButton>
                  <NRadioButton :value="90">近 90 天</NRadioButton>
                  <NRadioButton :value="0">全部</NRadioButton>
                </NRadioGroup>
                <label class="danger-ack" style="margin-top: 0">
                  <input type="checkbox" v-model="includeRawPayload" /> 含原始负载（可能含提示词/回复片段，导出文件明文保存）
                </label>
              </div>
              <div class="pref-row">
                <NButton size="small" :loading="exporting" @click="doExport">导出账本…</NButton>
                <NButton size="small" :loading="importing" @click="doImport">导入账本…</NButton>
                <span class="note">换机/重装：导出 JSONL 后在另一台机器导入；包含积分记录，重复导入按主键去重。</span>
              </div>
              <p v-if="portabilityNote" class="note" style="margin:6px 0 0">{{ portabilityNote }}</p>
            </div>

            <!-- 明细原始负载 -->
            <div class="manage-card">
              <div class="section-head">
                <h3 class="seg-title" style="margin:0">明细原始负载</h3>
                <span class="info-dot" title="原始行只用于溯源，明细统计不需要它；权威始终在源文件（按「来源 + 会话 + 时间」可回源现查）。默认不保留，开关在「通用偏好 → 明细原始负载」。">ⓘ</span>
              </div>
              <div class="pref-row" style="margin-top:8px">
                <span class="note">已占 {{ (rawUsage.bytes / 1024 / 1024).toFixed(1) }} MB · 当前策略：{{ rawUsage.keepRawPayload ? '保留每行原始负载' : '不保留原始负载' }}</span>
                <NButton size="small" :loading="slimming" :disabled="rawUsage.bytes <= 0" @click="doSlim">清除已存的原始负载（先备份账本）</NButton>
              </div>
              <p class="note" style="margin:6px 0 0">不可撤销；执行前会把账本整份复制一份 <code>ledger.db.bak-slim-*</code>。</p>
            </div>

            <!-- 运行日志 -->
            <div class="manage-card">
              <div class="section-head">
                <h3 class="seg-title" style="margin:0">运行日志</h3>
                <span class="info-dot" title="主进程关键事件按天写入数据目录/logs/molens-YYYY-MM-DD.log（保留 7 天）：启动、每轮采集、迁移、费率保存、导入导出、报错都会记。">ⓘ</span>
              </div>
              <div class="pref-row" style="margin-top:8px">
                <NButton size="small" :loading="logsLoading" @click="showLogs">查看最近日志</NButton>
                <NButton size="small" @click="openLogsDir">打开日志目录</NButton>
                <span class="note">按天一个文件，保留 7 天；点击查看在弹窗中滚动阅读。</span>
              </div>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
        <div class="settings-page">
          <div class="settings-page-scroll about-page">
            <div class="about-hero">
              <div class="about-mark">墨</div>
              <div class="about-title-wrap">
                <h3 class="seg-title" style="margin: 0">关于墨镜 MoLens</h3>
                <p class="note" style="margin: 4px 0 0">墨镜 · 洞观 —— 跨 agent 调用观测与用量审计，墨家族成员。</p>
                <p class="about-desc">永不上云：数据、费率表、积分账本全本地，无账号体系与遥测；跨产品只读采集；缺失字段记 null 不猜数。</p>
              </div>
            </div>

            <div class="about-grid">
              <div><span class="dim">账本事件</span><b class="mono">{{ stats?.events ?? '—' }}</b></div>
            </div>

            <details class="about-paths" open>
              <summary>本地数据位置</summary>
              <div class="about-grid" style="margin-top: 8px">
                <div><span class="dim">账本数据根</span><span class="mono">{{ stats?.dataDir }}</span></div>
                <div><span class="dim">入站缓冲</span><span class="mono">{{ stats?.inboundDir }}</span></div>
                <div><span class="dim">本机数据根</span><span class="mono">{{ envPaths?.home ?? '—' }}</span></div>
                <div><span class="dim">APPDATA</span><span class="mono">{{ envPaths?.appData ?? '—' }}</span></div>
              </div>
            </details>

            <div class="manage-card about-docs">
              <h3 class="seg-title" style="margin:0 0 6px">声明与文档</h3>
              <div class="doc-buttons">
                <NButton size="small" @click="openDoc('免责声明', disclaimerDoc)">免责声明</NButton>
                <NButton size="small" @click="openDoc('AI 声明', aiDoc)">AI 声明</NButton>
                <NButton size="small" @click="openDoc('产品文档', productGuideDoc)">产品文档</NButton>
                <NButton size="small" @click="openDoc('开发文档', devGuideDoc)">开发文档</NButton>
                <NButton size="small" @click="openDoc('设计文档', designIndexDoc)">设计文档</NButton>
              </div>
              <p class="note" style="margin: 8px 0 0">许可 MIT · 名称与标识不随代码授权。</p>
            </div>
          </div>
        </div>
      </template>
    </section>

    <NModal v-if="preview" :show="true" preset="card" title="确认清理数据（不可撤销）" style="width: 520px; max-width: calc(100vw - 32px)"
      @update:show="show => { if (!show) preview = null; }">
      <template #header-extra><NTag type="error" size="small">危险操作</NTag></template>
      <p>将按保留 <strong>{{ preview?.retentionDays }}</strong> 天执行：</p>
      <ul>
        <li>删除超过保留期的明细：<strong>{{ preview?.removedEvents ?? 0 }}</strong> 条</li>
        <li>删除已消费且超过保留期的缓冲文件 / Trae 归档副本：<strong>{{ preview?.removedFiles.length ?? 0 }}</strong> 个</li>
      </ul>
      <label class="danger-ack"><input type="checkbox" v-model="acknowledgeDanger" /> 我已了解此操作不可恢复</label>
      <template #footer>
        <div class="dialog-actions">
          <NButton :disabled="cleaning" @click="preview = null">取消</NButton>
          <NButton type="error" :disabled="!acknowledgeDanger" :loading="cleaning" @click="confirmCleanup">确认删除</NButton>
        </div>
      </template>
    </NModal>

    <NModal :show="logModal" preset="card" title="最近运行日志" style="width: 760px; max-width: calc(100vw - 32px)"
      @update:show="show => { if (!show) logModal = false; }">
      <p v-if="logsMeta" class="note" style="margin-top: 0">本次主进程启动于 {{ fmtTime(logsMeta.bootAt) }}（进程 {{ logsMeta.pid }}） · 日志目录：<span class="mono">{{ logsDir || '数据目录/logs' }}</span></p>
      <pre class="log-view">{{ logText || '（日志还是空的）' }}</pre>
      <template #footer>
        <div class="dialog-actions">
          <NButton size="small" :loading="logsLoading" @click="showLogs">刷新</NButton>
          <NButton size="small" @click="openLogsDir">打开日志目录</NButton>
          <NButton size="small" type="primary" @click="logModal = false">关闭</NButton>
        </div>
      </template>
    </NModal>

    <NModal :show="Boolean(docView)" preset="card" :title="docView?.title ?? ''" style="width: 780px; max-width: calc(100vw - 32px)"
      @update:show="show => { if (!show) docView = null; }">
      <pre class="doc-view">{{ docView?.text ?? '' }}</pre>
      <template #footer>
        <div class="dialog-actions"><NButton size="small" type="primary" @click="docView = null">关闭</NButton></div>
      </template>
    </NModal>
  </div>
</template>

<style>
.settings-shell { display: flex; gap: 16px; height: 100%; min-height: 0; overflow: hidden; }
.settings-nav { width: 168px; flex-shrink: 0; border-right: 1px solid var(--line); padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; overflow-y: auto; }
.settings-nav-title { font-size: 13px; color: var(--muted); padding: 6px; }
.settings-nav-item { display: block; width: 100%; text-align: left; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--ink); font-size: 13px; cursor: pointer; }
.settings-nav-item:hover { background: var(--primary-weak); }
.settings-nav-item.active { background: var(--primary-weak); color: var(--primary); font-weight: 600; }
.settings-nav-item.danger-nav.active { background: var(--danger-surface, #fdecec); color: var(--danger); }
.settings-content { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; padding-right: 6px; }
.settings-msg { flex-shrink: 0; margin: 0 0 8px; }
.settings-page { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.settings-page-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: 4px; }
.manage-card { border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; margin-top: 12px; background: var(--panel); }
.info-dot { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-left: 6px; border-radius: 50%; border: 1px solid var(--line); color: var(--muted); font-size: 11px; vertical-align: middle; cursor: help; }
.pricing-mode-row { flex-shrink: 0; margin-bottom: 10px; }
.pricing-host { min-height: 0; }
.pricing-host > .settings-extras { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.data-manage-page > .manage-card:first-of-type { margin-top: 12px; }
.about-page { display: flex; flex-direction: column; gap: 12px; }
.about-hero { display: flex; gap: 14px; align-items: flex-start; padding: 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); }
.about-mark { width: 44px; height: 44px; flex-shrink: 0; border-radius: 12px; display: flex; align-items: center; justify-content: center; background: var(--primary); color: #fff; font-weight: 700; font-size: 20px; }
.about-title-wrap { min-width: 0; }
.about-desc { margin: 8px 0 0; font-size: 12px; line-height: 1.7; color: var(--text-secondary); max-width: 760px; }
.about-paths { border: 1px solid var(--line); border-radius: 10px; padding: 10px 14px; font-size: 12px; background: var(--panel); }
.about-paths > summary { cursor: pointer; color: var(--ink); }
.about-paths .about-grid { padding: 4px 0 0; border: 0; }
.doc-buttons { display: flex; gap: 8px; flex-wrap: wrap; }
.doc-view { margin: 0; max-height: 62vh; overflow: auto; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.65; padding: 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-2, transparent); }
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
.onboard-card { flex-shrink: 0; margin-bottom: 12px; padding: 12px 14px; border: 1px solid var(--primary-weak); border-radius: 12px; background: var(--primary-weak); }
.about-page .about-grid { padding: 12px 14px; }
.onboard-steps { margin: 0 0 10px; padding-left: 18px; font-size: 12px; line-height: 1.8; color: var(--ink); }
.onboard-steps b { color: var(--primary); }
.about-grid > div { display: flex; flex-direction: column; gap: 4px; }
.dim { color: var(--muted); }
.tag-pill { display: inline-block; padding: 2px 8px; border-radius: 6px; background: var(--primary-weak); color: var(--ink); font-size: 11px; width: fit-content; }
.log-view { margin: 0 0 12px; padding: 10px 12px; max-height: 280px; overflow: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-2, transparent); font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.55; white-space: pre-wrap; word-break: break-all; }
</style>
