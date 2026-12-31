<script setup lang="ts">
// 来源与费率（2026-12-27）：38 个候选目录、16 款只读适配器、L4 自定义来源、一键初始化、
// 缓存三价 + 计价单位切换 + 定价表搜索筛选、模板 v1 严格导出/导入、固定表高分页与同步状态。
// 全部本地，绝不联网调价。

import { ref, computed, inject, onMounted, onUnmounted, watch } from 'vue';
import { NButton, NInput, NInputNumber, NSelect, NTag, NEmpty, NColorPicker, NCheckbox, NDrawer, NDrawerContent, NSpin } from 'naive-ui';
import {
  molensApi, fmtTime, fmtPercent,
  type SourceView, type SourceDocView, type CustomSourceView,
  type PricingDocView, type PriceRuleView, type CreditsView, type PricingInitView,
  type PricingValidateView, type SettingsView as SettingsViewData, type PricingRecalcSummaryView,
} from '../api.ts';
import { normalizeSoftware } from '../../../core/software.ts';
import { resolveColorHex } from '../../../core/source-colors.ts';
import { useUsageFilter } from '../composables/useUsageFilter.ts';
import { pageCount, pageSlice } from '../../../core/paging.ts';
import { inputWithCacheOf, cachePolicyOf } from '../../../core/cache-policy.ts';
import { findDuplicateRuleIndex } from '../../../core/rule-key.ts';
import { sourceSearchText } from '../../../core/source-search.ts';
import { costText } from '../cost.ts';
import { friendlyError } from '../errors.ts';
import { adapterStatus, usageStatus, accessStatus, collectStatus, collectStatusHint, isCollecting,
  matchesStatusFilter, statusOptionsOf, STATUS_COLUMN_LABELS,
  type SourceState, type SourceStatusColumn, type SourceStatusContext } from '../source-status.ts';

const props = defineProps<{ wizardOnly?: boolean; creditsOnly?: boolean; pricingOnly?: boolean; prefsOnly?: boolean }>();
const emit = defineEmits<{ (e: 'open-wizard'): void; (e: 'open-pricing'): void }>();
const f = inject('usageFilter') as ReturnType<typeof useUsageFilter>;
const settingsAction = inject('settingsAction', ref<string | null>(null));
const settings = computed(() => f.settings.value);
const unitFactor = computed(() => settings.value?.priceUnit === 'per1M' ? 1000 : 1);
const unitName = computed(() => settings.value?.priceUnit === 'per1M' ? '1M' : '1K');

const sources = ref<SourceView[]>([]);
const detailed = ref<Array<{ id: string; label: string; paths: string[]; files: string[] }>>([]);
const sourceDoc = ref<SourceDocView>({ version: 1, custom: [], enabledCandidates: [] });
const pricing = ref<PricingDocView>({ version: 1, rules: [] });
const credits = ref<CreditsView>({ snapshots: [], events: [] });
const note = ref('');
const error = ref('');
const loading = ref(true);
const freshEvents = ref<Awaited<ReturnType<typeof molensApi.events>>>([]);
const defaultsRules = ref<PriceRuleView[]>([]);

const emptyRateForm = () => ({
  upstream: '', model: '', software: '', effectiveFrom: '', effectiveTo: '', currency: 'CNY',
  input: null as number | null, output: null as number | null, cacheRead: null as number | null,
  cacheWrite: null as number | null, reasoning: null as number | null, points: null as number | null,
});
const ruleForm = ref(emptyRateForm());
const credit = ref({ software: '', provider: '', balance: 0, unit: 'points', note: '' });
const ADAPTER_TEMPLATES = [
  { label: '通用字段映射', value: '' },
  { label: 'CodeArts 协议', value: 'codearts' },
  { label: '千问协议', value: 'qwen' },
  { label: 'ZCode 协议', value: 'zcode' },
  { label: 'MiniMax 协议', value: 'minimax' },
  { label: 'WPS 灵犀协议', value: 'lingxi' },
  { label: 'AutoClaw 协议', value: 'autoclaw' },
] as const;
const customForm = ref({ label: '', path: '', format: 'jsonl' as 'jsonl' | 'json', mappingText: '', adapterId: '' });
const initPreview = ref<PricingInitView | null>(null);
/** 自定义来源抽屉开关（从数据来源页头部打开，不再占用表格下方高度）。 */
const customOpen = ref(false);
/** 初始化向导的一行草稿：价格可为空（= 没有价目，不是 0 价）。 */
type InitDraftRow = Omit<PriceRuleView, 'inputPer1K' | 'outputPer1K'>
  & { inputPer1K?: number; outputPer1K?: number; calls: number; tokens: number; missing?: boolean };
const initDraft = ref<InitDraftRow[]>([]);
/** 内置默认价目表的条数（向导按钮上显示）。 */
const defaultsCount = ref(0);
const wizardPage = ref(1);
const pageSize = ref<15 | 50 | 100 | 200 | 500 | 1000>(50);
const initQuery = ref('');
const initUpstream = ref<string | null>(null);
/** 只看本机账本里出现过的模型（默认开）：内置参考价目有 200+ 条，本机没用过的不该占满表格。 */
const initOnlyLocal = ref(true);
const filteredInitDraft = computed(() => {
  const q = initQuery.value.trim().toLowerCase();
  return initDraft.value.filter(d =>
    (!initOnlyLocal.value || d.calls > 0)
    && (!initUpstream.value || d.upstream === initUpstream.value)
    && (!q || `${d.upstream} ${d.model}`.toLowerCase().includes(q)));
});
const initUpstreamOptions = computed(() => [...new Set(initDraft.value.map(d => d.upstream))].sort()
  .map(u => ({ label: u === '*' ? '* （内置价目表·任意渠道通配）' : u, value: u })));
const wizardPages = computed(() => pageCount(filteredInitDraft.value.length, pageSize.value));
const pagedInitDraft = computed(() => pageSlice(filteredInitDraft.value, wizardPage.value, pageSize.value));
const initCreditRows = ref<Array<{ provider: string; balance: number; unit: string }>>([]);
/** 向导内部分页签：费率草稿 / 余额登记 并排时两边都挤（余额第一列被压到 60px 截断），改成页签各自占满宽度。 */
const wizardTab = ref<'draft' | 'credit'>('draft');

const filters = ref({ search: '', upstream: '', basis: 'all', effective: 'all', sort: 'calls' });
const rulePage = ref(1);
/** 每页条数（可调）——分页要名副其实：一页就是这些行，不另开表内滚动。 */
const rulePageSize = ref<15 | 50 | 100 | 200 | 500 | 1000>(15);
const importPreview = ref<PricingValidateView | null>(null);
const importStrategy = ref<'skip' | 'overwrite'>('skip');
const fileInput = ref<HTMLInputElement | null>(null);

// 渠道候选 = 全量账本事件 ∪ 已配置来源 ∪ 用户规则 ∪ 内置默认价目表（避免只列最近 N 条事件里的几个来源）
const allConfiguredRules = computed(() => [...(pricing.value?.rules ?? []), ...defaultsRules.value]);
const upstreamOptions = computed(() => [...new Set([
  ...(freshEvents.value ?? []).map(e => e.upstream),
  ...sources.value.map(s => s.id),
  ...allConfiguredRules.value.map(r => r.upstream),
])].filter(Boolean).sort().map(u => ({ label: u, value: u })));
const modelOptions = computed(() => {
  const upstream = ruleForm.value.upstream;
  const ev = (freshEvents.value ?? []).filter(e => !upstream || e.upstream === upstream).map(e => e.model);
  const rm = allConfiguredRules.value.filter(r => !upstream || r.upstream === upstream).map(r => r.model);
  return [...new Set([...ev, ...rm])].filter(Boolean).sort().map(m => ({ label: m, value: m }));
});
const softwareOptions = computed(() => [...new Set((freshEvents.value ?? []).map(e => normalizeSoftware(e.software, e.upstream, e.source)))].sort().map(s => ({ label: s, value: s })));
const detailMap = computed(() => new Map(detailed.value.map(d => [d.id, d])));
const connectedIds = computed(() => new Set(sources.value.filter(s => s.enabled).map(s => s.id)));

const statsByRule = computed(() => {
  const map = new Map<string, { calls: number; tokens: number; inputWithCache: number; cacheTokens: number; basis: Record<string, number> }>();
  for (const e of freshEvents.value ?? []) {
    const key = `${e.upstream}::${e.model}`;
    const prev = map.get(key) ?? { calls: 0, tokens: 0, inputWithCache: 0, cacheTokens: 0, basis: {} };
    prev.calls++;
    prev.tokens += (e.tokens_in ?? 0) + (e.tokens_out ?? 0);
    // 按各来源自己的缓存口径换算含缓存输入（Anthropic 系 input 不含缓存，OpenAI 系 input 含缓存）
    prev.inputWithCache += inputWithCacheOf(e.source, e.tokens_in ?? 0, e.tokens_cache_read ?? 0, e.tokens_cache_write ?? 0);
    prev.cacheTokens += (e.tokens_cache_read ?? 0) + (e.tokens_cache_write ?? 0);
    if (e.cost_basis) prev.basis[e.cost_basis] = (prev.basis[e.cost_basis] ?? 0) + 1;
    map.set(key, prev);
  }
  return map;
});

function cacheHitRate(upstream: string, model: string): number | null {
  const s = statsByRule.value.get(`${upstream}::${model}`);
  if (!s || s.inputWithCache <= 0) return null;
  return s.cacheTokens / s.inputWithCache;
}

