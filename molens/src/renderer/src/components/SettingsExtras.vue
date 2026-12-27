<script setup lang="ts">
// 来源与费率（2026-12-27）：38 个候选目录、15 款只读适配器、L4 自定义来源、一键初始化、
// 缓存三价 + 计价单位切换 + 定价表搜索筛选、模板 v1 严格导出/导入、固定表高分页与同步状态。
// 全部本地，绝不联网调价。

import { ref, computed, inject, onMounted, onUnmounted, watch } from 'vue';
import { NButton, NInput, NInputNumber, NSelect, NTag, NEmpty, NColorPicker, NCheckbox } from 'naive-ui';
import {
  molensApi, fmtTime, fmtPercent,
  type SourceView, type SourceDocView, type CustomSourceView,
  type PricingDocView, type PriceRuleView, type CreditsView, type PricingInitView,
  type PricingValidateView, type SettingsView as SettingsViewData,
} from '../api.ts';
import { normalizeSoftware } from '../../../core/software.ts';
import { resolveColorHex } from '../../../core/source-colors.ts';
import { useUsageFilter } from '../composables/useUsageFilter.ts';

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
const loading = ref(false);
const freshEvents = ref<Awaited<ReturnType<typeof molensApi.events>>>([]);

const emptyRateForm = () => ({ upstream: '', model: '', currency: 'CNY', input: 0, output: 0, cacheRead: null as number | null, cacheWrite: null as number | null, reasoning: null as number | null, points: null as number | null });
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
const envPaths = ref<{ home: string; appData: string; dataDir: string } | null>(null);
/** 初始化向导的一行草稿：价格可为空（= 没有价目，不是 0 价）。 */
type InitDraftRow = Omit<PriceRuleView, 'inputPer1K' | 'outputPer1K'>
  & { inputPer1K?: number; outputPer1K?: number; calls: number; tokens: number; missing?: boolean };
const initDraft = ref<InitDraftRow[]>([]);
/** 内置默认价目表的条数（向导按钮上显示）。 */
const defaultsCount = ref(0);
const wizardPage = ref(1);
const pageSize = ref<15 | 50 | 100 | 200 | 500 | 1000>(15);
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
const initUpstreamOptions = computed(() => [...new Set(initDraft.value.map(d => d.upstream))].sort().map(u => ({ label: u, value: u })));
const wizardPages = computed(() => Math.max(1, Math.ceil(filteredInitDraft.value.length / pageSize.value)));
const pagedInitDraft = computed(() => filteredInitDraft.value.slice((wizardPage.value - 1) * pageSize.value, wizardPage.value * pageSize.value));
const initCreditRows = ref<Array<{ provider: string; balance: number; unit: string }>>([]);

const filters = ref({ search: '', upstream: '', basis: 'all', effective: 'all', sort: 'calls' });
const rulePage = ref(1);
/** 每页条数（可调）——分页要名副其实：一页就是这些行，不另开表内滚动。 */
const rulePageSize = ref<15 | 50 | 100 | 200 | 500 | 1000>(15);
const importPreview = ref<PricingValidateView | null>(null);
const importStrategy = ref<'skip' | 'overwrite'>('skip');
const fileInput = ref<HTMLInputElement | null>(null);

const upstreamOptions = computed(() => [...new Set((freshEvents.value ?? []).map(e => e.upstream))].sort().map(u => ({ label: u, value: u })));
const modelOptions = computed(() => {
  const list = (freshEvents.value ?? []).filter(e => !ruleForm.value.upstream || e.upstream === ruleForm.value.upstream);
  return [...new Set(list.map(e => e.model))].sort().map(m => ({ label: m, value: m }));
});
const softwareOptions = computed(() => [...new Set((freshEvents.value ?? []).map(e => normalizeSoftware(e.software, e.upstream, e.source)))].sort().map(s => ({ label: s, value: s })));
const detailMap = computed(() => new Map(detailed.value.map(d => [d.id, d])));
const connectedIds = computed(() => new Set(sources.value.filter(s => s.enabled).map(s => s.id)));

const statsByRule = computed(() => {
  const map = new Map<string, { calls: number; tokens: number; cacheTokens: number; basis: Record<string, number> }>();
  for (const e of freshEvents.value ?? []) {
    const key = `${e.upstream}::${e.model}`;
    const prev = map.get(key) ?? { calls: 0, tokens: 0, cacheTokens: 0, basis: {} };
    prev.calls++;
    prev.tokens += (e.tokens_in ?? 0) + (e.tokens_out ?? 0);
    prev.cacheTokens += (e.tokens_cache_read ?? 0) + (e.tokens_cache_write ?? 0);
    if (e.cost_basis) prev.basis[e.cost_basis] = (prev.basis[e.cost_basis] ?? 0) + 1;
    map.set(key, prev);
  }
  return map;
});

