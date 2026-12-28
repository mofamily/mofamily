// 费率模板规范 v1（2026-12-24）：严格校验、导出与本地导入差异预览。
// 严守永不上云：仅本机 JSON 文件，不提供任何远程同步入口。

import type { PriceRule } from './pricing.ts';

export interface TemplateRule {
  upstream: string;
  model: string;
  software?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  currency: string;
  inputPer1K: number;
  outputPer1K: number;
  cacheReadPer1K?: number | null;
  cacheWritePer1K?: number | null;
  reasoningPer1K?: number | null;
  pointsPer1K?: number | null;
}

export interface PricingTemplateV1 {
  schema: 'molens-pricing/v1';
  version: number;
  unit: 'per1K';
  currency: string;
  exportedAt?: string;
  scope: 'defaults' | 'user' | 'merged';
  rules: TemplateRule[];
}

export type ImportStrategy = 'skip' | 'overwrite';

export interface ImportPreview {
  added: number;
  overwritten: number;
  skipped: number;
  rules: PriceRule[];
}

export type ValidateResult =
  | { ok: true; doc: PricingTemplateV1 }
  | { ok: false; errors: string[] };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function isNonNeg(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function ruleKey(r: { software?: string; upstream: string; model: string; effectiveFrom?: string }): string {
  return `${r.software || ''}::${r.upstream}::${r.model}::${r.effectiveFrom || ''}`;
}

function toInternal(rule: TemplateRule): PriceRule {
  return {
    upstream: rule.upstream,
    model: rule.model,
    software: rule.software || undefined,
    effectiveFrom: rule.effectiveFrom || undefined,
    effectiveTo: rule.effectiveTo || undefined,
    currency: rule.currency,
    inputPer1K: rule.inputPer1K,
    outputPer1K: rule.outputPer1K,
    cacheReadPer1K: rule.cacheReadPer1K ?? undefined,
    cacheWritePer1K: rule.cacheWritePer1K ?? undefined,
    reasoningPer1K: rule.reasoningPer1K ?? undefined,
    pointsPer1K: rule.pointsPer1K ?? undefined,
  };
}

/** 严格校验模板；任一错误整份拒绝，不部分写入。 */
export function validateTemplate(input: unknown): ValidateResult {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['E_SCHEMA: 根节点必须是 JSON 对象'] };
  }
  const doc = input as Record<string, unknown>;
  if (doc.schema !== 'molens-pricing/v1') errors.push('E_SCHEMA: schema 必须为 molens-pricing/v1');
  if (typeof doc.version !== 'number' || !Number.isInteger(doc.version) || doc.version <= 0) errors.push('E_FIELD: version 必须为正整数');
  if (doc.unit !== 'per1K') errors.push('E_UNIT: unit 必须为 per1K（若为每百万单价请先换算为每 1K）');
  if (typeof doc.currency !== 'string' || !doc.currency.trim()) errors.push('E_FIELD: currency 必填');
  if (doc.scope !== 'defaults' && doc.scope !== 'user' && doc.scope !== 'merged') errors.push('E_FIELD: scope 必须为 defaults/user/merged');
  if (!Array.isArray(doc.rules)) errors.push('E_COUNT: rules 必须为数组');
  else if (doc.rules.length > 5000) errors.push('E_COUNT: 单文件规则上限 5000 条');
  if (errors.length) return { ok: false, errors };

  const seen = new Set<string>();
  const rules: TemplateRule[] = [];
  const list = doc.rules as unknown[];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    const prefix = `第 ${i + 1} 条`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`E_FIELD: ${prefix} 必须是对象`); continue; }
    const r = raw as Record<string, unknown>;
    if (typeof r.upstream !== 'string' || !r.upstream.trim()) errors.push(`E_FIELD: ${prefix} upstream 必填`);
    if (typeof r.model !== 'string' || !r.model.trim()) errors.push(`E_FIELD: ${prefix} model 必填`);
    if (typeof r.currency !== 'string' || !r.currency.trim()) errors.push(`E_FIELD: ${prefix} currency 必填`);
    if (!isNonNeg(r.inputPer1K)) errors.push(`E_FIELD: ${prefix} inputPer1K 必须为非负有限数`);
    if (!isNonNeg(r.outputPer1K)) errors.push(`E_FIELD: ${prefix} outputPer1K 必须为非负有限数`);
    for (const key of ['cacheReadPer1K', 'cacheWritePer1K', 'reasoningPer1K', 'pointsPer1K']) {
      if (r[key] !== undefined && r[key] !== null && !isNonNeg(r[key])) errors.push(`E_FIELD: ${prefix} ${key} 必须为非负有限数或 null`);
    }
    for (const key of ['effectiveFrom', 'effectiveTo']) {
      const val = r[key];
      if (val === undefined || val === null || val === '') continue;
      if (typeof val !== 'string' || !DAY.test(val) || Number.isNaN(Date.parse(`${val}T12:00:00`))) {
        errors.push(`E_DATE: ${prefix} ${key} 必须为 yyyy-MM-dd`);
      }
    }
    if (typeof r.effectiveFrom === 'string' && typeof r.effectiveTo === 'string' && r.effectiveFrom && r.effectiveTo && r.effectiveFrom > r.effectiveTo) {
      errors.push(`E_DATE: ${prefix} effectiveFrom 不能晚于 effectiveTo`);
    }
    const key = ruleKey({
      software: typeof r.software === 'string' ? r.software : '',
      upstream: String(r.upstream ?? ''),
      model: String(r.model ?? ''),
      effectiveFrom: typeof r.effectiveFrom === 'string' ? r.effectiveFrom : '',
    });
    if (seen.has(key)) errors.push(`E_DUPLICATE: ${prefix} 与前面规则重复（${key}）`);
    seen.add(key);
    rules.push({
      upstream: String(r.upstream ?? '').trim(),
      model: String(r.model ?? '').trim(),
      software: typeof r.software === 'string' && r.software.trim() ? r.software.trim() : undefined,
      effectiveFrom: typeof r.effectiveFrom === 'string' && r.effectiveFrom ? r.effectiveFrom : undefined,
      effectiveTo: typeof r.effectiveTo === 'string' && r.effectiveTo ? r.effectiveTo : undefined,
      currency: String(r.currency ?? doc.currency),
      inputPer1K: Number(r.inputPer1K),
      outputPer1K: Number(r.outputPer1K),
      cacheReadPer1K: r.cacheReadPer1K === null || r.cacheReadPer1K === undefined ? null : Number(r.cacheReadPer1K),
      cacheWritePer1K: r.cacheWritePer1K === null || r.cacheWritePer1K === undefined ? null : Number(r.cacheWritePer1K),
      reasoningPer1K: r.reasoningPer1K === null || r.reasoningPer1K === undefined ? null : Number(r.reasoningPer1K),
      pointsPer1K: r.pointsPer1K === null || r.pointsPer1K === undefined ? null : Number(r.pointsPer1K),
    });
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    doc: {
      schema: 'molens-pricing/v1', version: Number(doc.version), unit: 'per1K',
      currency: String(doc.currency), exportedAt: typeof doc.exportedAt === 'string' ? doc.exportedAt : undefined,
      scope: doc.scope as PricingTemplateV1['scope'], rules,
    },
  };
}