/** 该来源的缓存口径（数据来源表「缓存口径」列）：INCLUSIVE=输入已含缓存 / EXCLUSIVE=输入不含缓存。 */
function cachePolicyLabel(sourceId: string): string {
  return cachePolicyOf(sourceId).inputIncludesCacheRead ? '输入含缓存' : '输入不含缓存';
}

/** 规则截止时刻：纯日期（yyyy-MM-dd）按当地当天 23:59:59.999 算，避免「填了截止日当天却已判过期」。 */
function endOfRule(effectiveTo: string): number {
  return effectiveTo.length <= 10 ? new Date(`${effectiveTo}T23:59:59.999`).getTime() : Date.parse(effectiveTo);
}

const filteredRules = computed(() => {
  const q = filters.value.search.trim().toLowerCase();
  const now = Date.now();
  return pricing.value.rules.map((r, index) => ({ ...r, _index: index }))
    .filter(r => {
      if (q && !`${r.model} ${r.upstream} ${r.software ?? ''}`.toLowerCase().includes(q)) return false;
      if (filters.value.upstream && r.upstream !== filters.value.upstream) return false;
      if (filters.value.basis !== 'all') {
        const b = statsByRule.value.get(`${r.upstream}::${r.model}`)?.basis ?? {};
        const priced = (b.reported ?? 0) + (b.priced ?? 0) + (b.estimated ?? 0);
        if (filters.value.basis === 'missing' ? priced > 0 : !(b[filters.value.basis] > 0)) return false;
      }
      if (filters.value.effective === 'active' && r.effectiveTo && endOfRule(r.effectiveTo) < now) return false;
      if (filters.value.effective === 'expired' && !(r.effectiveTo && endOfRule(r.effectiveTo) < now)) return false;
      return true;
    })
    .sort((a, b) => {
      if (filters.value.sort === 'model') return a.model.localeCompare(b.model);
      if (filters.value.sort === 'input') return (b.inputPer1K ?? 0) - (a.inputPer1K ?? 0);
      return (statsByRule.value.get(`${b.upstream}::${b.model}`)?.calls ?? 0)
        - (statsByRule.value.get(`${a.upstream}::${a.model}`)?.calls ?? 0);
    });
});

const pagedRules = computed(() => pageSlice(filteredRules.value, rulePage.value, rulePageSize.value));
const rulePages = computed(() => pageCount(filteredRules.value.length, rulePageSize.value));
// 过滤条件变了就回到第一页（否则可能停在越界页上，看起来像"没数据"）
watch(filteredRules, () => { rulePage.value = 1; });

function fmtUnitPrice(per1K?: number | null): string {
  return per1K === undefined || per1K === null ? '—' : String(Math.round(per1K * unitFactor.value * 1e6) / 1e6);
}
function toStored(display?: number | null): number | undefined {
  return display === undefined || display === null ? undefined : Math.round((display / unitFactor.value) * 1e6) / 1e6;
}
function fromStored(stored?: number | null): number | null {
  return stored === undefined || stored === null ? null : Math.round(stored * unitFactor.value * 1e6) / 1e6;
}

/** 价格输入框的占位说明：缓存读/写按输入价回退、推理按输出价回退（口径见 core/pricing.ts）。 */
function initPlaceholder(d: { missing?: boolean }, key: string): string {
  if (d.missing) return '缺价目';
  if (key === 'cacheReadPer1K' || key === 'cacheWritePer1K') return '= 输入价';
  if (key === 'reasoningPer1K') return '单独计价（空=含在输出内）';
  return '请输入';
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [s, d, doc, p, c, ev, st, ss, def] = await Promise.all([
      molensApi.sourcesList(), molensApi.sourcesDetailed(), molensApi.sourcesGet(),
      molensApi.pricingGet(), molensApi.creditsGet(), molensApi.events({ days: 0, status: 'all', limit: 0 }),
      molensApi.settingsGet(), molensApi.sourceStates(), molensApi.pricingExport('defaults'),
    ]);
    sources.value = s; detailed.value = d; sourceDoc.value = doc;
    pricing.value = p; credits.value = c; freshEvents.value = ev; defaultsRules.value = def.rules;
    sourceStates.value = ss;
    if (f.settings.value) Object.assign(f.settings.value, st);
  } catch (e) { error.value = friendlyError(e); }
  finally { loading.value = false; }
}

const isDark = () => document.documentElement.classList.contains('dark');

async function assignSourceColor(sourceId: string, value: number | string): Promise<void> {
  const next: Record<string, number | string> = { ...(settings.value?.colorSlots ?? {}) };
  if (typeof value === 'string') {
    next[sourceId] = value.toLowerCase();
  } else if (value === 0) {
    delete next[sourceId];
  } else {
    for (const [k, v] of Object.entries(next)) if (v === value) delete next[k];
    next[sourceId] = value;
  }
  await setPreference({ colorSlots: next });
}

async function setPreference(patch: Parameters<typeof molensApi.settingsSave>[0]): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave(patch);
    if (f.settings.value) Object.assign(f.settings.value, saved);
    note.value = '偏好已保存并即时生效';
  } catch (e) { error.value = friendlyError(e); }
}

/** 切换缓存命中率口径：保存后立即重算用量页（分子/分母都变，不刷新看不到新结果）。 */
async function setCacheHitMode(mode: 'all' | 'cached-only'): Promise<void> {
  error.value = '';
  try {
    const saved = await molensApi.settingsSave({ cacheHitRateMode: mode });
    if (f.settings.value) Object.assign(f.settings.value, saved);
    note.value = mode === 'all'
      ? '缓存命中率口径：全部来源（未上报缓存的来源按命中 0 计入分母）'
      : '缓存命中率口径：仅上报过缓存的来源（未上报的来源不参与）';
    await f.refresh();
  } catch (e) { error.value = friendlyError(e); }
}

async function saveCustom(next: CustomSourceView[]): Promise<void> {
  sources.value = await molensApi.sourcesSave({ enabledCandidates: sourceDoc.value.enabledCandidates, custom: next });
  sourceDoc.value = await molensApi.sourcesGet();
}

function useDetectedPath(label: string, path: string): void {
  customForm.value = { label, path, format: 'jsonl', mappingText: '', adapterId: '' };
  customOpen.value = true;
  note.value = `已带入 ${label} 的真实路径，选择格式并补字段映射后可添加为自定义来源`;
}

async function addCustom(): Promise<void> {
  if (!customForm.value.label.trim() || !customForm.value.path.trim()) { error.value = '名称与只读文件路径必填'; return; }
  error.value = '';
  try {
    let mapping: Record<string, string> | undefined;
    if (customForm.value.mappingText.trim()) mapping = JSON.parse(customForm.value.mappingText) as Record<string, string>;
    const entry: CustomSourceView = {
      id: `custom-${Date.now()}`, label: customForm.value.label.trim(),
      path: customForm.value.path.trim(), format: customForm.value.format,
      mapping, adapterId: customForm.value.adapterId || undefined, granularity: 'single', enabled: true,
    };
    await saveCustom([...sourceDoc.value.custom, entry]);
    customForm.value = { label: '', path: '', format: 'jsonl', mappingText: '', adapterId: '' };
    customOpen.value = false;
    note.value = '自定义来源已添加（只读，下轮采集生效）';
  } catch (e) { error.value = `添加失败：${friendlyError(e)}`; }
}

async function removeCustom(id: string): Promise<void> {
  error.value = '';
  try { await saveCustom(sourceDoc.value.custom.filter(c => c.id !== id)); note.value = '已移除自定义来源'; }
  catch (e) { error.value = friendlyError(e); }
}

/** 正在编辑的规则下标（null = 新增模式）。 */
const editingRuleIndex = ref<number | null>(null);

/** 点「编辑」：把该条规则载入上方表单，改完再保存。 */
function editRule(rule: PriceRuleView, index: number): void {
  editingRuleIndex.value = index;
  ruleForm.value = {
    upstream: rule.upstream,
    model: rule.model,
    software: rule.software ?? '',
    effectiveFrom: rule.effectiveFrom ?? '',
    effectiveTo: rule.effectiveTo ?? '',
    currency: rule.currency || 'CNY',
    input: fromStored(rule.inputPer1K),
    output: fromStored(rule.outputPer1K),
    cacheRead: fromStored(rule.cacheReadPer1K),
    cacheWrite: fromStored(rule.cacheWritePer1K),
    reasoning: fromStored(rule.reasoningPer1K),
    points: fromStored(rule.pointsPer1K),
  };
  note.value = `正在编辑「${rule.upstream} / ${rule.model}」：改完点「保存修改」`;
}

function cancelEditRule(): void {
  editingRuleIndex.value = null;
  ruleForm.value = emptyRateForm();
}

