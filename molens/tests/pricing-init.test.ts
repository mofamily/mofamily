// 初始化向导取价（2026-12-27）：默认价目表（core/pricing/defaults-table.json）是唯一真源，
// 账本里的模型 ID 是各家写法 → 取默认价时要认得形态差异；实在没有价的不参与计价。
import test from 'node:test';
import assert from 'node:assert/strict';
import { findRule, findDefaultRule, normalizeModelId } from '../src/core/pricing.ts';
import { DEFAULT_PRICING_RULES, defaultPricingDoc } from '../src/core/default-pricing.ts';
import table from '../src/core/pricing/defaults-table.json' with { type: 'json' };

test('normalizeModelId：大小写折叠 + 分隔符统一 + 去 sn- 前缀', () => {
  assert.equal(normalizeModelId('MiniMax-M3.1-Flash'), 'minimax-m3-1-flash');
  assert.equal(normalizeModelId('sn-minimax-m4'), 'minimax-m4');
  assert.equal(normalizeModelId('glm-5.3-flash'), 'glm-5-3-flash');
  assert.equal(normalizeModelId('  DeepSeek-V4.1-Flash '), 'deepseek-v4-1-flash');
});

test('默认价目表是唯一真源：schema 合法、含 hy4.1-flash / hy4-flash / hy4', () => {
  const t = table as { schema: string; unit: string; rules: Array<{ model: string }> };
  assert.equal(t.schema, 'molens-pricing/v1');
  assert.equal(t.unit, 'per1K');
  const ids = new Set(t.rules.map(r => r.model));
  assert.ok(ids.has('hy4.1-flash'), 'hy4.1-flash 应在默认价目表里');
  assert.ok(ids.has('hy4-flash'));
  assert.ok(ids.has('hy4'));
  assert.ok(t.rules.length >= 272, `默认价目条数应 ≥272，实际 ${t.rules.length}`);
  // 表与运行时常量必须一致（表改了、常量没改 → 这里会红）
  assert.equal(DEFAULT_PRICING_RULES.length, t.rules.length);
  assert.deepEqual(
    DEFAULT_PRICING_RULES.map(r => r.model).sort(),
    t.rules.map(r => r.model).sort(),
  );
});

test('findDefaultRule：精确优先，其次归一化匹配', () => {
  const doc = defaultPricingDoc();
  // 精确命中
  const exact = findDefaultRule(doc, { upstream: 'codearts', model: 'glm-5.3-flash' });
  assert.equal(exact?.model, 'glm-5.3-flash');
  // 大小写/前缀差异 → 归一化后命中同一档
  const upper = findDefaultRule(doc, { upstream: 'minimax', model: 'MiniMax-M3.1-Flash' });
  assert.equal(upper?.model, 'minimax-m3.1-flash');
  const sn = findDefaultRule(doc, { upstream: 'lingxi', model: 'sn-minimax-m4' });
  assert.equal(sn?.model, 'minimax-m4');
  // 版本不同 → 不套错价（宁可缺价目）
  assert.equal(findDefaultRule(doc, { upstream: 'lingxi', model: 'sn-sensenova-6.9-flash' }), null);
  assert.equal(findDefaultRule(doc, { upstream: 'lingxi', model: 'unknown' }), null);
});

test('运行时计价仍走精确匹配：归一化不会让 findRule 认错模型', () => {
  const doc = defaultPricingDoc();
  const row = { upstream: 'minimax', model: 'MiniMax-M3.1-Flash', software: 'x', time: new Date().toISOString() } as never;
  assert.equal(findRule(doc, row as never), null, '运行时不认归一化匹配（价目由初始化时按账本原始 id 写入）');
  const exactRow = { upstream: 'codearts', model: 'glm-5.3-flash', software: 'x', time: new Date().toISOString() } as never;
  assert.ok(findRule(doc, exactRow as never));
});

test('免费档（*free*）仍是 0 价，且与缺价目区分得开', () => {
  const doc = defaultPricingDoc();
  const free = findDefaultRule(doc, { upstream: 'workbuddy', model: 'hy4.1-flash-free' });
  assert.ok(free, '免费档应能匹配到 *free* 规则');
  assert.equal(free?.inputPer1K, 0);
  assert.equal(free?.outputPer1K, 0);
  // 缺价目的模型没有规则 → 取价返回 null（界面留空、写入跳过 → 账本显示「—」）
  assert.equal(findDefaultRule(doc, { upstream: 'lingxi', model: 'unknown' }), null);
});

test('默认价目规则表：免费档 + 本机常见档位齐全', () => {
  const ids = new Set(DEFAULT_PRICING_RULES.map(r => `${r.upstream}::${r.model}`));
  assert.ok(ids.has('*::*free*'));
  assert.ok(DEFAULT_PRICING_RULES.length > 250);
});