function cacheHitRate(upstream: string, model: string): number | null {
  const s = statsByRule.value.get(`${upstream}::${model}`);
  if (!s || s.tokens + s.cacheTokens <= 0) return null;
  return s.cacheTokens / (s.tokens + s.cacheTokens);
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
      if (filters.value.effective === 'active' && r.effectiveTo && Date.parse(r.effectiveTo) < now) return false;
      if (filters.value.effective === 'expired' && !(r.effectiveTo && Date.parse(r.effectiveTo) < now)) return false;
      return true;
    })
    .sort((a, b) => {
      if (filters.value.sort === 'model') return a.model.localeCompare(b.model);
      if (filters.value.sort === 'input') return (b.inputPer1K ?? 0) - (a.inputPer1K ?? 0);
      return (statsByRule.value.get(`${b.upstream}::${b.model}`)?.calls ?? 0)
        - (statsByRule.value.get(`${a.upstream}::${a.model}`)?.calls ?? 0);
    });
});

const pagedRules = computed(() => filteredRules.value.slice((rulePage.value - 1) * rulePageSize.value, rulePage.value * rulePageSize.value));
const rulePages = computed(() => Math.max(1, Math.ceil(filteredRules.value.length / rulePageSize.value)));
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
  if (key === 'reasoningPer1K') return '= 输出价';
  return '请输入';
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [s, d, doc, p, c, ev, st, ss] = await Promise.all([
      molensApi.sourcesList(), molensApi.sourcesDetailed(), molensApi.sourcesGet(),
      molensApi.pricingGet(), molensApi.creditsGet(), molensApi.events({ days: 0, status: 'all', limit: 1000 }),
      molensApi.settingsGet(), molensApi.sourceStates(),
    ]);
    sources.value = s; detailed.value = d; sourceDoc.value = doc;
    pricing.value = p; credits.value = c; freshEvents.value = ev;
    sourceStates.value = ss;
    if (f.settings.value) Object.assign(f.settings.value, st);
  } catch (e) { error.value = (e as Error).message; }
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
  } catch (e) { error.value = (e as Error).message; }
}

async function saveCustom(next: CustomSourceView[]): Promise<void> {
  sources.value = await molensApi.sourcesSave({ enabledCandidates: sourceDoc.value.enabledCandidates, custom: next });
  sourceDoc.value = await molensApi.sourcesGet();
}

function useDetectedPath(label: string, path: string): void {
  customForm.value = { label, path, format: 'jsonl', mappingText: '', adapterId: '' };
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
    note.value = '自定义来源已添加（只读，下轮采集生效）';
  } catch (e) { error.value = `添加失败：${(e as Error).message}`; }
}

async function removeCustom(id: string): Promise<void> {
  error.value = '';
  try { await saveCustom(sourceDoc.value.custom.filter(c => c.id !== id)); note.value = '已移除自定义来源'; }
  catch (e) { error.value = (e as Error).message; }
}

/** 正在编辑的规则下标（null = 新增模式）。 */
const editingRuleIndex = ref<number | null>(null);

/** 点「编辑」：把该条规则载入上方表单，改完再保存。 */
function editRule(rule: PriceRuleView, index: number): void {
  editingRuleIndex.value = index;
  ruleForm.value = {
    upstream: rule.upstream,
    model: rule.model,
    currency: rule.currency || 'CNY',
    input: fromStored(rule.inputPer1K) ?? 0,
    output: fromStored(rule.outputPer1K) ?? 0,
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
  error.value = '';
  try {
    const newRule: PriceRuleView = {
      upstream: ruleForm.value.upstream, model: ruleForm.value.model, currency: ruleForm.value.currency,
      inputPer1K: toStored(ruleForm.value.input) ?? 0,
      outputPer1K: toStored(ruleForm.value.output) ?? 0,
      cacheReadPer1K: toStored(ruleForm.value.cacheRead),
      cacheWritePer1K: toStored(ruleForm.value.cacheWrite),
      reasoningPer1K: toStored(ruleForm.value.reasoning),
      pointsPer1K: toStored(ruleForm.value.points),
    };
    // 编辑模式：就地替换该条（历史账本不变）
    if (editingRuleIndex.value !== null) {
      const idx = editingRuleIndex.value;
      const rules = pricing.value.rules.map((r, i) => (i === idx ? { ...newRule } : r));
      pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules });
      cancelEditRule();
      note.value = '费率规则已更新（历史账本不变）';
      return;
    }
    const dup = pricing.value.rules.some(r => r.upstream === newRule.upstream && r.model === newRule.model && (r.effectiveFrom ?? '') === (newRule.effectiveFrom ?? ''));
    if (dup) { error.value = '该渠道+模型+生效期的规则已存在，请直接修改或先删除旧规则'; return; }
    pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules: [...pricing.value.rules, newRule] });
    ruleForm.value = emptyRateForm();
    note.value = '费率规则已保存到本地 pricing.json（不联网调价）';
  } catch (e) { error.value = (e as Error).message; }
}