async function saveRule(): Promise<void> {
  if (!ruleForm.value.upstream || !ruleForm.value.model) { error.value = '请先从下拉选择渠道与模型'; return; }
  // 空价格 ≠ 0 元（免费）：留空就是「没有价目」，不写入——与初始化向导的口径一致，避免成本被算成 ¥0.00
  const inputPer1K = toStored(ruleForm.value.input);
  const outputPer1K = toStored(ruleForm.value.output);
  if (inputPer1K === undefined || outputPer1K === undefined) {
    error.value = '请填写输入与输出单价（留空 = 没有价目，不会写入；0 才是免费）';
    return;
  }
  error.value = '';
  try {
    const software = ruleForm.value.software.trim();
    const effectiveFrom = ruleForm.value.effectiveFrom.trim();
    const effectiveTo = ruleForm.value.effectiveTo.trim();
    const newRule: PriceRuleView = {
      upstream: ruleForm.value.upstream, model: ruleForm.value.model, currency: ruleForm.value.currency,
      inputPer1K,
      outputPer1K,
      cacheReadPer1K: toStored(ruleForm.value.cacheRead),
      cacheWritePer1K: toStored(ruleForm.value.cacheWrite),
      reasoningPer1K: toStored(ruleForm.value.reasoning),
      pointsPer1K: toStored(ruleForm.value.points),
      // P1-7：编辑/新增都保留 software 与生效期元数据（旧版编辑后这两个字段被丢掉）
      ...(software ? { software } : {}),
      ...(effectiveFrom ? { effectiveFrom } : {}),
      ...(effectiveTo ? { effectiveTo } : {}),
    };
    // 重复校验（P1-7）：按「渠道+模型+software+生效期」判重，同模型不同生效期/软件可共存
    const dupIndex = findDuplicateRuleIndex(pricing.value.rules, newRule, editingRuleIndex.value);
    if (dupIndex >= 0) {
      error.value = `相同渠道 + 模型 + 软件 + 生效期的规则已存在（第 ${dupIndex + 1} 条），请直接编辑或先删除旧规则，不能重复添加`;
      return;
    }
    // 编辑模式：就地替换该条（历史账本不变）
    if (editingRuleIndex.value !== null) {
      const idx = editingRuleIndex.value;
      const rules = pricing.value.rules.map((r, i) => (i === idx ? { ...newRule } : r));
      pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules });
      cancelEditRule();
      note.value = '费率规则已更新（历史账本不变）';
      return;
    }
    pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules: [...pricing.value.rules, newRule] });
    ruleForm.value = emptyRateForm();
    note.value = '费率规则已保存到本地 pricing.json（不联网调价）';
  } catch (e) { error.value = friendlyError(e); }
}

async function removeRule(index: number): Promise<void> {
  error.value = '';
  try {
    pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules: pricing.value.rules.filter((_, i) => i !== index) });
    note.value = '已删除费率规则（历史账本不变）';
  } catch (e) { error.value = friendlyError(e); }
}

async function addCredit(): Promise<void> {
  if (!credit.value.software || !credit.value.provider) { error.value = '请选择软件与提供方'; return; }
  error.value = '';
  try {
    await molensApi.creditSnapshot({ ...credit.value, source: 'manual' });
    credit.value = { software: '', provider: '', balance: 0, unit: 'points', note: '' };
    credits.value = await molensApi.creditsGet();
    note.value = '已登记余额快照（独立于调用账本）';
  } catch (e) { error.value = friendlyError(e); }
}

async function openInitWizard(): Promise<void> {
  error.value = '';
  try {
    initPreview.value = await molensApi.pricingInit();
    // 内置表条数（按钮上显示，让人知道「导入内置价目表」导入的是多大一张表）
    const t = await molensApi.pricingExport('defaults').catch(() => null);
    defaultsCount.value = t?.rules.length ?? 0;
    wizardPage.value = 1;
    initDraft.value = initPreview.value.models.map(m => ({
      // 没匹配到默认价目的模型：**价格留空**（不是 0）——0 在计价里等于「免费」，
      // 而它其实是「没有价目」；留空 + 缺价目标记，写入时也会跳过 → 账本继续显示「—」，不假装免费。
      ...(m.suggested ?? { upstream: m.upstream, model: m.model, currency: 'CNY' }),
      upstream: m.upstream, model: m.model, calls: m.calls, tokens: m.tokens,
      missing: !m.suggested,
    }));
    initCreditRows.value = upstreamOptions.value.map(u => ({ provider: u.value, balance: 0, unit: 'points' }));
    wizardTab.value = 'draft';
    note.value = '已生成费率草稿（含缓存三价）与余额登记行，可调整后一键写入；余额只需填写数字';
  } catch (e) { error.value = friendlyError(e); }
}

async function importDefaultsTable(): Promise<void> {
  error.value = '';
  try {
    // 与「导入本地模板」同一条路：内置表 → 严格校验 → 差异预览 → 写入（已有规则不覆盖，用户的修改优先）
    const res = await molensApi.pricingImportDefaults({ strategy: 'skip' });
    if (!res.ok) { error.value = (res.errors ?? []).join(' | '); return; }
    note.value = `已导入内置默认价目表：新增 ${res.added} · 跳过 ${res.skipped}（表内共 ${res.total ?? 0} 条）`
      + '；本机用过但表里没有价的模型仍显示「—」，可在下面的草稿里手填后再写入';
    await load();
  } catch (e) { error.value = friendlyError(e); }
}

