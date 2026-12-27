// 墨镜默认价目表的维护工具（表 = 唯一真源：src/core/pricing/defaults-table.json）。
//
// 用法：
//   node --experimental-strip-types scripts/pricing-table.mjs --check        校验表（schema/字段/重复）
//   node --experimental-strip-types scripts/pricing-table.mjs --csv <out>   导出 CSV（用表格软件看）
//   node --experimental-strip-types scripts/pricing-table.mjs --json <out>  导出模板副本（molens-pricing/v1，可导入）
//
// 严格校验复用 core/pricing-template.ts 的 validateTemplate（与「导入本地模板」同一套口径 ✓）。
// 只读本地表，不联网、不读任何外部软件的库。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TABLE = path.join(APP_DIR, 'src', 'core', 'pricing', 'defaults-table.json');

const { validateTemplate } = await import('../src/core/pricing-template.ts');
const { DEFAULT_PRICING_RULES } = await import('../src/core/default-pricing.ts');

const raw = JSON.parse(fs.readFileSync(TABLE, 'utf8'));
const checked = validateTemplate(raw);
if (!checked.ok) {
  console.error('✘ 价目表不合规：');
  for (const e of checked.errors.slice(0, 20)) console.error('   ' + e);
  process.exit(1);
}
const rules = checked.doc.rules;
console.log(`✔ 价目表合规：${rules.length} 条（schema ${checked.doc.schema}，单位 ${checked.doc.unit}）`);

// 表与运行时常量的一致性（表改了但没重新生成/加载 → 报红）
const same = DEFAULT_PRICING_RULES.length === rules.length
  && DEFAULT_PRICING_RULES.every((r, i) => r.model === rules[i].model);
if (!same) console.warn('⚠ 表与 DEFAULT_PRICING_RULES 不一致——确认 default-pricing.ts 读的就是这张表');

const arg = process.argv[2];
if (arg === '--check') process.exit(0);

const out = process.argv[3];
if (!out) {
  console.log('（未指定输出路径：只做了校验。用 --csv <out> 或 --json <out> 导出）');
  process.exit(0);
}

if (arg === '--csv') {
  const head = ['upstream', 'model', 'currency', 'inputPer1K', 'outputPer1K', 'cacheReadPer1K', 'cacheWritePer1K', 'reasoningPer1K', 'effectiveFrom'];
  const cell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [head.join(',')];
  for (const r of rules) lines.push(head.map(k => cell(r[k])).join(','));
  fs.writeFileSync(out, lines.join('\n') + '\n', 'utf8');
  console.log(`已导出 CSV（${rules.length} 行）→ ${out}`);
} else if (arg === '--json') {
  fs.writeFileSync(out, JSON.stringify({ ...checked.doc, exportedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }, null, 2) + '\n', 'utf8');
  console.log(`已导出模板副本（${rules.length} 条）→ ${out}`);
} else {
  console.error(`未知参数：${arg}`);
  process.exit(1);
}
