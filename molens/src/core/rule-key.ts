// 费率规则判重键（P1-7，纯逻辑，无 Node/Electron 依赖——渲染层可直接引用）。
// 编辑规则时要保留 upstream/model/software/effectiveFrom/effectiveTo 元数据；
// 只按 upstream+model 判重会把带不同生效期/software 的规则误判为重复。

export interface RuleIdentity {
  upstream: string;
  model: string;
  software?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}

/** 规则身份键：渠道 + 模型 + software + 生效起止。 */
export function ruleDupKey(rule: RuleIdentity): string {
  return [rule.upstream, rule.model, rule.software ?? '', rule.effectiveFrom ?? '', rule.effectiveTo ?? ''].join('::');
}

/** 查找同键规则下标（skipIndex = 编辑中的原规则下标，不与自身判重）；无重复返回 -1。 */
export function findDuplicateRuleIndex<T extends RuleIdentity>(
  rules: T[],
  candidate: RuleIdentity,
  skipIndex: number | null = null,
): number {
  const key = ruleDupKey(candidate);
  return rules.findIndex((rule, index) => index !== skipIndex && ruleDupKey(rule) === key);
}