/** 把规则列表导出为 molens-pricing/v1 模板（可选字段缺失时落空串/null）。 */
export function exportTemplate(rules: PriceRule[], scope: PricingTemplateV1['scope'], currency = 'CNY'): PricingTemplateV1 {
  return {
    schema: 'molens-pricing/v1', version: 1, unit: 'per1K', currency,
    exportedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), scope,
    rules: rules.map(r => ({
      upstream: r.upstream, model: r.model, software: r.software ?? '',
      effectiveFrom: r.effectiveFrom ?? '', effectiveTo: r.effectiveTo ?? '', currency: r.currency ?? currency,
      inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
      cacheReadPer1K: r.cacheReadPer1K ?? null, cacheWritePer1K: r.cacheWritePer1K ?? null,
      reasoningPer1K: r.reasoningPer1K ?? null, pointsPer1K: r.pointsPer1K ?? null,
    })),
  };
}

/** 导入差异预览：按 (software, upstream, model, effectiveFrom) 判重。 */
export function previewImport(current: PriceRule[], incoming: PriceRule[], strategy: ImportStrategy): ImportPreview {
  const map = new Map<string, PriceRule>();
  for (const r of current) map.set(ruleKey(r), r);
  let added = 0;
  let overwritten = 0;
  let skipped = 0;
  for (const r of incoming) {
    const key = ruleKey(r);
    if (!map.has(key)) { map.set(key, r); added++; }
    else if (strategy === 'overwrite') { map.set(key, r); overwritten++; }
    else skipped++;
  }
  return { added, overwritten, skipped, rules: [...map.values()] };
}
