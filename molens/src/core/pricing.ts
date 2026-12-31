// 计量与计费策略模式（2026-12-24 重构）：算什么（MetricStrategy）与怎么算（PricingStrategy）解耦。
// 本地费率表 pricing.json 按 upstream + model + 生效期 + 可选 software 配置，禁联网调价；
// 金额必带 basis（reported / priced / estimated），无价目输出 null 并单列缺价目计数，不猜数。

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWrite } from '@mofamily/kernel';
import type { EventRow } from './ledger.ts';
import { billableInputOf } from './cache-policy.ts';
export { ruleDupKey, findDuplicateRuleIndex } from './rule-key.ts';

export type CostBasis = 'reported' | 'priced' | 'estimated';

export interface PriceRule {
  upstream: string;
  model: string;
  software?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  currency: string;
  inputPer1K: number;
  outputPer1K: number;
  cacheReadPer1K?: number;
  cacheWritePer1K?: number;
  reasoningPer1K?: number;
  pointsPer1K?: number;
}

export interface PricingDoc {
  version: number;
  rules: PriceRule[];
}

export interface MetricResult {
  amount: number | null;
  currency: string | null;
  basis: CostBasis | null;
  priceVersion: string | null;
  strategy: string;
}

export interface PricingStrategy {
  readonly name: string;
  compute(row: EventRow, rule: PriceRule | null, docVersion: number): MetricResult | null;
}

export class ReportedPricing implements PricingStrategy {
  readonly name = 'reported';
  compute(row: EventRow): MetricResult | null {
    if (row.cost_amount === null) return null;
    return { amount: row.cost_amount, currency: row.cost_currency, basis: 'reported', priceVersion: null, strategy: this.name };
  }
}

function computeByRule(row: EventRow, rule: PriceRule, basis: CostBasis, docVersion: number): MetricResult | null {
  const hasTokens = row.tokens_in !== null || row.tokens_out !== null;
  if (!hasTokens) return null;
  const input = row.tokens_in ?? 0;
  const output = row.tokens_out ?? 0;
  const cacheRead = row.tokens_cache_read ?? 0;
  const cacheWrite = row.tokens_cache_write ?? 0;
  const reasoning = row.tokens_reasoning ?? 0;
  // 可计费输入按**来源自己的缓存口径**算（Anthropic 系 input 不含缓存 ⇒ 不扣；OpenAI 系 input 含缓存 ⇒ 扣掉）
  const billableInput = billableInputOf(row.source, input, cacheRead, cacheWrite);
  // 推理 token 去重计价（P1-2）：WorkBuddy / CodeArts / TeleAgent 等来源的 tokens_out 已包含 reasoning，
  // 未配置 reasoningPer1K 时不能再按 output 单价加一遍（旧版 ?? outputPer1K 导致重复计费）；
  // 只有规则显式配置了 reasoningPer1K 才把 reasoning 单独计价（0 也算显式配置=免费）。
  const reasoningCost = typeof rule.reasoningPer1K === 'number'
    ? (reasoning / 1000) * rule.reasoningPer1K
    : 0;
  const amount =
    (billableInput / 1000) * rule.inputPer1K +
    (cacheRead / 1000) * (rule.cacheReadPer1K ?? rule.inputPer1K) +
    (cacheWrite / 1000) * (rule.cacheWritePer1K ?? rule.inputPer1K) +
    (output / 1000) * rule.outputPer1K +
    reasoningCost;
  return {
    amount: Math.round(amount * 1_000_000) / 1_000_000,
    currency: rule.currency,
    basis,
    priceVersion: `v${docVersion}`,
    strategy: basis === 'priced' ? 'TablePricing' : 'PointsRulePricing',
  };
}

export class TablePricing implements PricingStrategy {
  readonly name = 'TablePricing';
  compute(row: EventRow, rule: PriceRule | null, docVersion: number): MetricResult | null {
    if (!rule) return null;
    return computeByRule(row, rule, 'priced', docVersion);
  }
}

export class PointsRulePricing implements PricingStrategy {
  readonly name = 'PointsRulePricing';
  compute(row: EventRow, rule: PriceRule | null, docVersion: number): MetricResult | null {
    if (!rule || rule.pointsPer1K === undefined) return null;
    const tokens = (row.tokens_in ?? 0) + (row.tokens_out ?? 0);
    return {
      amount: Math.round((tokens / 1000) * rule.pointsPer1K * 1_000_000) / 1_000_000,
      currency: 'points',
      basis: 'estimated',
      priceVersion: `v${docVersion}`,
      strategy: this.name,
    };
  }
}

