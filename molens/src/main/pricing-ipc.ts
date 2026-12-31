// 主进程 · 费率与定价 IPC（查询 / 保存 / 初始化草稿 / 导出模板 / 校验 / 导入 / 导入内置默认表）。
//
// 从 main/index.ts 拆出的独立模块：费率文档的读写状态由调用方注入（getPricing / setPricing），
// 模块内只做「校验 → 预览 → 写盘 → 同步给账本计价器 → 通知」这一条固定流程。
// 全部本地，绝不联网调价。

import { ipcMain } from 'electron';
import type { Ledger } from '../core/ledger.ts';
import { findDefaultRule, savePricing, type PriceRule, type PricingDoc } from '../core/pricing.ts';
import { mergePricing, defaultPricingDoc } from '../core/default-pricing.ts';
import { validateTemplate, exportTemplate, previewImport, type ImportStrategy, type PricingTemplateV1 } from '../core/pricing-template.ts';
import type { MolensSettings } from '../core/settings.ts';
import type { EventFilter } from '../core/ledger-types.ts';
import type { NotificationKind, NotificationLevel } from '../core/notifications.ts';
import { logInfo, logError } from './log.ts';
import { commitPricingDoc, type PricingSyncTarget } from './pricing-state.ts';

export interface PricingIpcDeps {
  dataDir: string;
  ledger: Ledger;
  getPricing(): PricingDoc;
  setPricing(doc: PricingDoc): void;
  getSettings(): MolensSettings;
  notify(input: { kind: NotificationKind; level: NotificationLevel; title: string; detail: string }): void;
}