async function applyInitWizard(): Promise<void> {
  error.value = '';
  try {
    // 只写「有价格」的规则：缺价目的行（价格为空）不写进费率表 → 账本里继续是「—」（不猜数也不假装免费）。
    const hasPrice = (d: InitDraftRow): d is InitDraftRow & { inputPer1K: number; outputPer1K: number } =>
      typeof d.inputPer1K === 'number' && typeof d.outputPer1K === 'number';
    const priced = initDraft.value.filter(
      (d): d is InitDraftRow & { inputPer1K: number; outputPer1K: number } => d.calls > 0 && hasPrice(d),
    );
    const skipped = initDraft.value.filter(d => d.calls > 0 && !hasPrice(d));
    const newRules: PriceRuleView[] = priced.map(d => ({
      upstream: d.upstream, model: d.model, currency: d.currency,
      inputPer1K: d.inputPer1K, outputPer1K: d.outputPer1K,
      cacheReadPer1K: d.cacheReadPer1K, cacheWritePer1K: d.cacheWritePer1K, reasoningPer1K: d.reasoningPer1K,
    }));
    const seen = new Set(pricing.value.rules.map(r => `${r.upstream}::${r.model}::${r.effectiveFrom ?? ''}`));
    const fresh = newRules.filter(r => { const k = `${r.upstream}::${r.model}::${r.effectiveFrom ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true; });
    pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules: [...pricing.value.rules, ...fresh] });
    initPreview.value = null;
    note.value = `已写入 ${fresh.length} 条新费率（跳过 ${newRules.length - fresh.length} 条重复）`
      + (skipped.length ? `；${skipped.length} 个模型没有价目，未写入（账本里仍显示「—」，可在上面手填后再写）` : '')
      + '；已有历史成本不变——要按新价目改历史，到「历史成本重算」确认应用';
  } catch (e) { error.value = friendlyError(e); }
}

async function applyInitBalances(): Promise<void> {
  const rows = initCreditRows.value.filter(r => r.balance > 0);
  if (!rows.length) { error.value = '请至少填写一个大于 0 的余额数字'; return; }
  error.value = '';
  try {
    for (const r of rows) {
      await molensApi.creditSnapshot({ software: 'manual', provider: r.provider, balance: r.balance, unit: r.unit, source: 'manual' });
    }
    credits.value = await molensApi.creditsGet();
    note.value = `已登记 ${rows.length} 条余额快照（无需逐条手填来源）`;
  } catch (e) { error.value = friendlyError(e); }
}

function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

async function exportPricing(scope: 'defaults' | 'user' | 'merged'): Promise<void> {
  error.value = '';
  try {
    const doc = await molensApi.pricingExport(scope);
    const stamp = new Date().toISOString().replace(/[-:]/g, '-').replace('T', ' ').slice(0, 19);
    downloadJson(`molens-pricing-${scope}-${stamp}.json`, doc);
    note.value = `已导出 ${scope} 范围费率模板（${doc.rules.length} 条，仅本机文件）`;
  } catch (e) { error.value = friendlyError(e); }
}

async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  error.value = '';
  importPreview.value = null;
  try {
    const text = await file.text();
    importText.value = text;
    const result = await molensApi.pricingValidate(text);
    importPreview.value = result;
    if (!result.ok) error.value = (result.errors ?? []).join(' | ');
    else note.value = `模板校验通过：${result.doc?.rules.length ?? 0} 条规则，请确认导入策略`;
  } catch (e) { error.value = `读取失败：${friendlyError(e)}`; }
  finally { input.value = ''; }
}

async function confirmImport(): Promise<void> {
  if (!importPreview.value?.ok) return;
  // 重新读取校验结果对应的文本：validate 不持久保存原文，因此用隐藏缓存
  if (!importText.value) { error.value = '请重新选择文件'; return; }
  error.value = '';
  try {
    const res = await molensApi.pricingImport({ jsonText: importText.value, strategy: importStrategy.value });
    if (!res.ok) { error.value = (res.errors ?? []).join(' | '); return; }
    note.value = `导入完成：新增 ${res.added} · 覆盖 ${res.overwritten} · 跳过 ${res.skipped}`;
    importPreview.value = null;
    importText.value = '';
    await load();
  } catch (e) { error.value = friendlyError(e); }
}

const importText = ref('');

// ── 历史成本重算（2026-12-28）：成本快照入库即定价后，改价只影响之后入库的事件；要改历史必须显式重算 ──
const recalcDays = ref<number>(0);
const recalcBusy = ref(false);
const recalcPreview = ref<PricingRecalcSummaryView | null>(null);
async function previewRecalc(): Promise<void> {
  recalcBusy.value = true;
  error.value = '';
  try {
    recalcPreview.value = await molensApi.pricingRecalcPreview(recalcDays.value);
    if (!recalcPreview.value.changed) note.value = '按当前费率表重算：没有需要更新的行（历史成本已与规则一致）';
  } catch (e) { error.value = `预览失败：${friendlyError(e)}`; }
  finally { recalcBusy.value = false; }
}
async function confirmRecalc(): Promise<void> {
  if (!recalcPreview.value) return;
  recalcBusy.value = true;
  error.value = '';
  try {
    const r = await molensApi.pricingRecalc(recalcDays.value);
    recalcPreview.value = null;
    note.value = `历史成本已重算：扫描 ${r.scanned} 条，更新 ${r.changed} 条，仍缺价目 ${r.missing} 条；重算后合计 ${costText(r.after, 'all')}`;
    await load();
  } catch (e) { error.value = `重算失败：${friendlyError(e)}`; }
  finally { recalcBusy.value = false; }
}
const sourceSearch = ref('');
/** 多路径 / 多文件按分隔符拆成逐行展示，避免单个路径把列宽无限撑开。 */
function splitLines(text: string | undefined, sep: ';' | ','): string[] {
  const out = (text ?? '').split(sep).map(x => x.trim()).filter(Boolean);
  return out.length ? out : ['—'];
}

const STATUS_COLUMNS: SourceStatusColumn[] = ['adapter', 'usage', 'access', 'collect'];
const statusFilters = ref<Record<SourceStatusColumn, string | null>>({
  adapter: null, usage: null, access: null, collect: null,
});

const sourceStates = ref<Record<string, SourceState>>({});
/** 四列状态判定上下文：detailMap / sourceStates / 最近一轮采集回显。 */
const statusCtx = computed<SourceStatusContext>(() => ({
  detailPaths: new Map([...detailMap.value.entries()].map(([id, d]) => [id, d.paths])),
  states: sourceStates.value,
  lastIngest: settings.value?.lastIngest ?? null,
}));

const sourcePage = ref(1);
const filteredSources = computed(() => {
  // 关键词只搜稳定字段（软件名/类型/说明/命令/路径），状态标签不参与 includes——
  // 状态每 15s 变化，若参与搜索会让匹配行凭空消失；四列状态各自独立下拉筛选，与关键词 AND 组合。
  const q = sourceSearch.value.trim().toLowerCase();
  return sources.value.filter(s =>
    (!q || sourceSearchText(s, detailMap.value.get(s.id)?.paths ?? s.paths).includes(q))
    && STATUS_COLUMNS.every(col => matchesStatusFilter(s, statusCtx.value, statusFilters.value[col])));
});
/** 已实现并注册的专用适配器数量：跟随来源清单自动算，避免文案与注册表脱节。 */
const adapterCount = computed(() => sources.value.filter(s => s.adapterImplemented).length);
const sourcePages = computed(() => pageCount(filteredSources.value.length, pageSize.value));
const pagedSources = computed(() => pageSlice(filteredSources.value, sourcePage.value, pageSize.value));
watch([sourceSearch, statusFilters], () => { sourcePage.value = 1; }, { deep: true });
/** 采集状态轮询句柄（主进程每轮采集都更新 source-states ⇒ 界面上的状态是活的）。 */
let liveTimer: number | null = null;

async function collectOne(id: string): Promise<void> {
  error.value = '';
  sourceStates.value = { ...sourceStates.value, [id]: { status: 'collecting', at: new Date().toISOString(), inserted: 0 } };
  try {
    const res = await molensApi.ingestSource(id);
    sourceStates.value = await molensApi.sourceStates();
    if (!res.ok) { error.value = `${id} 采集失败：${res.error ?? '未知'}`; return; }
    note.value = `${id} 单来源采集完成：新增 ${res.inserted ?? 0} 条 · 重放跳过 ${res.duplicates ?? 0} 条 · 扫描 ${res.rows ?? 0} 行 · ${fmtTime(res.at ?? nowIso())}`;
    await f.loadSettings();
    if (f.summary.value) await f.refresh();
    await load();
  } catch (e) { error.value = friendlyError(e); }
}

function nowIso(): string { return new Date().toISOString(); }


onMounted(async () => {
  await load();
  if (props.wizardOnly) await openInitWizard();
  // 采集状态是「活的」：主进程每轮采集都会更新 source-states ⇒ 这里定时拉一次，
  // 免得页面停在一轮之前的结果上（用户看到的「未采集/未接入」就是这么来的）。
  liveTimer = window.setInterval(() => {
    void molensApi.sourceStates().then(next => { sourceStates.value = next; }).catch(() => {});
  }, 5000);
});
onUnmounted(() => { if (liveTimer) window.clearInterval(liveTimer); });
</script>

<template>
  <div class="settings-extras" :class="{ 'ex-fill': !props.prefsOnly && !props.creditsOnly }">
    <template v-if="prefsOnly">
      <!-- 采集与刷新：只放「多久采一次」这类会触发后台动作的项 -->
      <div class="pref-grid">
        <div class="pref-item">
          <span class="pref-label">自动采集周期</span>
          <NSelect :value="settings?.ingestIntervalSec ?? 30" size="tiny" style="width: 92px"
            :options="[{ label: '30 秒', value: 30 }, { label: '60 秒', value: 60 }, { label: '300 秒', value: 300 }]"
            @update:value="(v: 30 | 60 | 300) => setPreference({ ingestIntervalSec: v })" />
        </div>
      </div>
      <!-- 显示与口径：纯展示口径，不影响采集行为 -->
      <div class="pref-grid">
        <div class="pref-item">
          <span class="pref-label">时间精度</span>
          <NSelect :value="settings?.timePrecision ?? 'day'" size="tiny" style="width: 108px"
            :options="[{ label: '到日', value: 'day' }, { label: '到时分秒', value: 'minute' }]"
            @update:value="(v: 'day' | 'minute') => setPreference({ timePrecision: v })" />
        </div>
        <div class="pref-item">
          <span class="pref-label">缓存命中率口径</span>
          <NSelect :value="settings?.cacheHitRateMode ?? 'all'" size="tiny" style="width: 168px"
            :options="[
              { label: '全部来源（含未上报缓存）', value: 'all' },
              { label: '仅上报过缓存的来源', value: 'cached-only' },
            ]"
            @update:value="(v: 'all' | 'cached-only') => setCacheHitMode(v)" />
        </div>
        <div class="pref-item">
          <span class="pref-label">单价显示单位</span>
          <NSelect :value="settings?.priceUnit ?? 'per1K'" size="tiny" style="width: 108px"
            :options="[{ label: '每 1K', value: 'per1K' }, { label: '每百万', value: 'per1M' }]"
            @update:value="(v: 'per1K' | 'per1M') => setPreference({ priceUnit: v })" />
        </div>
        <div class="pref-item">
          <label class="pref-label"><input type="checkbox"
            :checked="settings?.showLatency !== false"
            @change="setPreference({ showLatency: ($event.target as HTMLInputElement).checked })" /> 显示延迟指标</label>
        </div>
        <div class="pref-item">
          <label class="pref-label"><input type="checkbox"
            :checked="settings?.calendarFollowWindow === true"
            @change="setPreference({ calendarFollowWindow: ($event.target as HTMLInputElement).checked })" /> 日历跟随时间窗口</label>
        </div>
      </div>
      <!-- 同步状态：独立一行，避免和配置项挤在一起 -->
      <p class="pref-sync-line">
        <span class="pref-sync-dot" :class="{ ok: settings?.lastIngest?.ok !== false, bad: settings?.lastIngest?.ok === false }" />
        {{ settings?.lastIngest
          ? `上次采集 ${fmtTime(settings.lastIngest.at)} · ${settings.lastIngest.ok ? `+${settings.lastIngest.inserted} 条` : '失败'}`
          : '尚未采集，等待首轮自动采集' }}
      </p>
    </template>
    <!-- 模板导入预览/确认：放在所有 tab 之外，费率页选完文件也能直接确认导入 -->
    <div v-if="importPreview" class="wizard-card">
      <div class="section-head"><h4 style="margin: 0; font-size: 13px">模板导入预览（molens-pricing/v1）</h4>
        <div class="head-actions">
          <NSelect v-model:value="importStrategy" size="tiny" style="width: 140px"
            :options="[{ label: '合并（跳过重复）', value: 'skip' }, { label: '覆盖重复', value: 'overwrite' }]" />
          <NButton size="tiny" type="primary" :disabled="!importPreview.ok" @click="confirmImport">确认导入</NButton>
          <NButton size="tiny" quaternary @click="importPreview = null; importText = ''">取消</NButton>
        </div>
      </div>
      <template v-if="importPreview.ok">
        <p class="note">共 {{ importPreview.doc?.rules.length }} 条 ·
          {{ importStrategy === 'skip' ? (importPreview.preview?.skip.added ?? 0) : (importPreview.preview?.overwrite.added ?? 0) }} 新增，
          {{ importStrategy === 'overwrite' ? (importPreview.preview?.overwrite.overwritten ?? 0) : 0 }} 覆盖，
          跳过 {{ importPreview.preview?.skip.skipped ?? 0 }}</p>
      </template>
      <p v-else class="error">{{ (importPreview.errors ?? []).join(' | ') }}</p>
    </div>

    <template v-if="!wizardOnly && !creditsOnly && !pricingOnly && !prefsOnly">
    <div class="section-head ex-head">
      <h3 class="seg-title" style="margin: 0">数据来源与能力
        <span class="info-dot" title="墨桥模型通路 + 本机只读采集 + 自定义来源；只读取本机真实数据，绝不联网同步。">ⓘ</span>
      </h3>
      <div class="head-actions">
        <NButton size="tiny" @click="customOpen = true">自定义来源…</NButton>
      </div>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="note" class="ok">{{ note }}</p>

    <section id="sec-sources" class="anchor-section source-section">
      <div class="rule-form filter-bar">
        <NInput v-model:value="sourceSearch" size="tiny" clearable placeholder="查询软件 / 路径 / 口径说明" style="width: 230px" />
        <NSelect v-for="col in STATUS_COLUMNS" :key="col" v-model:value="statusFilters[col]"
          size="tiny" clearable :placeholder="STATUS_COLUMN_LABELS[col]" style="width: 168px"
          :options="statusOptionsOf(col)" />
        <span class="note">{{ filteredSources.length }} / {{ sources.length }} 个来源 · 已接入 {{ adapterCount }} 个本机来源</span>
      </div>
      <div class="table-scroll fixed-table source-wrap">
        <div v-if="loading" class="table-loading"><NSpin size="small" /> 加载中…</div>
        <table v-else class="grid sticky-table source-table">
          <thead><tr>
            <th class="col-idx">#</th><th class="col-name">软件</th><th class="col-kind">类型</th><th class="col-cmd">启动命令</th><th class="col-status">适配状态</th>
            <th class="col-usage">用量状态</th><th class="col-access">接入状态</th>
            <th class="col-path">本机路径</th><th class="col-files">数据文件</th>
            <th class="col-caps">能力</th><th class="col-cache">缓存口径</th><th class="col-note">口径说明</th>
            <th class="col-collect">采集状态</th><th class="col-op">操作 / 色槽</th>
          </tr></thead>
          <tbody>
            <tr v-for="(s, idx) in pagedSources" :key="s.id">
              <td class="num col-idx">{{ (sourcePage - 1) * pageSize + idx + 1 }}</td>
              <td class="col-name">{{ s.label }}</td>
              <td class="col-kind">
                <NTag size="tiny" :type="s.id.startsWith('custom-') ? 'warning' : 'default'" :bordered="false" round>
                  {{ s.id.startsWith('custom-') ? '自定义' : '预置' }}
                </NTag>
                <NTag v-if="s.agentType" size="tiny" type="info" :bordered="false" round style="margin-left:3px">
                  {{ ({ cli: 'CLI', desktop: '桌面', web: 'Web' } as Record<string, string>)[s.agentType] ?? s.agentType }}
                </NTag>
              </td>
              <td class="mono col-cmd">{{ s.startupCommand || '—' }}</td>
              <td class="col-status">
                <NTag size="tiny" :type="adapterStatus(s, statusCtx).type" :bordered="false" round>{{ adapterStatus(s, statusCtx).label }}</NTag>
              </td>
              <td class="col-usage">
                <NTag size="tiny" :type="usageStatus(s).type" :bordered="false" round>{{ usageStatus(s).label }}</NTag>
              </td>
              <td class="col-access">
                <NTag size="tiny" :type="accessStatus(s, statusCtx).type" :bordered="false" round>{{ accessStatus(s, statusCtx).label }}</NTag>
              </td>
              <td class="mono col-path" :title="(detailMap.get(s.id)?.paths ?? s.paths).join(' ; ')">
                <div v-for="(p, i) in splitLines((detailMap.get(s.id)?.paths ?? s.paths).join(' ; '), ';')" :key="i" class="path-line">{{ p }}</div>
              </td>
              <td class="mono col-files" :title="detailMap.get(s.id)?.files?.join(', ')">
                <div v-for="(f, i) in splitLines(detailMap.get(s.id)?.files?.join(', '), ',')" :key="i" class="path-line">{{ f }}</div>
              </td>
              <td class="col-caps">
                <div v-if="s.capabilities.length" class="cap-tags">
                  <NTag v-for="c in s.capabilities" :key="c" size="tiny" :bordered="false">{{ c }}</NTag>
                </div>
                <span v-else class="note">—</span>
              </td>
              <td class="col-cache">
                <span v-if="!s.capabilities.includes('cacheTokens')" class="note">—</span>
                <NTag v-else size="tiny" :bordered="false"
                  :type="cachePolicyLabel(s.id) === '输入含缓存' ? 'info' : 'warning'"
                  :title="`${cachePolicyLabel(s.id)}：${cachePolicyLabel(s.id) === '输入含缓存'
                    ? 'tokens_in 已包含缓存读（含缓存输入 = max(tokens_in, 缓存)）'
                    : 'tokens_in 不含缓存读（含缓存输入 = tokens_in + 缓存）'}`">
                  {{ cachePolicyLabel(s.id) }}
                </NTag>
              </td>
              <td class="note col-note" :title="s.noUsage ? '本机不落盘，无法自动采集；可经墨桥通路或对应产品账户页查看' : (s.note || '—')">
                {{ s.noUsage ? '本机不落盘，无法自动采集；可经墨桥通路或对应产品账户页查看' : (s.note || '—') }}
              </td>
              <td class="col-collect">
                <NTag size="tiny" :type="collectStatus(s, statusCtx).type" :bordered="false" round
                  :title="collectStatusHint(s, statusCtx)">
                  <span v-if="isCollecting(s, statusCtx)" class="status-pulse" />{{ collectStatus(s, statusCtx).label }}
                </NTag>
              </td>
              <td class="col-op">
                <div class="op-inner">
                  <NButton v-if="s.enabled || s.adapterImplemented" size="tiny" quaternary
                    :disabled="isCollecting(s, statusCtx)" @click="collectOne(s.id)">单采</NButton>
                  <NButton v-else-if="detailMap.get(s.id)?.paths.length && !s.noUsage" size="tiny" quaternary
                    @click="useDetectedPath(s.label, detailMap.get(s.id)!.paths[0])">带入路径</NButton>
                  <span v-else class="note">—</span>
                  <NButton v-if="s.id.startsWith('custom-')" size="tiny" quaternary type="error"
                    @click="removeCustom(s.id)">删除</NButton>
                  <NColorPicker size="small" :show-alpha="false" :modes="['hex']"
                    :value="resolveColorHex(s.id, settings?.colorSlots ?? {}, isDark())"
                    title="点击选择颜色"
                    @update:value="(v: string) => assignSourceColor(s.id, v)" />
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pager">
        <span class="note">每页</span>
        <NSelect :value="pageSize" size="tiny" style="width: 96px"
          :options="[{ label: '50', value: 50 }, { label: '100', value: 100 },
            { label: '200', value: 200 }, { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
          @update:value="(v: 50 | 100 | 200 | 500 | 1000) => { pageSize = v; sourcePage = 1; }" />
        <template v-if="sourcePages > 1">
          <NButton size="tiny" :disabled="sourcePage <= 1" @click="sourcePage--">上一页</NButton>
          <span class="note">第 {{ sourcePage }} / {{ sourcePages }} 页 · 共 {{ filteredSources.length }} 条</span>
          <NButton size="tiny" :disabled="sourcePage >= sourcePages" @click="sourcePage++">下一页</NButton>
        </template>
        <span v-else class="note">共 {{ filteredSources.length }} 条</span>
      </div>
    </section>

    </template>

    <template v-if="pricingOnly">
    <section id="sec-pricing" class="anchor-section pricing-fill">
    <div class="section-head" style="margin-top: 0">
      <h3 class="seg-title" style="margin: 0">本地费率表（显示单位：每 {{ unitName }} Tokens，内部按每 1K 存储）</h3>
      <div class="head-actions">
        <NButton size="tiny" @click="exportPricing('user')">导出用户费率</NButton>
        <NButton size="tiny" quaternary @click="exportPricing('merged')">导出合并视图</NButton>
        <NButton size="tiny" type="primary" @click="fileInput?.click()">导入本地模板</NButton>
        <input ref="fileInput" type="file" accept=".json,application/json" style="display: none" @change="onImportFile" />
      </div>
    </div>
    <p class="note setting-hint">reported 优先；缓存读/写留空时回退至输入单价；推理单价仅在填写时单独计价（留空 = 已含在输出 token 内，不重复计）；软件 / 生效期留空 = 通用长期；内置默认价目模式由顶部开关决定。</p>
    <div class="rule-form">
      <NSelect v-model:value="ruleForm.upstream" size="tiny" filterable placeholder="渠道" style="width: 130px" :options="upstreamOptions" />
      <NSelect v-model:value="ruleForm.model" size="tiny" filterable placeholder="模型" style="width: 180px" :options="modelOptions" />
      <NInput v-model:value="ruleForm.software" size="tiny" placeholder="软件（可选）" style="width: 110px" />
      <NInput v-model:value="ruleForm.effectiveFrom" size="tiny" placeholder="生效起 yyyy-MM-dd" style="width: 130px" />
      <NInput v-model:value="ruleForm.effectiveTo" size="tiny" placeholder="生效止 yyyy-MM-dd" style="width: 130px" />
      <NInput v-model:value="ruleForm.currency" size="tiny" placeholder="币种" style="width: 66px" />
      <NInputNumber v-model:value="ruleForm.input" size="tiny" :placeholder="`输入/${unitName}`" :min="0" :step="0.001" style="width: 100px" />
      <NInputNumber v-model:value="ruleForm.output" size="tiny" :placeholder="`输出/${unitName}`" :min="0" :step="0.001" style="width: 100px" />
      <NInputNumber v-model:value="ruleForm.cacheRead" size="tiny" :placeholder="`缓存读/${unitName}（空回退）`" :min="0" :step="0.001" style="width: 145px" />
      <NInputNumber v-model:value="ruleForm.cacheWrite" size="tiny" :placeholder="`缓存写/${unitName}（空回退）`" :min="0" :step="0.001" style="width: 145px" />
      <NInputNumber v-model:value="ruleForm.reasoning" size="tiny" :placeholder="`推理/${unitName}（空=含在输出）`" :min="0" :step="0.001" style="width: 140px" />
      <NInputNumber v-model:value="ruleForm.points" size="tiny" placeholder="积分/1K（可选）" :min="0" :step="0.001" style="width: 120px" />
      <NButton size="tiny" type="primary" @click="saveRule">{{ editingRuleIndex !== null ? '保存修改' : '添加规则' }}</NButton>
      <NButton v-if="editingRuleIndex !== null" size="tiny" quaternary @click="cancelEditRule">取消编辑</NButton>
    </div>

    <div class="rule-form filter-bar">
      <NInput v-model:value="filters.search" size="tiny" clearable placeholder="搜索模型 ID / 名称 / 渠道" style="width: 230px" />
      <NSelect v-model:value="filters.upstream" size="tiny" clearable placeholder="全部渠道" style="width: 130px" :options="upstreamOptions" />
      <NSelect v-model:value="filters.basis" size="tiny" style="width: 130px"
        :options="[{ label: '全部口径', value: 'all' }, { label: 'reported', value: 'reported' }, { label: 'priced', value: 'priced' }, { label: 'estimated', value: 'estimated' }, { label: '仅缺价目', value: 'missing' }]" />
      <NSelect v-model:value="filters.effective" size="tiny" style="width: 110px"
        :options="[{ label: '全部生效', value: 'all' }, { label: '当前生效', value: 'active' }, { label: '已过期', value: 'expired' }]" />
      <NSelect v-model:value="filters.sort" size="tiny" style="width: 110px"
        :options="[{ label: '按调用量', value: 'calls' }, { label: '按模型名', value: 'model' }, { label: '按输入价', value: 'input' }]" />
      <span class="note">{{ filteredRules.length }} 条</span>
    </div>

    <NEmpty v-if="!loading && !pagedRules.length" description="暂无匹配的费率规则（可导入模板或点「一键初始化」）" size="small" />
    <div v-else class="table-scroll fixed-table">
      <div v-if="loading" class="table-loading"><NSpin size="small" /> 加载中…</div>
      <table v-else class="grid sticky-table">
        <thead><tr><th class="col-idx">#</th><th>渠道</th><th>模型</th><th>币种</th><th class="num">输入/{{ unitName }}</th>
          <th class="num">输出/{{ unitName }}</th><th class="num">缓存读/{{ unitName }}</th><th class="num">缓存写/{{ unitName }}</th>
          <th class="num">推理/{{ unitName }}</th><th class="num">缓存命中</th><th>生效</th><th class="col-op">操作</th></tr></thead>
        <tbody>
          <tr v-for="(r, idx) in pagedRules" :key="`${r.upstream}-${r.model}-${r._index}`">
            <td class="num col-idx">{{ (rulePage - 1) * rulePageSize + idx + 1 }}</td>
            <td>{{ r.upstream }}</td><td class="mono">{{ r.model }}</td><td>{{ r.currency }}</td>
            <td class="num mono">{{ fmtUnitPrice(r.inputPer1K) }}</td>
            <td class="num mono">{{ fmtUnitPrice(r.outputPer1K) }}</td>
            <td class="num mono">{{ fmtUnitPrice(r.cacheReadPer1K) }}</td>
            <td class="num mono">{{ fmtUnitPrice(r.cacheWritePer1K) }}</td>
            <td class="num mono">{{ fmtUnitPrice(r.reasoningPer1K) }}</td>
            <td class="num mono">{{ cacheHitRate(r.upstream, r.model) === null ? '—' : fmtPercent(cacheHitRate(r.upstream, r.model)!) }}</td>
            <td class="mono">{{ r.effectiveFrom || '长期' }}</td>
            <td class="col-op">
              <NButton size="tiny" quaternary @click="editRule(r, r._index)">编辑</NButton>
              <NButton size="tiny" quaternary type="error" @click="removeRule(r._index)">删除</NButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="pager">
      <span class="note">每页</span>
      <NSelect :value="rulePageSize" size="tiny" style="width: 96px"
        :options="[{ label: '15', value: 15 }, { label: '50', value: 50 }, { label: '100', value: 100 },
          { label: '200', value: 200 }, { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
        @update:value="(v: 15 | 50 | 100 | 200 | 500 | 1000) => { rulePageSize = v; rulePage = 1; }" />
      <NButton size="tiny" :disabled="rulePage <= 1" @click="rulePage--">上一页</NButton>
      <span class="note">第 {{ rulePage }} / {{ rulePages }} 页</span>
      <NButton size="tiny" :disabled="rulePage >= rulePages" @click="rulePage++">下一页</NButton>
    </div>

    <!-- 历史成本重算：成本入库即定价 ⇒ 改价只影响新事件；要改历史必须在这里预览后显式重算 -->
    <div class="section-head" style="margin-top: 18px">
      <h3 class="seg-title" style="margin: 0">历史成本重算</h3>
      <div class="head-actions">
        <NSelect v-model:value="recalcDays" size="tiny" style="width: 118px"
          :options="[{ label: '全部历史', value: 0 }, { label: '近 90 天', value: 90 }, { label: '近 30 天', value: 30 }]" />
        <NButton size="tiny" :loading="recalcBusy" @click="previewRecalc">预览重算</NButton>
        <NButton v-if="recalcPreview" size="tiny" type="primary" :loading="recalcBusy" :disabled="recalcPreview.changed === 0" @click="confirmRecalc">
          确认重算 {{ recalcPreview.changed }} 条
        </NButton>
        <NButton v-if="recalcPreview" size="tiny" quaternary @click="recalcPreview = null">取消</NButton>
      </div>
    </div>
    <p class="note setting-hint" title="成本在入库时按「事件发生时刻」匹配规则并写进账本（算过就定下来）：改价 / 新增 / 删除规则只影响之后入库的事件。要把当前费率表应用到已有历史，在这里先预览再确认重算（只改成本字段，不动其它数据）。">成本入库即定价；改价只影响新事件，历史应用请先预览再确认重算。</p>
    <div v-if="recalcPreview" class="wizard-card" data-role="recalc-preview">
      <p class="note">扫描 {{ recalcPreview.scanned }} 条 · 将更新 {{ recalcPreview.changed }} 条 · 重算后仍缺价目 {{ recalcPreview.missing }} 条</p>
      <p class="note">重算前：{{ costText(recalcPreview.before, 'all') }} → 重算后：{{ costText(recalcPreview.after, 'all') }}</p>
    </div>

    </section>
    </template>

    <template v-if="wizardOnly || initDraft.length">
      <div class="wizard-page">
        <div class="section-head wizard-head">
          <h3 class="seg-title" style="margin: 0">初始化向导
            <span class="info-dot" title="根据已采集账本自动生成费率草稿与余额登记行；这是初始化入口，不是日常配置页。仅写本地文件，不联网同步。价格按内置默认价目表填好；标「缺价目」的行留空且不写入费率表，账本里继续显示「—」，不假装免费。渠道列显示「*」= 内置价目表的通配规则：同模型名在所有渠道共用这一条价目（有渠道专属价目时优先用专属的），不是数据来源配置。首次使用可点「导入内置价目表」把整张表写进费率表；只想给本机用到的模型写价就用草稿。">ⓘ</span>
          </h3>
          <div class="head-actions wizard-actions">
            <NButton v-if="wizardOnly" size="tiny" @click="exportPricing('defaults')">导出默认模板</NButton>
            <NButton size="tiny" title="把内置默认价目表整张写进费率表（走与「导入本地模板」同一套校验与差异预览）"
              @click="importDefaultsTable">导入内置价目表（{{ defaultsCount }} 条）</NButton>
            <NButton size="tiny" quaternary title="到「费率与定价」里查看/编辑刚导入的价格" @click="emit('open-pricing')">去费率表查看</NButton>
            <NButton size="tiny" type="primary" title="只写入本机账本里用到、且表中有价的模型"
              @click="applyInitWizard">写入初始化数据</NButton>
            <NButton size="tiny" quaternary @click="initDraft = []">取消</NButton>
          </div>
        </div>
        <div v-if="initDraft.length" class="wizard-split">
          <div class="wizard-tabs">
            <button type="button" class="wizard-tab" :class="{ active: wizardTab === 'draft' }" data-role="wizard-tab-draft"
              @click="wizardTab = 'draft'">费率草稿 <span class="note">{{ filteredInitDraft.length }} 条</span></button>
            <button type="button" class="wizard-tab" :class="{ active: wizardTab === 'credit' }" data-role="wizard-tab-credit"
              :disabled="!initCreditRows.length" @click="wizardTab = 'credit'">余额登记 <span class="note">{{ initCreditRows.length }} 行</span></button>
          </div>
          <div v-show="wizardTab === 'draft'" class="wizard-card wizard-draft">
            <div class="section-head" style="margin-bottom: 4px">
              <h4 style="margin: 0; font-size: 13px">费率草稿（缺价目不参与计价）
                <span class="note">共 {{ filteredInitDraft.length }} 条 · 缺价目行不写入费率表</span>
              </h4>
            </div>
            <div class="rule-form filter-bar wizard-filters">
              <NInput v-model:value="initQuery" size="tiny" clearable placeholder="查询渠道 / 模型" style="width: 220px" />
              <NSelect v-model:value="initUpstream" size="tiny" clearable placeholder="全部渠道" style="width: 150px"
                :options="initUpstreamOptions" />
              <NCheckbox v-model:checked="initOnlyLocal" size="small">只看本机账本出现过的模型</NCheckbox>
              <NButton size="tiny" quaternary @click="initQuery = ''; initUpstream = null; wizardPage = 1">清空查询</NButton>
            </div>
            <div class="table-scroll wizard-table" data-role="wizard-table">
              <div v-if="loading" class="table-loading"><NSpin size="small" /> 加载中…</div>
              <table v-else class="grid wizard-draft-table">
                <thead><tr><th>渠道</th><th>模型</th><th class="num">调用</th><th class="num">输入/{{ unitName }} tokens</th>
                  <th class="num">输出/{{ unitName }} tokens</th><th class="num">缓存读/{{ unitName }} tokens</th><th class="num">缓存写/{{ unitName }} tokens</th><th class="num">推理/{{ unitName }} tokens</th></tr></thead>
                <tbody>
                  <tr v-for="d in pagedInitDraft" :key="d.upstream + '::' + d.model" :class="{ 'row-missing': d.missing }">
                    <td>
                      <span :class="{ 'wildcard-cell': d.upstream === '*' }"
                        :title="d.upstream === '*' ? '通配规则：内置价目表里按模型名给所有渠道共用的价目；有渠道专属价目时优先用专属的' : ''">{{ d.upstream }}</span>
                    </td>
                    <td><span class="mono">{{ d.model }}</span><NTag v-if="d.missing" size="tiny" :bordered="false" type="warning" class="missing-tag">缺价目</NTag></td>
                    <td class="num mono">{{ d.calls }}</td>
                    <td v-for="key in ['inputPer1K','outputPer1K','cacheReadPer1K','cacheWritePer1K','reasoningPer1K']" :key="key" class="num">
                      <NInputNumber :value="fromStored((d as unknown as Record<string, number | null | undefined>)[key])"
                        size="tiny" :min="0" :step="0.00001" style="width: 118px"
                        :placeholder="initPlaceholder(d, key)"
                        :title="fmtUnitPrice((d as unknown as Record<string, number | null | undefined>)[key])"
                        @update:value="(v: number | null) => { (d as unknown as Record<string, unknown>)[key] = toStored(v); if (v !== null) d.missing = false; }" />
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div class="pager" style="margin-top: 6px">
              <span class="note">每页</span>
              <NSelect :value="pageSize" size="tiny" style="width: 96px"
                :options="[{ label: '15', value: 15 }, { label: '50', value: 50 }, { label: '100', value: 100 },
                  { label: '200', value: 200 }, { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
                @update:value="(v: 15 | 50 | 100 | 200 | 500 | 1000) => { pageSize = v; wizardPage = 1; }" />
              <template v-if="wizardPages > 1">
                <NButton size="tiny" :disabled="wizardPage <= 1" @click="wizardPage--">上一页</NButton>
                <span class="note">第 {{ wizardPage }} / {{ wizardPages }} 页 · 共 {{ filteredInitDraft.length }} 条</span>
                <NButton size="tiny" :disabled="wizardPage >= wizardPages" @click="wizardPage++">下一页</NButton>
              </template>
              <span v-else class="note">共 {{ filteredInitDraft.length }} 条</span>
            </div>
          </div>
          <div v-if="initCreditRows.length" v-show="wizardTab === 'credit'" class="wizard-card wizard-credit">
            <div class="section-head" style="margin-bottom: 4px">
              <h4 style="margin: 0; font-size: 13px">余额登记（只需填数字，来源已预填）</h4>
              <NButton size="tiny" type="primary" @click="applyInitBalances">写入余额</NButton>
            </div>
            <div class="wizard-credit-list">
              <div v-for="row in initCreditRows" :key="row.provider" class="wizard-credit-row">
                <span class="wizard-credit-name" :title="row.provider">{{ row.provider }}</span>
                <NInputNumber v-model:value="row.balance" size="tiny" :min="0" :step="100" style="width: 120px" />
                <NInput v-model:value="row.unit" size="tiny" style="width: 92px" />
              </div>
            </div>
          </div>
        </div>
        <NEmpty v-else description="暂无费率草稿（账本里还没有模型记录）" size="small" />
      </div>
    </template>

    <template v-if="creditsOnly">
      <h3 class="seg-title">积分消耗</h3>
      <p class="note setting-hint">独立账本，按「软件 × 自然日」统计本机已落盘的积分/额度消耗，不推算 token、不跨软件合计；倍率与周期说明在详情中查看。本机无记录的软件由对应产品或墨桥通路提供。</p>
      <div class="rule-form">
        <NSelect v-model:value="credit.software" size="tiny" placeholder="软件" style="width: 150px" :options="softwareOptions" />
        <NSelect v-model:value="credit.provider" size="tiny" placeholder="厂商/渠道" style="width: 160px" :options="upstreamOptions" />
        <NInputNumber v-model:value="credit.balance" size="tiny" placeholder="余额" :min="0" style="width: 110px" />
        <NInput v-model:value="credit.unit" size="tiny" placeholder="单位" style="width: 90px" />
        <NButton size="tiny" type="primary" @click="addCredit">登记余额</NButton>
      </div>
      <NEmpty v-if="!loading && !credits.snapshots.length" description="暂无积分/余量记录（可在初始化向导或上方登记）" size="small" />
      <div v-else class="table-scroll fixed-table">
        <div v-if="loading" class="table-loading"><NSpin size="small" /> 加载中…</div>
        <table v-else class="grid sticky-table">
          <thead><tr><th class="col-idx">#</th><th>软件</th><th>提供方</th><th class="num">余额</th><th>来源</th><th>采集时间</th></tr></thead>
          <tbody>
            <tr v-for="(s, idx) in credits.snapshots" :key="s.id">
              <td class="num col-idx">{{ idx + 1 }}</td>
              <td>{{ s.software }}</td><td>{{ s.provider }}</td>
              <td class="num mono">{{ s.balance }} {{ s.unit }}</td>
              <td>{{ s.source }}</td><td class="mono">{{ fmtTime(s.time) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <NDrawer v-if="!wizardOnly && !creditsOnly && !pricingOnly && !prefsOnly" v-model:show="customOpen" placement="right" :width="520" class="custom-src-drawer">
      <NDrawerContent title="自定义来源（L4）" closable>
        <div id="sec-custom" class="custom-drawer">
          <p class="note">已添加的来源会并入来源表（标「自定义」），支持搜索、分页、单采、改色与删除。只读 JSONL（字节游标消费完整行）或 JSON（数组 / events 数组，幂等入账），支持字段映射。</p>
          <div class="custom-field"><span class="pref-label">来源名称</span><NInput v-model:value="customForm.label" size="small" placeholder="来源名称" /></div>
          <div class="custom-field"><span class="pref-label">只读文件路径</span><NInput v-model:value="customForm.path" size="small" placeholder="只读文件路径" /></div>
          <div class="custom-field"><span class="pref-label">文件格式</span><NSelect v-model:value="customForm.format" size="small"
            :options="[{ label: 'JSONL', value: 'jsonl' }, { label: 'JSON', value: 'json' }]" /></div>
          <div class="custom-field"><span class="pref-label">适配器模板</span><NSelect v-model:value="customForm.adapterId" size="small"
            :options="[...ADAPTER_TEMPLATES]" title="选择已有适配器协议，填自己的路径即可解析；通用字段映射需自行配 mapping" /></div>
          <div class="custom-field"><span class="pref-label">字段映射 JSON</span><NInput v-model:value="customForm.mappingText" size="small" placeholder="字段映射 JSON（通用模板用）" /></div>
          <p v-if="error" class="error">{{ error }}</p>
          <p v-if="note" class="ok">{{ note }}</p>
          <div class="custom-actions"><NButton size="small" type="primary" @click="addCustom">添加来源</NButton></div>
        </div>
      </NDrawerContent>
    </NDrawer>

  </div>
</template>

<style>
.settings-extras .section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.settings-extras .rule-form { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 8px 0 12px; }
.settings-extras .wizard-card { margin-top: 14px; padding: 12px 14px; border: 1px solid var(--primary); border-radius: 10px; background: var(--primary-weak); }
.settings-extras .pref-grid { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; }
.settings-extras .pref-item { display: flex; align-items: center; gap: 8px; }
.settings-extras .pref-sync-line { display: flex; align-items: center; gap: 7px; margin: 0 0 14px; padding: 8px 14px; border: 1px solid var(--line); border-radius: 10px; font-size: 12px; color: var(--muted); }
.settings-extras .pref-sync-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--success); flex: none; }
.settings-extras .pref-sync-dot.bad { background: var(--danger); }
.settings-extras .table-loading { display: flex; align-items: center; justify-content: center; min-height: 100%; gap: 8px; padding: 24px 12px; color: var(--muted); font-size: 12px; }
.settings-extras .filter-bar { margin-top: 0; }
/* 触发按钮只留色块+下拉箭头，隐藏 hex 文本；弹出面板 teleport 到 body，不受此规则影响 */
.settings-extras .n-color-picker { width: 24px; flex-shrink: 0; }
.settings-extras .n-color-picker__value { display: none !important; }
.settings-extras .pager { display: flex; justify-content: flex-end; align-items: center; gap: 10px; margin-top: 8px; }
.settings-extras .sub-tabs { position: sticky; top: 0; z-index: 12; display: flex; gap: 4px; padding: 6px 0 10px; background: var(--panel-glass); border-bottom: 1px solid var(--line); margin-bottom: 14px; }
.settings-extras .sub-tab { border: 1px solid var(--line); border-radius: 8px; padding: 5px 12px; font-size: 12px; background: var(--panel); color: var(--ink); cursor: pointer; }
.settings-extras .sub-tab.active { background: var(--primary-weak); border-color: var(--primary); color: var(--primary); font-weight: 600; }
.settings-extras .anchor-section { scroll-margin-top: 52px; }
.settings-extras .fixed-table { height: 420px; max-height: 420px; overflow: auto; }
.settings-extras .sticky-table { min-width: 1080px; border-collapse: separate; border-spacing: 0; }
.settings-extras .sticky-table th, .settings-extras .sticky-table td { white-space: nowrap; }
.settings-extras .sticky-table .col-idx { width: 44px; min-width: 44px; position: sticky; left: 0; z-index: 2; background: var(--panel2); }
.settings-extras .sticky-table td.col-idx { background: var(--panel); }
.settings-extras .sticky-table .col-op { width: 92px; min-width: 92px; position: sticky; right: 0; z-index: 2; background: var(--panel2); }
.settings-extras .sticky-table td.col-op { background: var(--panel); }
.settings-extras .sticky-table thead .col-idx,
.settings-extras .sticky-table thead .col-name,
.settings-extras .sticky-table thead .col-op { z-index: 5; background: var(--panel2); }
/* 来源表：固定 420px 高度 + 表内滚动 + 分页，表头 sticky 吸顶；操作列加宽以完整容纳颜色控件 */
.settings-extras .source-wrap { height: 420px; max-height: 420px; overflow: auto; }
.status-pulse { display: inline-block; width: 6px; height: 6px; margin-right: 4px; border-radius: 50%;
  background: currentColor; vertical-align: middle; animation: status-pulse 1.2s ease-in-out infinite; }
@keyframes status-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
/* 固定列宽 + 多路径换行：不再让单个长路径把列宽无限撑开 */
.settings-extras .source-table { table-layout: fixed; width: 2182px; min-width: 2182px; }
.settings-extras .source-table .col-kind { width: 112px; min-width: 112px; position: sticky; left: 174px; z-index: 2; background: var(--panel2); }
.settings-extras .source-table td.col-kind { background: var(--panel); }
.settings-extras .source-table .col-cmd { width: 100px; min-width: 100px; }
.settings-extras .source-table .col-op { width: 132px; min-width: 132px; }
/* ⚠️ 只给内层 .op-inner 用 flex 排列按钮/色块；td 必须保持 table-cell，
   否则该格脱离表格布局，内容会浮到相邻列上、整行高度也对不齐 */
.settings-extras .source-table td.col-op .op-inner { display: inline-flex; align-items: center; gap: 4px; justify-content: center; }
.settings-extras .source-table thead th { position: sticky; top: 0; z-index: 8; background: var(--panel2); }
/* 横向滚动时表头左右固定列与列内容保持同向吸附，不随滚动消失 */
.settings-extras .source-table thead th.col-idx { left: 0; z-index: 9; }
.settings-extras .source-table thead th.col-name { left: 44px; z-index: 9; }
.settings-extras .source-table thead th.col-kind { left: 174px; z-index: 9; }
.settings-extras .source-table thead th.col-op { right: 0; z-index: 9; display: table-cell; }
.settings-extras .source-table thead th.col-collect { right: 132px; z-index: 9; }
.settings-extras #sec-custom .col-op { width: 110px; min-width: 110px; }
.settings-extras #sec-custom .sticky-table { min-width: 1240px; }
.settings-extras .source-table .col-usage { width: 104px; min-width: 104px; }
.settings-extras .source-table .col-access { width: 96px; min-width: 96px; }
/* 采集状态固定在操作列左边（右侧 sticky right:132px，与 col-op 同宽），随时可见 */
.settings-extras .source-table .col-collect { width: 120px; min-width: 120px; position: sticky; right: 132px; z-index: 2; background: var(--panel2); }
.settings-extras .source-table td.col-collect { background: var(--panel); }
.settings-extras .source-table .col-name { width: 130px; min-width: 130px; position: sticky; left: 44px; z-index: 2; background: var(--panel2); }
.settings-extras .source-table td.col-name { background: var(--panel); }
.settings-extras .source-table .col-status { width: 156px; min-width: 156px; }
.settings-extras .source-table .col-path { width: 360px; min-width: 360px; }
.settings-extras .source-table .col-files { width: 240px; min-width: 240px; }
.settings-extras .source-table td.col-path,
.settings-extras .source-table td.col-files { white-space: normal; word-break: break-all; vertical-align: top; }
.settings-extras .source-table .path-line { overflow-wrap: anywhere; line-height: 1.5; padding: 1px 0; }
.settings-extras .source-table .col-caps { width: 200px; min-width: 200px; white-space: normal; }
/* 能力标签一行放不下就换行（4 个一行，多了自动折行），不再被全局 nowrap 截断 */
.settings-extras .source-table td.col-caps { white-space: normal; }
.settings-extras .source-table .cap-tags { display: flex; flex-wrap: wrap; gap: 3px; }
.settings-extras .source-table .col-cache { width: 108px; min-width: 108px; }
/* 口径说明：整段换行显示完整内容（不再单行省略号截断） */
.settings-extras .source-table td.col-note { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.5; word-break: break-all; }
/* 来源表行高随内容自适应：多路径 / 多标签行不再被全局 .grid 的固定 38px 裁掉 */
.settings-extras .source-table tbody tr { height: auto; }
.settings-extras .source-table tbody td { height: auto; overflow: visible; vertical-align: middle; }
/* 初始化向导的费率草稿：缺价目行底色区分 + 「缺价目」标记（与真免费档的 0 区分开） */
.settings-extras .missing-tag { margin-left: 6px; }
.settings-extras .grid tbody tr.row-missing td { background: var(--panel2); }
.settings-extras .grid tbody tr.row-missing:hover td { background: var(--surface-hover); }

/* ── 2026-12-29 设置页信息收敛与固定高度布局 ─────────────────────────── */
.settings-extras.ex-fill { height: 100%; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.settings-extras .ex-head { flex-shrink: 0; }
.settings-extras .source-section { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.settings-extras .source-section .filter-bar { flex-shrink: 0; }
.settings-extras .source-section .source-wrap { height: auto !important; max-height: none !important; flex: 1; min-height: 0; overflow: auto; }
.settings-extras .source-section .pager { flex-shrink: 0; }
.settings-extras .wizard-card { border-color: var(--line); background: var(--panel); }
/* 向导草稿表：固定列宽，避免长模型名（opencode/deepseek-v4.1-flash-free 等）把价格列挤出可视区 */
.settings-extras .wizard-draft-table { table-layout: fixed; width: 100%; min-width: 1320px; }
.settings-extras .wizard-draft-table th, .settings-extras .wizard-draft-table td { padding: 6px 8px; }
.settings-extras .wizard-draft-table th:nth-child(1) { width: 132px; }
.settings-extras .wizard-draft-table th:nth-child(2) { width: 250px; }
.settings-extras .wizard-draft-table th:nth-child(3) { width: 64px; }
.settings-extras .wizard-draft-table th:nth-child(n+4) { width: 174px; }
.settings-extras .wizard-draft-table td:nth-child(2) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.settings-extras .wizard-draft-table .wildcard-cell { color: var(--muted); }
.custom-drawer { display: flex; flex-direction: column; gap: 12px; }
.custom-field { display: flex; flex-direction: column; gap: 4px; }
.custom-field .pref-label { min-width: 0; }
.custom-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.wizard-page { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.wizard-head { flex-shrink: 0; }
.wizard-actions { flex-wrap: wrap; justify-content: flex-end; }
.wizard-split { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 8px; overflow: hidden; }
.wizard-tabs { flex-shrink: 0; display: flex; gap: 4px; border-bottom: 1px solid var(--line); }
.wizard-tab { border: 1px solid var(--line); border-bottom: none; border-radius: 8px 8px 0 0; padding: 6px 14px; font-size: 12px;
  background: var(--panel); color: var(--ink); cursor: pointer; }
.wizard-tab:hover { background: var(--surface-hover); }
.wizard-tab.active { background: var(--primary-weak); border-color: var(--primary); color: var(--primary); font-weight: 600; }
.wizard-tab:disabled { opacity: .45; cursor: not-allowed; }
.wizard-tab .note { margin-left: 6px; }
/* 页签内各自占满整行：并排时余额第一列被压到 60px 截断，渠道名只剩 "opencode→openc…" */
.wizard-card.wizard-draft { flex: 1; min-width: 0; margin-top: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.wizard-card.wizard-credit { flex: 1; min-width: 0; margin-top: 0; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.wizard-filters { flex-shrink: 0; margin: 6px 0 8px; }
.wizard-table { flex: 1; min-height: 0; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
.wizard-card.wizard-draft .pager { flex-shrink: 0; }
.wizard-credit-list { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 2px; }
.wizard-credit-row { display: flex; align-items: center; gap: 8px; }
.wizard-credit-name { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.settings-extras #sec-pricing.pricing-fill { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.settings-extras #sec-pricing.pricing-fill > .section-head,
.settings-extras #sec-pricing.pricing-fill > .rule-form,
.settings-extras #sec-pricing.pricing-fill > .pager { flex-shrink: 0; }
.settings-extras #sec-pricing.pricing-fill > .fixed-table { flex: 1; min-height: 0; height: auto; max-height: none; overflow: auto; }
@media (max-width: 1080px) {
  .wizard-split { flex-direction: column; }
  .wizard-card.wizard-credit { width: auto; max-height: 160px; }
}
</style>

<style>
/* NDrawer teleport 到 body，避开 Windows 自定义标题栏 52px 的窗口控制区（同 NotificationCenter 的做法） */
.custom-src-drawer.n-drawer { top: 52px !important; height: calc(100vh - 52px) !important; }
</style>