export class EstimatedPricing implements PricingStrategy {
  readonly name = 'EstimatedPricing';
  compute(row: EventRow, rule: PriceRule | null, docVersion: number): MetricResult | null {
    if (!rule || row.tokens_in === null || row.tokens_out === null) return null;
    return computeByRule(row, rule, 'estimated', docVersion);
  }
}

export class NonePricing implements PricingStrategy {
  readonly name = 'NonePricing';
  compute(): MetricResult | null { return null; }
}

export const DEFAULT_STRATEGY_CHAIN: PricingStrategy[] = [
  new ReportedPricing(),
  new TablePricing(),
  new NonePricing(),
];

/** 规则身份：命中规则的内容指纹（前 16 位 hex）。
 *  成本快照存它，用来回答「这条成本是按哪条规则、哪一版价目、什么时候算的」。 */
export function ruleIdOf(rule: PriceRule): string {
  const key = [rule.upstream, rule.model, rule.software ?? '', rule.effectiveFrom ?? '', rule.effectiveTo ?? '', rule.currency,
    rule.inputPer1K, rule.outputPer1K, rule.cacheReadPer1K ?? '', rule.cacheWritePer1K ?? '', rule.reasoningPer1K ?? '', rule.pointsPer1K ?? ''].join('|');
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}


/** 费率表落盘路径（dataDir/pricing.json）。 */
export function pricingFileOf(dataDir: string): string {
  return path.join(dataDir, 'pricing.json');
}

/** 空费率文档（无规则）。 */
export function emptyPricingDoc(): PricingDoc {
  return { version: 1, rules: [] };
}