/** 注册费率/定价 IPC 通道（查询、保存、草稿、导出模板、校验、导入、内置默认表）。 */
export function registerPricingIpc(deps: PricingIpcDeps): void {
  const { dataDir, ledger } = deps;
  let pricing: PricingDoc = deps.getPricing();
  /** 费率写入后的统一同步入口（P1-1）：主进程状态 + 账本计价器一起更新，避免 settings-save 回滚。 */
  const pricingSync: PricingSyncTarget = {
    setPricing: doc => { pricing = doc; deps.setPricing(doc); },
    getDefaultPricingMode: () => deps.getSettings().defaultPricingMode,
    setLedgerPricing: doc => ledger.setPricing(doc),
  };
  function applyPricingDoc(doc: PricingDoc): void {
    commitPricingDoc(pricingSync, doc);
  }

  /** 重算历史成本（2026-12-28）：成本快照改为「入库即定价」后，改价 / 新增 / 删除规则只影响之后入库的事件；
   *  要改历史必须显式走这里——先预览（多少条会变、各币种前后合计差多少），确认后再执行。 */
  function recalcFilter(input: unknown): EventFilter {
    const payload = (input && typeof input === 'object' ? input : {}) as { days?: unknown };
    const days = typeof payload.days === 'number' && Number.isFinite(payload.days) && payload.days > 0 ? Math.floor(payload.days) : 0;
    return { days };
  }
  ipcMain.handle('molens:pricing-recalc-preview', async (_event, input: unknown) => ledger.previewPricingRecalc(recalcFilter(input)));
  ipcMain.handle('molens:pricing-recalc', async (_event, input: unknown) => {
    const summary = await ledger.recalcPricing(recalcFilter(input));
    deps.notify({
      kind: 'pricing', level: 'success', title: '历史成本已按当前费率表重算',
      detail: `扫描 ${summary.scanned} 条，更新 ${summary.changed} 条，重算后仍缺价目 ${summary.missing} 条`,
    });
    logInfo('pricing', `历史成本重算 · 扫描 ${summary.scanned} 条，更新 ${summary.changed} 条，仍缺价目 ${summary.missing} 条`);
    return summary;
  });

  /** 保存/导入费率后的历史影响提示（P1-1）：入库即定价 ⇒ 改价不自动改历史。
   *  changed>0 就把「多少条会变、去哪里重算」带进通知，不让用户以为改了没生效。 */
  function recalcHint(): string {
    try {
      const preview = ledger.previewPricingRecalc({ days: 0 });
      return preview.changed > 0
        ? `；已有历史中 ${preview.changed} 条成本会变——到「费率与定价」页底部的「历史成本重算」确认后应用`
        : '；已有历史成本已与当前规则一致';
    } catch { return ''; }
  }

  ipcMain.handle('molens:pricing-get', async () => pricing);
  ipcMain.handle('molens:pricing-save', async (_event, doc: unknown) => {
    const input = (doc && typeof doc === 'object' ? doc : {}) as Partial<PricingDoc>;
    pricing = await savePricing(dataDir, { version: input.version ?? (pricing.version + 1), rules: input.rules ?? [] });
    applyPricingDoc(pricing);
    deps.notify({
      kind: 'pricing', level: 'success', title: '费率表已保存',
      detail: `共 ${pricing.rules.length} 条规则（版本 v${pricing.version}）${recalcHint()}`,
    });
    logInfo('pricing', `费率表已保存 · ${pricing.rules.length} 条规则 · 版本 v${pricing.version}`);
    return pricing;
  });

  /** 一键初始化向导：从已采集账本生成费率草稿（不直接写库，由用户确认后调用 pricing-save）。 */
  ipcMain.handle('molens:pricing-init', async () => {
    // P1-6：全量聚合（旧版 events limit:1000 只取最近 1000 条，老模型/早期调用直接丢失）
    const rows = ledger.pricingInitSummary();
    const seen = new Map<string, { upstream: string; model: string; calls: number; tokens: number; cost: number; suggested: PriceRule | null }>();
    const defaults = defaultPricingDoc();
    for (const row of rows) {
      const key = `${row.upstream}::${row.model}`;
      const suggested = findDefaultRule(defaults, row) ?? null;
      seen.set(key, { upstream: row.upstream, model: row.model, calls: row.calls, tokens: row.tokens, cost: row.cost, suggested });
    }
    // 补充内置参考价目（本机未出现但已预置的模型），让初始化向导有完整可参考的价目清单
    for (const r of defaults.rules) {
      const key = `${r.upstream}::${r.model}`;
      if (!seen.has(key)) seen.set(key, { upstream: r.upstream, model: r.model, calls: 0, tokens: 0, cost: 0, suggested: r });
    }
    return {
      models: [...seen.values()].sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model)),
      snapshots: ledger.creditSnapshots(),
      mode: deps.getSettings().defaultPricingMode,
    };
  });

  ipcMain.handle('molens:pricing-export', async (_event, scope: unknown) => {
    const s = scope === 'defaults' || scope === 'merged' ? scope : 'user';
    const rules = s === 'defaults' ? defaultPricingDoc().rules
      : s === 'merged' ? mergePricing(pricing, deps.getSettings().defaultPricingMode).rules
        : pricing.rules;
    return exportTemplate(rules, s);
  });

  /** 墨镜自己的内置默认价目表（唯一真源：core/pricing/defaults-table.json）——导出与一键导入都用它。 */
  function defaultsTemplate(): PricingTemplateV1 {
    return exportTemplate(defaultPricingDoc().rules, 'defaults');
  }

  ipcMain.handle('molens:pricing-validate', async (_event, jsonText: unknown) => {
    let parsed: unknown;
    try { parsed = JSON.parse(String(jsonText ?? '')); }
    catch (e) { return { ok: false, errors: [`E_JSON: 文件不是合法 JSON：${(e as Error).message}`] }; }
    const result = validateTemplate(parsed);
    if (!result.ok) return result;
    const incoming = result.doc.rules.map(r => ({
      upstream: r.upstream, model: r.model, software: r.software || undefined,
      effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
      currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
      cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
      reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
    }));
    const skip = previewImport(pricing.rules, incoming, 'skip');
    const overwrite = previewImport(pricing.rules, incoming, 'overwrite');
    return { ok: true, doc: result.doc, preview: { skip, overwrite } };
  });

  ipcMain.handle('molens:pricing-import', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as { jsonText?: string; strategy?: ImportStrategy };
    let parsed: unknown;
    try { parsed = JSON.parse(String(payload.jsonText ?? '')); }
    catch (e) {
      deps.notify({ kind: 'pricing', level: 'error', title: '价目表导入失败', detail: `文件不是合法 JSON：${(e as Error).message}` });
      logError('pricing', `价目表导入失败：文件不是合法 JSON：${(e as Error).message}`);
      return { ok: false, errors: [`E_JSON: ${(e as Error).message}`] };
    }
    const result = validateTemplate(parsed);
    if (!result.ok) {
      deps.notify({ kind: 'pricing', level: 'error', title: '价目表导入失败', detail: result.errors.slice(0, 2).join('；') });
      logError('pricing', `价目表导入失败：${result.errors.slice(0, 2).join('；')}`);
      return result;
    }
    const incoming: PriceRule[] = result.doc.rules.map(r => ({
      upstream: r.upstream, model: r.model, software: r.software || undefined,
      effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
      currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
      cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
      reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
    }));
    const preview = previewImport(pricing.rules, incoming, payload.strategy === 'overwrite' ? 'overwrite' : 'skip');
    pricing = await savePricing(dataDir, { version: pricing.version + 1, rules: preview.rules });
    applyPricingDoc(pricing);
    deps.notify({
      kind: 'pricing', level: 'success', title: '价目表导入完成',
      detail: `新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条${recalcHint()}`,
    });
    logInfo('pricing', `价目表导入完成 · 新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条 · 版本 v${pricing.version}`);
    return { ok: true, added: preview.added, overwritten: preview.overwritten, skipped: preview.skipped, version: pricing.version };
  });

  /**
   * 首次使用：一键导入**墨镜自己的内置默认价目表**（core/pricing/defaults-table.json）。
   * 与「导入本地模板」走同一条路：表 → 严格校验 → 差异预览 → 写入用户费率表（不联网、不读外部软件的库）。
   */
  ipcMain.handle('molens:pricing-import-defaults', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as { strategy?: ImportStrategy };
    const result = validateTemplate(defaultsTemplate());
    if (!result.ok) {
      deps.notify({ kind: 'pricing', level: 'error', title: '内置价目表导入失败', detail: result.errors.slice(0, 2).join('；') });
      logError('pricing', `内置价目表导入失败：${result.errors.slice(0, 2).join('；')}`);
      return result;
    }
    const incoming: PriceRule[] = result.doc.rules.map(r => ({
      upstream: r.upstream, model: r.model, software: r.software || undefined,
      effectiveFrom: r.effectiveFrom || undefined, effectiveTo: r.effectiveTo || undefined,
      currency: r.currency, inputPer1K: r.inputPer1K, outputPer1K: r.outputPer1K,
      cacheReadPer1K: r.cacheReadPer1K ?? undefined, cacheWritePer1K: r.cacheWritePer1K ?? undefined,
      reasoningPer1K: r.reasoningPer1K ?? undefined, pointsPer1K: r.pointsPer1K ?? undefined,
    }));
    const preview = previewImport(pricing.rules, incoming, payload.strategy === 'overwrite' ? 'overwrite' : 'skip');
    pricing = await savePricing(dataDir, { version: pricing.version + 1, rules: preview.rules });
    applyPricingDoc(pricing);
    deps.notify({
      kind: 'pricing', level: 'success', title: '内置价目表导入完成',
      detail: `新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条（内置共 ${incoming.length} 条）${recalcHint()}`,
    });
    logInfo('pricing', `内置价目表导入完成 · 新增 ${preview.added} 条，覆盖 ${preview.overwritten} 条，跳过 ${preview.skipped} 条（内置共 ${incoming.length} 条）`);
    return { ok: true, added: preview.added, overwritten: preview.overwritten, skipped: preview.skipped, total: incoming.length, version: pricing.version };
  });
}