async function removeRule(index: number): Promise<void> {
  error.value = '';
  try {
    pricing.value = await molensApi.pricingSave({ version: pricing.value.version + 1, rules: pricing.value.rules.filter((_, i) => i !== index) });
    note.value = '已删除费率规则（历史账本不变）';
  } catch (e) { error.value = (e as Error).message; }
}

async function addCredit(): Promise<void> {
  if (!credit.value.software || !credit.value.provider) { error.value = '请选择软件与提供方'; return; }
  error.value = '';
  try {
    await molensApi.creditSnapshot({ ...credit.value, source: 'manual' });
    credit.value = { software: '', provider: '', balance: 0, unit: 'points', note: '' };
    credits.value = await molensApi.creditsGet();
    note.value = '已登记余额快照（独立于调用账本）';
  } catch (e) { error.value = (e as Error).message; }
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
    note.value = '已生成费率草稿（含缓存三价）与余额登记行，可调整后一键写入；余额只需填写数字';
  } catch (e) { error.value = (e as Error).message; }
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
  } catch (e) { error.value = (e as Error).message; }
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
      + (skipped.length ? `；${skipped.length} 个模型没有价目，未写入（账本里仍显示「—」，可在上面手填后再写）` : '');
  } catch (e) { error.value = (e as Error).message; }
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
  } catch (e) { error.value = (e as Error).message; }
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
  } catch (e) { error.value = (e as Error).message; }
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
  } catch (e) { error.value = `读取失败：${(e as Error).message}`; }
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
  } catch (e) { error.value = (e as Error).message; }
}

const importText = ref('');
const SUB_TABS = [
  { key: 'sources', label: '数据来源' },
  { key: 'custom', label: '自定义来源' },
] as const;
const subTab = ref<'sources' | 'custom' | 'pricing' | 'credits'>('sources');
const sourceSearch = ref('');