/** 读本地费率表；缺文件/坏 JSON → 空文档，规则只保留 upstream/model 为字符串的条目。 */
export async function loadPricing(dataDir: string): Promise<PricingDoc> {
  const raw = await fs.readFile(pricingFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return emptyPricingDoc();
  try {
    const parsed = JSON.parse(raw) as Partial<PricingDoc>;
    if (parsed && Array.isArray(parsed.rules)) {
      return {
        version: typeof parsed.version === 'number' && parsed.version > 0 ? parsed.version : 1,
        rules: parsed.rules.filter(r => r && typeof r.upstream === 'string' && typeof r.model === 'string'
          && Number.isFinite(r.inputPer1K) && Number.isFinite(r.outputPer1K)),
      };
    }
  } catch { /* 坏配置回落空规则，不阻塞启动 */ }
  return emptyPricingDoc();
}

/** 写本地费率表（清洗非法规则后落盘），返回实际写入的内容。 */
export async function savePricing(dataDir: string, doc: PricingDoc): Promise<PricingDoc> {
  const clean: PricingDoc = {
    version: typeof doc.version === 'number' && doc.version > 0 ? Math.round(doc.version) : 1,
    // 与 loadPricing 同口径：上游/模型是字符串、输入/输出单价是有限数字（缺字段规则会算出 NaN）
    rules: Array.isArray(doc.rules) ? doc.rules.filter(r => r && typeof r.upstream === 'string' && typeof r.model === 'string'
      && Number.isFinite(r.inputPer1K) && Number.isFinite(r.outputPer1K)) : [],
  };
  await atomicWrite(pricingFileOf(dataDir), JSON.stringify(clean, null, 2));
  return clean;
}

function scoreRule(rule: PriceRule): number {
  const modelScore = rule.model === '*' || (rule.model.startsWith('*') && rule.model.endsWith('*')) ? 0 : 1;
  return (rule.software ? 4 : 0) + (rule.upstream === '*' ? 0 : 2) + modelScore;
}

function matchModel(pattern: string, model: string): boolean {
  if (pattern === '*') return true;
  if (pattern.startsWith('*') && pattern.endsWith('*')) return model.includes(pattern.slice(1, -1));
  return pattern === model;
}

/**
 * 模型 ID 归一化：大小写折叠、分隔符统一为 '-'、去掉厂商命名空间前缀（sn-）。
 * 只用于「给本机模型找默认参考价」——**运行时计价仍走精确匹配**（findRule），不猜价。
 */
export function normalizeModelId(id: string): string {
  return String(id).trim().toLowerCase()
    .replace(/[._\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^sn-/, '');
}

/** 归一化后的模型匹配：只认 id 形态差异，不做前缀/子串模糊——版本不同宁可缺价目也不套错价。 */
function matchNormalized(pattern: string, model: string): boolean {
  if (pattern === '*') return true;
  const wildcard = pattern.startsWith('*') && pattern.endsWith('*');
  const core = wildcard ? pattern.slice(1, -1) : pattern;
  const p = normalizeModelId(core);
  const m = normalizeModelId(model);
  return wildcard ? m.includes(p) : p === m;
}

/**
 * 初始化取价：精确匹配优先，其次归一化匹配（认得各家的模型写法差异）。
 * 例：账本里的 `MiniMax-M3.1-Flash` / `sn-minimax-m4` → 内置表的 `minimax-m3.1-flash` / `minimax-m4`。
 * 归一化只用于**取默认参考价**；写入费率表时用的是账本里的原始 id，运行时仍精确匹配 ✓。
 */
export function findDefaultRule(doc: PricingDoc, row: { upstream: string; model: string; software?: string }): PriceRule | null {
  const exact = findRule(doc, row as unknown as EventRow);
  if (exact) return exact;
  const upstream = normalizeModelId(row.upstream);
  const matches = doc.rules.filter(rule => {
    if (rule.upstream !== '*' && normalizeModelId(rule.upstream) !== upstream) return false;
    if (rule.software && rule.software !== row.software) return false;
    return matchNormalized(rule.model, row.model);
  });
  if (!matches.length) return null;
  matches.sort((a, b) => scoreRule(b) - scoreRule(a)
    || (b.effectiveFrom || '9999-12-31').localeCompare(a.effectiveFrom || '9999-12-31'));
  return matches[0] ?? null;
}

/** 生效期起点：纯日期（yyyy-MM-dd）按当地当天 00:00:00 算，带时刻的原样解析。 */
function startOfDay(value: string): number {
  return value.length <= 10 ? new Date(`${value}T00:00:00`).getTime() : Date.parse(value);
}

/** 生效期终点：纯日期按当地当天 23:59:59.999 算（填截止日当天仍生效）。 */
function endOfDay(value: string): number {
  return value.length <= 10 ? new Date(`${value}T23:59:59.999`).getTime() : Date.parse(value);
}

/** 精确规则优先（software > 精确 upstream/model > 通配），再按生效时间过滤。 */
export function findRule(doc: PricingDoc, row: EventRow, when = new Date()): PriceRule | null {
  const at = when.getTime();
  const matches = doc.rules.filter(rule => {
    if (rule.upstream !== '*' && rule.upstream !== row.upstream) return false;
    if (!matchModel(rule.model, row.model)) return false;
    if (rule.software && rule.software !== row.software) return false;
    if (rule.effectiveFrom && startOfDay(rule.effectiveFrom) > at) return false;
    if (rule.effectiveTo && endOfDay(rule.effectiveTo) < at) return false;
    return true;
  });
  matches.sort((a, b) => scoreRule(b) - scoreRule(a)
    || (b.effectiveFrom || '9999-12-31').localeCompare(a.effectiveFrom || '9999-12-31'));
  return matches[0] ?? null;
}

/** 按策略链求一条事件的计量结果：reported 优先，再按指定策略，最后 none。 */
export function evaluatePricing(
  row: EventRow,
  doc: PricingDoc,
  chain: PricingStrategy[] = DEFAULT_STRATEGY_CHAIN,
  when = new Date(),
): MetricResult | null {
  const rule = findRule(doc, row, when);
  for (const strategy of chain) {
    const result = strategy.compute(row, rule, doc.version);
    if (result) return result;
  }
  return null;
}

/** 为没有成本的事件套用策略计算（不覆盖上游 reported 值）。 */
export function applyPricingToRows(
  rows: EventRow[],
  doc: PricingDoc,
  chain: PricingStrategy[] = DEFAULT_STRATEGY_CHAIN,
  when = new Date(),
): { rows: EventRow[]; priced: number; missingCost: number } {
  let priced = 0;
  let missingCost = 0;
  const out = rows.map(row => {
    if (row.cost_amount !== null) return row;
    const result = evaluatePricing(row, doc, chain, when);
    if (!result) { missingCost++; return row; }
    priced++;
    return { ...row, cost_amount: result.amount, cost_currency: result.currency, cost_basis: result.basis };
  });
  return { rows: out, priced, missingCost };
}
