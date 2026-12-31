// 费率文档状态同步（P1-1，纯逻辑无 Electron 依赖，便于单测）。
//
// 背景：主进程持有 pricing 文档（pricing-get / settings-save 都读它），账本计价器另有自己的费率表副本。
// 旧版 pricing-save / pricing-import / pricing-import-defaults 落盘后只更新账本，从未回写主进程的 pricing
// ⇒ 之后任何一次 settings-save（改个主题/布局）都会用主进程旧 pricing 重设账本 ⇒ 刚保存的费率被静默回滚。
// 修复：所有费率写入统一走 commitPricingDoc()，同时更新主进程状态与账本计价器。

import type { PricingDoc } from '../core/pricing.ts';
import { mergePricing } from '../core/default-pricing.ts';

export interface PricingSyncTarget {
  /** 更新主进程持有的当前费率文档（settings-save 与 pricing-get 以此为唯一状态源）。 */
  setPricing(doc: PricingDoc): void;
  /** 当前默认价目模式（builtin = 用户规则 + 内置默认兜底；missing = 只用用户规则）。 */
  getDefaultPricingMode(): 'builtin' | 'missing';
  /** 更新账本计价器使用的合并后费率表。 */
  setLedgerPricing(doc: PricingDoc): void;
}

/** 提交一份已落盘/已校验的费率文档：同步主进程状态 + 按默认价目模式刷新账本计价表。 */
export function commitPricingDoc(target: PricingSyncTarget, doc: PricingDoc): PricingDoc {
  target.setPricing(doc);
  target.setLedgerPricing(mergePricing(doc, target.getDefaultPricingMode()));
  return doc;
}