function jumpTo(id: typeof subTab.value): void {
  subTab.value = id;
  document.getElementById(`sec-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

const sourcePage = ref(1);
const filteredSources = computed(() => {
  const q = sourceSearch.value.trim().toLowerCase();
  if (!q) return sources.value;
  return sources.value.filter(s => `${s.label} ${s.id.startsWith('custom-') ? '自定义' : '预置'} ${s.note ?? ''} ${adapterStatus(s).label} ${usageStatus(s).label} ${accessStatus(s).label} ${collectStatus(s).label} ${(detailMap.value.get(s.id)?.paths ?? s.paths).join(' ')}`.toLowerCase().includes(q));
});
/** 已实现并注册的专用适配器数量：跟随来源清单自动算，避免文案与注册表脱节。 */
const adapterCount = computed(() => sources.value.filter(s => s.adapterImplemented).length);
const sourcePages = computed(() => Math.max(1, Math.ceil(filteredSources.value.length / pageSize.value)));
const pagedSources = computed(() => filteredSources.value.slice((sourcePage.value - 1) * pageSize.value, sourcePage.value * pageSize.value));
watch(sourceSearch, () => { sourcePage.value = 1; });

const sourceStates = ref<Record<string, { status: 'collecting' | 'collected' | 'failed'; at: string; inserted: number; skipped?: boolean; error?: string }>>({});
/** 采集状态轮询句柄（主进程每轮采集都更新 source-states ⇒ 界面上的状态是活的）。 */
let liveTimer: number | null = null;

type StatusTag = { label: string; type: 'success' | 'warning' | 'default' | 'info' | 'error' };

/** ① 适配状态：是否有专用适配器/内置接入（enabled 也算已适配）。 */
function adapterStatus(s: SourceView): StatusTag {
  if (s.enabled || s.adapterImplemented) return { label: '已适配', type: 'success' };
  if (detailMap.value.get(s.id)?.paths.length || s.noUsage) return { label: '已发现 · 未适配', type: 'warning' };
  return { label: '未发现', type: 'default' };
}

/** ② 用量状态：本机是否落盘可读取的消耗记录及口径。 */
function usageStatus(s: SourceView): StatusTag {
  if (s.usageKind === 'exact') return { label: '精确记录', type: 'success' };
  if (s.usageKind === 'estimated') return { label: '估算记录', type: 'warning' };
  return { label: '本机无记录', type: 'default' };
}

/** ③ 接入状态：是否已连上/检测到本机可用数据源。 */
function accessStatus(s: SourceView): StatusTag {
  const st = sourceStates.value[s.id];
  const recent = settings.value?.lastIngest?.adapters?.find(a => a.id === s.id);
  return (s.enabled || st || recent) ? { label: '已接入', type: 'success' } : { label: '未接入', type: 'default' };
}

/**
 * ④ 采集状态：最近一轮采集的结果。
 * 口径修正（2026-12-27）：**不能拿「本轮新增 > 0」当「采过」**——
 * 稳态下每轮都没有新数据（增量游标已追平），旧口径会永远显示「未采集」，
 * 而实际上这个源早就有几十年的数据。改成看「这一轮跑没跑过 / 采到没采到」。
 */
function collectStatus(s: SourceView): StatusTag {
  const st = sourceStates.value[s.id];
  if (st?.status === 'collecting') return { label: '采集中', type: 'info' };
  if (st?.status === 'failed') return { label: '采集失败', type: 'error' };
  const recent = settings.value?.lastIngest?.adapters?.find(a => a.id === s.id);
  if (st?.status === 'collected') {
    if (st.skipped) return { label: '源未变化', type: 'default' };
    if (st.inserted > 0) return { label: `已采集 +${st.inserted}`, type: 'success' };
    return { label: '已采集（无新增）', type: 'success' };
  }
  if (recent) {
    if (recent.inserted > 0) return { label: `已采集 +${recent.inserted}`, type: 'success' };
    return { label: '已采集（无新增）', type: 'success' };
  }
  if (s.enabled || s.adapterImplemented) return { label: '未采集', type: 'default' };
  return { label: '—', type: 'default' };
}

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
  } catch (e) { error.value = (e as Error).message; }
}

function nowIso(): string { return new Date().toISOString(); }


onMounted(async () => {
  envPaths.value = await molensApi.envPaths().catch(() => null);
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
  <div class="settings-extras">
    <template v-if="prefsOnly">
      <div class="pref-grid">
        <div class="pref-item">
          <span class="pref-label">自动采集周期</span>
          <NSelect :value="settings?.ingestIntervalSec ?? 15" size="tiny" style="width: 92px"
            :options="[{ label: '15 秒', value: 15 }, { label: '60 秒', value: 60 }, { label: '300 秒', value: 300 }]"
            @update:value="(v: 15 | 60 | 300) => setPreference({ ingestIntervalSec: v })" />
        </div>
        <div class="pref-item">
          <span class="pref-label">时间精度</span>
          <NSelect :value="settings?.timePrecision ?? 'day'" size="tiny" style="width: 108px"
            :options="[{ label: '到日', value: 'day' }, { label: '到时分', value: 'minute' }]"
            @update:value="(v: 'day' | 'minute') => setPreference({ timePrecision: v })" />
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
        <div class="pref-item pref-sync">
          <span class="pref-label">最近同步</span>
          <span class="mono">{{ settings?.lastIngest ? `${fmtTime(settings.lastIngest.at)} · ${settings.lastIngest.ok ? `+${settings.lastIngest.inserted} 条` : '失败'}`
            : '等待首轮采集' }}</span>
        </div>
      </div>
    </template>
    <template v-if="!wizardOnly && !creditsOnly && !pricingOnly && !prefsOnly">
    <div class="sub-tabs" role="tablist">
      <button v-for="t in SUB_TABS" :key="t.key" class="sub-tab" :class="{ active: subTab === t.key }"
        @click="jumpTo(t.key)">{{ t.label }}</button>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="note" class="ok">{{ note }}</p>

    <div class="section-head">
      <h3 class="seg-title" style="margin: 0">数据来源与能力</h3>
    </div>
    <p class="note setting-hint">墨桥免费模型通路记账 + {{ adapterCount }} 款本机只读适配器（38 个候选 agent 中本机落盘者）+ 自定义来源模板。仅读取本机真实数据，绝不联网同步。</p>
    <p v-if="envPaths" class="note setting-hint mono">本机数据根：{{ envPaths.home }} · APPDATA：{{ envPaths.appData }} · 墨镜账本：{{ envPaths.dataDir }}（换机自动适配；可用 MOLENS_HOME / MOLENS_APPDATA 覆盖，或在下方自定义来源指定任意只读路径）</p>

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

    <section id="sec-sources" class="anchor-section">
      <div class="rule-form filter-bar">
        <NInput v-model:value="sourceSearch" size="tiny" clearable placeholder="查询软件 / 状态 / 路径 / 口径说明" style="width: 300px" />
        <span class="note">{{ filteredSources.length }} / {{ sources.length }} 个来源 · {{ adapterCount }} 款专用适配器已实现并注册（仅统计本地 Agent 用量，已剔除第三方汇总表）</span>
      </div>
      <div class="table-scroll fixed-table source-wrap">
        <table class="grid sticky-table source-table">
          <thead><tr>
            <th class="col-idx">#</th><th class="col-name">软件</th><th class="col-kind">类型</th><th class="col-status">适配状态</th>
            <th class="col-usage">用量状态</th><th class="col-access">接入状态</th><th class="col-collect">采集状态</th>
            <th class="col-path">本机真实路径（只读）</th><th class="col-files">候选数据文件</th>
            <th class="col-caps">能力</th><th class="col-note">口径说明</th><th class="col-op">操作 / 色槽</th>
          </tr></thead>
          <tbody>
            <tr v-for="(s, idx) in pagedSources" :key="s.id">
              <td class="num col-idx">{{ (sourcePage - 1) * pageSize + idx + 1 }}</td>
              <td class="col-name">{{ s.label }}</td>
              <td class="col-kind">
                <NTag size="tiny" :type="s.id.startsWith('custom-') ? 'warning' : 'default'" :bordered="false" round>
                  {{ s.id.startsWith('custom-') ? '自定义' : '预置' }}
                </NTag>
              </td>
              <td class="col-status">
                <NTag size="tiny" :type="adapterStatus(s).type" :bordered="false" round>{{ adapterStatus(s).label }}</NTag>
              </td>
              <td class="col-usage">
                <NTag size="tiny" :type="usageStatus(s).type" :bordered="false" round>{{ usageStatus(s).label }}</NTag>
              </td>
              <td class="col-access">
                <NTag size="tiny" :type="accessStatus(s).type" :bordered="false" round>{{ accessStatus(s).label }}</NTag>
              </td>
              <td class="col-collect">
                <NTag size="tiny" :type="collectStatus(s).type" :bordered="false" round>
                  <span v-if="collectStatus(s).label === '采集中'" class="status-pulse" />{{ collectStatus(s).label }}
                </NTag>
              </td>
              <td class="mono col-path" :title="(detailMap.get(s.id)?.paths ?? s.paths).join(' ; ')">
                {{ (detailMap.get(s.id)?.paths ?? s.paths).slice(0, 2).join(' ; ') || s.paths.join(' ; ') || '—' }}
              </td>
              <td class="mono col-files" :title="detailMap.get(s.id)?.files?.join(', ')">{{ detailMap.get(s.id)?.files?.join(', ') || '—' }}</td>
              <td class="col-caps">
                <NTag v-for="c in s.capabilities" :key="c" size="tiny" :bordered="false" style="margin-right: 3px">{{ c }}</NTag>
                <span v-if="!s.capabilities.length" class="note">—</span>
              </td>
              <td class="note col-note" :title="s.noUsage ? '本机不落盘，自动采集无法获取；可经墨桥通路或对应产品账户页查看' : (s.note || '—')">
                {{ s.noUsage ? '本机不落盘，自动采集无法获取；可经墨桥通路或对应产品账户页查看' : (s.note || '—') }}
              </td>
              <td class="col-op">
                <NButton v-if="s.enabled || s.adapterImplemented" size="tiny" quaternary
                  :disabled="collectStatus(s).label === '采集中'" @click="collectOne(s.id)">单采</NButton>
                <NButton v-else-if="detailMap.get(s.id)?.paths.length && !s.noUsage" size="tiny" quaternary
                  @click="useDetectedPath(s.label, detailMap.get(s.id)!.paths[0])">带入路径</NButton>
                <span v-else class="note">—</span>
                <NButton v-if="s.id.startsWith('custom-')" size="tiny" quaternary type="error"
                  @click="removeCustom(s.id)">删除</NButton>
                <NColorPicker size="small" :show-alpha="false" :modes="['hex']"
                  :value="resolveColorHex(s.id, settings?.colorSlots ?? {}, isDark())"
                  title="点击选择颜色"
                  @update:value="(v: string) => assignSourceColor(s.id, v)" />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="pager">
        <span class="note">每页</span>
        <NSelect :value="pageSize" size="tiny" style="width: 96px"
          :options="[{ label: '15', value: 15 }, { label: '50', value: 50 }, { label: '100', value: 100 },
            { label: '200', value: 200 }, { label: '500', value: 500 }, { label: '1000', value: 1000 }]"
          @update:value="(v: 15 | 50 | 100 | 200 | 500 | 1000) => { pageSize = v; sourcePage = 1; }" />
        <template v-if="sourcePages > 1">
          <NButton size="tiny" :disabled="sourcePage <= 1" @click="sourcePage--">上一页</NButton>
          <span class="note">第 {{ sourcePage }} / {{ sourcePages }} 页 · 共 {{ filteredSources.length }} 条</span>
          <NButton size="tiny" :disabled="sourcePage >= sourcePages" @click="sourcePage++">下一页</NButton>
        </template>
        <span v-else class="note">共 {{ filteredSources.length }} 条</span>
      </div>
    </section>

    <section id="sec-custom" class="anchor-section">
    <h3 class="seg-title" style="margin-top: 18px">添加自定义来源（L4）</h3>
    <p class="note setting-hint">已添加的自定义来源统一并入上方来源表（标「自定义」），支持搜索、分页、单采、改色与删除。只读 JSONL（字节游标消费完整行）或 JSON（数组 / events 数组，幂等入账），支持字段映射。</p>
    <div class="rule-form">
      <NInput v-model:value="customForm.label" size="tiny" placeholder="来源名称" style="width: 120px" />
      <NInput v-model:value="customForm.path" size="tiny" placeholder="只读文件路径" style="width: 260px" />
      <NSelect v-model:value="customForm.format" size="tiny" consistent-menu-width style="width: 90px"
        :options="[{ label: 'JSONL', value: 'jsonl' }, { label: 'JSON', value: 'json' }]" />
      <NSelect v-model:value="customForm.adapterId" size="tiny" consistent-menu-width style="width: 190px"
        :options="[...ADAPTER_TEMPLATES]" title="选择已有适配器协议，填自己的路径即可解析；通用字段映射需自行配 mapping" />
      <NInput v-model:value="customForm.mappingText" size="tiny" placeholder="字段映射 JSON（通用模板用）" style="width: 210px" />
      <NButton size="tiny" type="primary" @click="addCustom">添加来源</NButton>
    </div>
    </section>
    </template>

    <template v-if="pricingOnly">
    <section id="sec-pricing" class="anchor-section">
    <div class="section-head" style="margin-top: 20px">
      <h3 class="seg-title" style="margin: 0">本地费率表（显示单位：每 {{ unitName }} Tokens，内部按每 1K 存储）</h3>
      <div class="head-actions">
        <NButton size="tiny" @click="exportPricing('user')">导出用户费率</NButton>
        <NButton size="tiny" quaternary @click="exportPricing('merged')">导出合并视图</NButton>
        <NButton size="tiny" type="primary" @click="fileInput?.click()">导入本地模板</NButton>
        <input ref="fileInput" type="file" accept=".json,application/json" style="display: none" @change="onImportFile" />
      </div>
    </div>
    <p class="note setting-hint">reported 优先；缓存读/写、推理单价留空时回退至输入/输出单价；内置默认价目模式由顶部开关决定。</p>
    <div class="rule-form">
      <NSelect v-model:value="ruleForm.upstream" size="tiny" placeholder="渠道" style="width: 130px" :options="upstreamOptions" />
      <NSelect v-model:value="ruleForm.model" size="tiny" placeholder="模型" style="width: 180px" :options="modelOptions" />
      <NInput v-model:value="ruleForm.currency" size="tiny" placeholder="币种" style="width: 66px" />
      <NInputNumber v-model:value="ruleForm.input" size="tiny" :placeholder="`输入/${unitName}`" :min="0" :step="0.001" style="width: 100px" />
      <NInputNumber v-model:value="ruleForm.output" size="tiny" :placeholder="`输出/${unitName}`" :min="0" :step="0.001" style="width: 100px" />
      <NInputNumber v-model:value="ruleForm.cacheRead" size="tiny" :placeholder="`缓存读/${unitName}（空回退）`" :min="0" :step="0.001" style="width: 145px" />
      <NInputNumber v-model:value="ruleForm.cacheWrite" size="tiny" :placeholder="`缓存写/${unitName}（空回退）`" :min="0" :step="0.001" style="width: 145px" />
      <NInputNumber v-model:value="ruleForm.reasoning" size="tiny" :placeholder="`推理/${unitName}（空回退）`" :min="0" :step="0.001" style="width: 130px" />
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

    <NEmpty v-if="!pagedRules.length" description="暂无匹配的费率规则（可导入模板或点「一键初始化」）" size="small" />
    <div v-else class="table-scroll fixed-table">
      <table class="grid sticky-table">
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

    </section>
    </template>

    <template v-if="wizardOnly || initDraft.length">
      <div class="section-head">
        <h3 class="seg-title" style="margin: 0">初始化向导</h3>
        <NButton v-if="wizardOnly" size="tiny" @click="exportPricing('defaults')">导出默认模板</NButton>
      </div>
      <p class="note setting-hint">根据已采集账本自动生成费率草稿与余额登记行；这是初始化入口，不是日常配置页。仅写本地文件，不联网同步。</p>
      <div v-if="initDraft.length" class="wizard-card">
        <div class="section-head"><h4 style="margin: 0; font-size: 13px">初始化向导 · 费率草稿（缺价目不参与计价）</h4>
          <div class="head-actions">
            <NButton size="tiny" title="把内置默认价目表整张写进费率表（走与「导入本地模板」同一套校验与差异预览）"
              @click="importDefaultsTable">导入内置价目表（{{ defaultsCount }} 条）</NButton>
            <NButton size="tiny" quaternary title="到「费率与定价」里查看/编辑刚导入的价格" @click="emit('open-pricing')">去费率表查看</NButton>
            <NButton size="tiny" type="primary" title="只写入本机账本里用到、且表中有价的模型"
              @click="applyInitWizard">写入初始化数据</NButton>
            <NButton size="tiny" quaternary @click="initDraft = []">取消</NButton></div>
        </div>
        <p class="note setting-hint">价格按内置默认价目表填好（来源：墨镜自己的价目表，每 {{ unitName }} tokens）；
          缓存读/写按输入价回退、推理按输出价回退。标「缺价目」的行是没有价格的——留空且不写入费率表，账本里继续显示「—」，不假装免费。
          <b>首次使用</b>：点「导入内置价目表」把整张表写进费率表；只想给本机用到的模型写价，就用下面的草稿。</p>
        <div class="rule-form filter-bar">
          <NInput v-model:value="initQuery" size="tiny" clearable placeholder="查询渠道 / 模型" style="width: 220px" />
          <NSelect v-model:value="initUpstream" size="tiny" clearable placeholder="全部渠道" style="width: 150px"
            :options="initUpstreamOptions" />
          <NCheckbox v-model:checked="initOnlyLocal" size="small">只看本机账本出现过的模型</NCheckbox>
          <NButton size="tiny" quaternary @click="initQuery = ''; initUpstream = null; wizardPage = 1">清空查询</NButton>
        </div>
        <div class="table-scroll" style="height: 420px; max-height: 420px; overflow: auto;">
          <table class="grid">
            <thead><tr><th>渠道</th><th>模型</th><th class="num">调用</th><th class="num">输入/{{ unitName }}</th>
              <th class="num">输出/{{ unitName }}</th><th class="num">缓存读/{{ unitName }}</th><th class="num">缓存写/{{ unitName }}</th><th class="num">推理/{{ unitName }}</th></tr></thead>
            <tbody>
              <tr v-for="d in pagedInitDraft" :key="`${d.upstream}::${d.model}`" :class="{ 'row-missing': d.missing }">
                <td>{{ d.upstream }}</td>
                <td><span class="mono">{{ d.model }}</span><NTag v-if="d.missing" size="tiny" :bordered="false" type="warning" class="missing-tag">缺价目</NTag></td>
                <td class="num mono">{{ d.calls }}</td>
                <td v-for="key in ['inputPer1K','outputPer1K','cacheReadPer1K','cacheWritePer1K','reasoningPer1K']" :key="key" class="num">
                  <NInputNumber :value="fromStored((d as unknown as Record<string, number | null | undefined>)[key])"
                    size="tiny" :min="0" :step="0.00001" style="width: 124px"
                    :placeholder="initPlaceholder(d, key)"
                    :title="fmtUnitPrice((d as unknown as Record<string, number | null | undefined>)[key])"
                    @update:value="(v: number | null) => { (d as unknown as Record<string, unknown>)[key] = toStored(v); if (v !== null) d.missing = false; }" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="pager" style="margin-top: 8px">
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
        <div v-if="initCreditRows.length" style="margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px">
          <div class="section-head"><h4 style="margin: 0; font-size: 13px">余额登记（只需填数字，来源已预填）</h4>
            <NButton size="tiny" type="primary" @click="applyInitBalances">写入余额</NButton></div>
          <div v-for="row in initCreditRows" :key="row.provider" class="rule-form" style="margin: 4px 0">
            <span style="min-width: 140px; font-size: 12px">{{ row.provider }}</span>
            <NInputNumber v-model:value="row.balance" size="tiny" :min="0" :step="100" style="width: 120px" />
            <NInput v-model:value="row.unit" size="tiny" style="width: 88px" />
          </div>
        </div>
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
      <NEmpty v-if="!credits.snapshots.length" description="暂无积分/余量记录（可在初始化向导或上方登记）" size="small" />
      <div v-else class="table-scroll fixed-table">
        <table class="grid sticky-table">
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
  </div>
</template>

<style>
.settings-extras .section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.settings-extras .rule-form { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin: 8px 0 12px; }
.settings-extras .wizard-card { margin-top: 14px; padding: 12px 14px; border: 1px solid var(--primary); border-radius: 10px; background: var(--primary-weak); }
.settings-extras .pref-grid { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; padding: 10px 14px; border: 1px solid var(--line); border-radius: 10px; }
.settings-extras .pref-item { display: flex; align-items: center; gap: 8px; }
.settings-extras .pref-sync { margin-left: auto; font-size: 11px; }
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
.settings-extras .source-table { min-width: 1940px; }
.settings-extras .source-table .col-kind { width: 78px; min-width: 78px; }
.settings-extras .source-table .col-op { width: 180px; min-width: 180px; display: inline-flex; align-items: center; gap: 4px; }
.settings-extras .source-table thead th { position: sticky; top: 0; z-index: 8; background: var(--panel2); }
/* 横向滚动时表头左右固定列与列内容保持同向吸附，不随滚动消失 */
.settings-extras .source-table thead th.col-idx { left: 0; z-index: 9; }
.settings-extras .source-table thead th.col-name { left: 44px; z-index: 9; }
.settings-extras .source-table thead th.col-op { right: 0; z-index: 9; }
.settings-extras #sec-custom .col-op { width: 110px; min-width: 110px; display: inline-flex; align-items: center; gap: 4px; }
.settings-extras #sec-custom .sticky-table { min-width: 1240px; }
.settings-extras .source-table .col-usage { width: 104px; min-width: 104px; }
.settings-extras .source-table .col-access { width: 96px; min-width: 96px; }
.settings-extras .source-table .col-collect { width: 104px; min-width: 104px; }
.settings-extras .source-table .col-name { width: 130px; min-width: 130px; position: sticky; left: 44px; z-index: 2; background: var(--panel2); }
.settings-extras .source-table td.col-name { background: var(--panel); }
.settings-extras .source-table .col-status { width: 156px; min-width: 156px; }
.settings-extras .source-table .col-path { width: 270px; min-width: 270px; overflow: hidden; text-overflow: ellipsis; }
.settings-extras .source-table .col-files { width: 180px; min-width: 180px; overflow: hidden; text-overflow: ellipsis; }
.settings-extras .source-table .col-caps { width: 170px; min-width: 170px; }
.settings-extras .source-table .col-note { width: 280px; min-width: 280px; overflow: hidden; text-overflow: ellipsis; }
/* 初始化向导的费率草稿：缺价目行底色区分 + 「缺价目」标记（与真免费档的 0 区分开） */
.settings-extras .missing-tag { margin-left: 6px; }
.settings-extras .grid tbody tr.row-missing td { background: var(--panel2); }
.settings-extras .grid tbody tr.row-missing:hover td { background: var(--surface-hover); }
</style>
