import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger, localDay } from '../src/core/ledger.ts';
import {
  ReportedPricing, TablePricing, PointsRulePricing, NonePricing,
  loadPricing, savePricing, findRule, evaluatePricing, applyPricingToRows,
  emptyPricingDoc, type PricingDoc, type PriceRule,
} from '../src/core/pricing.ts';
import { BUILTIN_SOURCES, discoverLocalSources, listSources, emptySourceDoc, saveSourceDoc, loadSourceDoc } from '../src/core/sources/registry.ts';
import { ingestCustomSources } from '../src/core/sources/custom.ts';
import { normalizeSoftware } from '../src/core/software.ts';
import { mergePricing, defaultPricingDoc } from '../src/core/default-pricing.ts';
import { defaultSettings, loadSettings, saveSettings } from '../src/core/settings.ts';
import { CANDIDATE_PATTERNS, discoverLocalSourcesDetailed } from '../src/core/sources/registry.ts';
import { validateTemplate, exportTemplate, previewImport } from '../src/core/pricing-template.ts';
import { ADAPTERS, workbuddyAdapter, claudeAdapter, codexAdapter, qoderUsageAdapter, cagentAdapter } from '../src/core/sources/adapters/index.ts';
import { marvisAdapter, lingmaAdapter, zcodeAdapter } from '../src/core/sources/adapters/sqlite-specs.ts';
import { makeSessionAdapter, CODEARTS_SPEC, QWEN_SPEC, MINIMAX_SPEC } from '../src/core/sources/adapters/session-specs.ts';
import { ensureColorSlots, sourceSlot, sourceColorVar, sourceBadge, intensityOpacity, intensityTextVar } from '../src/core/source-colors.ts';
import { readCursorState, writeCursorState, safeAdvanceOffset } from '../src/core/sources/adapters/state.ts';
import type { SourceAdapter } from '../src/core/sources/adapters/types.ts';

/**
 * P3-2 两段式（read → 入账 → 推进游标）的等价封装：保持旧断言口径不变，
 * 让测试继续检查「这一轮插了几条 / 幂等是否生效 / 游标是否推进」。
 */
async function collectRound(adapter: SourceAdapter, opts: { ledger: Ledger; stateFile?: string; env?: NodeJS.ProcessEnv; file?: string }) {
  const read = await adapter.read({ stateFile: opts.stateFile ?? path.join(os.tmpdir(), 'molens-test-state.json'), env: opts.env, file: opts.file });
  let inserted = 0;
  let duplicates = 0;
  if (read.events.length) {
    const written = await opts.ledger.insertEvents(read.events);
    inserted = written.inserted;
    duplicates = written.duplicates;
  }
  if (read.state && opts.stateFile) await writeCursorState(opts.stateFile, read.state);
  return { ok: read.ok, error: read.error, emitted: read.emitted, inserted, duplicates, rows: read.rows };
}

const now = () => new Date().toISOString();
const dayOf = (offset = 0) => localDay(new Date(Date.now() - offset * 86400_000).toISOString());

function fullEvent(overrides: Record<string, unknown> = {}) {
  return {
    software: 'mofang', model: 'hy4', upstream: 'tokenhub', source: 'bridge',
    tokensIn: 1000, tokensOut: 500, latencyMs: 120, ok: true,
    time: now(), category: null, schema_version: 1,
    httpStatus: 200, errorText: null, tokensCacheRead: 100, tokensCacheWrite: 50,
    tokensReasoning: 80, sessionId: 'sess-1', callsReported: 1,
    costAmount: 0.012, costCurrency: 'CNY', costBasis: 'reported',
    rawPayload: '{"extra":"keep"}',
    ...overrides,
  };
}

test('扩展列与 raw_payload 完整保留，老库 ALTER 迁移后新列全 NULL 不回填假值', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-reform-'));
  const file = path.join(dir, 'ledger.db');
  const ledger = await Ledger.open(file);
  ledger.setKeepRawPayload(true);   // 账本默认不留原始负载；这里专门测「保留时扩展列与原始行完整」
  await ledger.insertEvents([fullEvent() as never]);
  const row = ledger.events({ days: 7 })[0];
  assert.equal(row.http_status, 200);
  assert.equal(row.tokens_cache_read, 100);
  assert.equal(row.tokens_cache_write, 50);
  assert.equal(row.tokens_reasoning, 80);
  assert.equal(row.session_id, 'sess-1');
  assert.equal(row.calls_reported, 1);
  assert.equal(row.cost_amount, 0.012);
  assert.equal(row.cost_basis, 'reported');
  assert.equal(row.raw_payload, '{"extra":"keep"}');
  ledger.close();

  // 模拟老库：仅有原 11 列
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const old = new SQL.Database();
  old.run('CREATE TABLE events (id TEXT PRIMARY KEY, software TEXT NOT NULL, model TEXT NOT NULL, upstream TEXT NOT NULL, tokens_in INTEGER, tokens_out INTEGER, latency_ms INTEGER, ok INTEGER NOT NULL, category TEXT, time TEXT NOT NULL, source TEXT NOT NULL)');
  old.run('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)', ['old1', 'mofang', 'hy4', 'tokenhub', 10, 20, 30, 1, null, now(), 'mofang']);
  await fs.writeFile(file, Buffer.from(old.export()));
  old.close();

  const migrated = await Ledger.open(file);
  const oldRow = migrated.events({ days: 7 })[0];
  assert.equal(oldRow.tokens_in, 10, '老数据保留');
  assert.equal(oldRow.cost_amount, null, '老数据成本不回填假值');
  assert.equal(oldRow.raw_payload, null);
  assert.equal(migrated.summary(7).calls, 1);
  migrated.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('summary 支持 from/to 自然范围与 byDay 补零日，成本按 basis 如实统计', async () => {
  const ledger = await Ledger.open();
  const d0 = dayOf(0);
  await ledger.insertEvents([
    fullEvent({ time: `${d0}T10:00:00.000Z`, costAmount: 0.02, costBasis: 'reported' }) as never,
    fullEvent({ time: `${d0}T11:00:00.000Z`, costAmount: null, costBasis: null, ok: false, category: 'timeout', httpStatus: 429, errorText: 'rate limited' }) as never,
  ]);
  const s = ledger.summary({ from: d0, to: d0, fillDays: true });
  assert.equal(s.windowFrom, d0);
  assert.equal(s.windowTo, d0);
  assert.equal(s.calls, 2);
  assert.equal(s.byDay.length, 1);
  assert.equal(s.byDay[0].calls, 2);
  assert.equal(s.costTotal, 0.02, '只累计有值行，不猜数');
  assert.equal(s.missingCost, 1);
  assert.equal(s.costBasis.reported, 1);
  assert.equal(ledger.events({ from: d0, to: d0, status: 'failed' })[0].error_text, 'rate limited');
  ledger.close();
});

test('策略模式：reported 优先，TablePricing 按生效费率表计算，PointsRule 与 None 兜底', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-pricing-'));
  const rule: PriceRule = {
    upstream: 'tokenhub', model: 'hy4', currency: 'CNY',
    inputPer1K: 0.01, outputPer1K: 0.02, cacheReadPer1K: 0.001,
    effectiveFrom: '2020-01-01', pointsPer1K: 3,
  };
  const doc: PricingDoc = { version: 2, rules: [rule] };
  await savePricing(dir, doc);
  assert.equal((await loadPricing(dir)).version, 2);
  assert.equal((await loadPricing(dir)).rules.length, 1);
  assert.equal((await loadPricing(path.join(dir, 'missing'))).rules.length, 0, '坏/缺文件回落空规则');

  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ costAmount: 0.5, costBasis: 'reported' }) as never,
    fullEvent({ costAmount: null, costBasis: null, time: new Date(Date.now() - 1000).toISOString() }) as never,
  ]);
  const rows = ledger.events({ days: 7 });
  const found = findRule(doc, rows[1]);
  assert.equal(found?.model, 'hy4');
  assert.equal(evaluatePricing(rows[0], doc)?.basis, 'reported', '上游原值最高优先');
  assert.equal(evaluatePricing(rows[0], doc)?.amount, 0.5);
  const table = evaluatePricing(rows[1], doc, [new TablePricing(), new NonePricing()]);
  assert.equal(table?.basis, 'priced');
  assert.equal(table?.priceVersion, 'v2');
  // billableInput=850→0.0085 + cacheRead 100→0.0001 + cacheWrite 50→0.0005 + output 500→0.01
  // 未配置 reasoningPer1K ⇒ reasoning 已含在 tokens_out 内，不再额外加价（P1-2 去重）
  assert.equal(table?.amount, 0.0191);
  const points = evaluatePricing(rows[1], doc, [new PointsRulePricing(), new NonePricing()]);
  assert.equal(points?.basis, 'estimated');
  assert.equal(points?.amount, 4.5);
  assert.equal(evaluatePricing(rows[1], emptyPricingDoc(), [new ReportedPricing(), new TablePricing(), new NonePricing()]), null);
  const applied = applyPricingToRows(rows, doc);
  assert.equal(applied.priced, 1);
  assert.equal(applied.rows[0].cost_amount, 0.5, '不覆盖 reported');
  assert.equal(applied.rows[1].cost_basis, 'priced');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('credit 独立账本幂等且不污染 events 统计', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([fullEvent() as never]);
  const t1 = '2026-12-27T10:00:00.000Z';
  const a = await ledger.recordCreditSnapshot({ software: 'mofang', provider: 'TokenHub', balance: 1200, unit: 'points', source: 'manual', time: t1 });
  const b = await ledger.recordCreditSnapshot({ software: 'mofang', provider: 'TokenHub', balance: 1200, unit: 'points', source: 'manual', time: t1 });
  assert.equal(a.id, b.id, '同一时刻同一快照幂等');
  // 余额 1200 → 800 → 1200：第二次 1200 是新的观测（幂等键含时间），不能被当重复丢弃
  await ledger.recordCreditSnapshot({ software: 'mofang', provider: 'TokenHub', balance: 800, unit: 'points', source: 'manual', time: '2026-12-27T10:05:00.000Z' });
  const back = await ledger.recordCreditSnapshot({ software: 'mofang', provider: 'TokenHub', balance: 1200, unit: 'points', source: 'manual', time: '2026-12-27T10:10:00.000Z' });
  assert.notEqual(back.id, a.id, '余额回到历史值也算新快照');
  assert.equal(ledger.creditSnapshots()[0].balance, 1200, '最新余额为回到的 1200');
  assert.equal(ledger.creditSnapshots()[0].time, '2026-12-27T10:10:00.000Z', '最新快照时间是第二次 1200 的时刻');
  await ledger.recordCreditEvent({ software: 'mofang', provider: 'TokenHub', delta: -50, reason: 'consume', basis: 'estimated' });
  assert.equal(ledger.creditSnapshots().length, 1);
  assert.equal(ledger.creditEvents().length, 1);
  assert.equal(ledger.creditEvents()[0].delta, -50);
  assert.equal(ledger.summary(7).calls, 1, '积分账本不进 events 调用统计');
  assert.equal(ledger.health(24).burnRate24h.calls, 1, 'health 含 24h 消耗速率');
  ledger.close();
});

test('来源能力注册表与只读扫描：候选默认关闭，配置持久化', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-sources-'));
  assert.equal(BUILTIN_SOURCES.find(s => s.id === 'bridge')?.kind, 'inbound');
  assert.equal(BUILTIN_SOURCES.find(s => s.id === 'dsh')?.capabilities.includes('cost'), true);
  assert.equal(BUILTIN_SOURCES.find(s => s.id === 'workbuddy')?.enabled, false);
  const candidates = await discoverLocalSources();
  assert.ok(Array.isArray(candidates));
  const doc = emptySourceDoc();
  doc.enabledCandidates = ['cursor'];
  await saveSourceDoc(dir, doc);
  const loaded = await loadSourceDoc(dir);
  assert.deepEqual(loaded.enabledCandidates, ['cursor']);
  const listed = listSources(loaded, [
    { id: 'cursor', label: 'Cursor', path: '/tmp/.cursor' },
    { id: 'qoder', label: 'Qoder', path: '/tmp/.qoder' },
  ]);
  assert.equal(listed.find(s => s.id === 'cursor')?.enabled, true);
  assert.equal(listed.find(s => s.id === 'qoder')?.enabled, false, '未勾选候选默认关闭');
  assert.ok(candidates.length >= 0, '只读扫描返回候选列表');
  await fs.rm(dir, { recursive: true, force: true });
});

test('入库即定价：reported 原值保留，缺成本的行按事件时间算快照；之后改价 / 撤表都不影响已入库成本', async () => {
  const ledger = await Ledger.open();
  const doc: PricingDoc = {
    version: 3,
    rules: [{ upstream: 'tokenhub', model: 'hy4', currency: 'CNY', inputPer1K: 0.01, outputPer1K: 0.02, effectiveFrom: '2020-01-01' }],
  };
  ledger.setPricing(doc);
  await ledger.insertEvents([
    fullEvent({ costAmount: 0.5, costBasis: 'reported' }) as never,
    fullEvent({ costAmount: null, costBasis: null, time: new Date(Date.now() - 1000).toISOString() }) as never,
  ]);
  const s = ledger.summary(7);
  assert.equal(s.costTotal, 0.5 + 0.02, 'reported 原值 + 按表算出的 priced（未配 reasoningPer1K 不重复计推理，合计 0.02）');
  assert.equal(s.costBasis.priced, 1);
  assert.equal(s.costBasis.reported, 1);
  const pricedRow = ledger.events({ days: 7 }).find(r => r.cost_basis === 'priced');
  assert.equal(pricedRow?.cost_price_version, 'v3', '价目版本已落库');
  assert.ok(pricedRow?.cost_rule_id, '命中规则身份已落库');
  assert.ok(pricedRow?.cost_priced_at, '定价时刻已落库');
  assert.equal(ledger.events({ days: 7 }).find(r => r.cost_basis === 'reported')?.cost_amount, 0.5, 'reported 不被覆盖');
  assert.equal(ledger.health(24).burnRate24h.cost, 0.5 + 0.02, '24h 消耗速率读落库成本');
  // 改价：只影响之后入库的事件（已入库成本不漂移）
  ledger.setPricing({ version: 4, rules: [{ upstream: 'tokenhub', model: 'hy4', currency: 'CNY', inputPer1K: 1, outputPer1K: 2, effectiveFrom: '2020-01-01' }] });
  assert.equal(ledger.summary(7).costTotal, 0.5 + 0.02, '改价后历史成本不漂移');
  ledger.setPricing(null);
  assert.equal(ledger.summary(7).costTotal, 0.5 + 0.02, '撤销费率表后历史成本保持');
  ledger.close();
});

test('L4 自定义来源：JSONL 字节游标 + 完整行 + 坏行 + 幂等复采，JSON 字段映射', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-custom-'));
  const jsonl = path.join(dir, 'a.jsonl');
  const json = path.join(dir, 'b.json');
  const line = (tokensIn = 100) => JSON.stringify({ model: 'hy4', upstream: 'tokenhub', software: 'cursor', source: 'cursor', time: now(), tokensIn, tokensOut: 50, ok: true }) + '\n';
  await fs.writeFile(jsonl, line(100) + 'not-json\n' + line(120) + '{"model":"half');
  await fs.writeFile(json, JSON.stringify([{ m: 'glm', u: 'tokenhub', t: now(), i: 200, o: 100, ok: true }]));
  const cfg = [
    { id: 'cur-jsonl', label: 'Cursor JSONL', format: 'jsonl' as const, path: jsonl, granularity: 'single' as const, enabled: true },
    { id: 'cur-json', label: 'Cursor JSON', format: 'json' as const, path: json, granularity: 'single' as const, enabled: true,
      mapping: { model: 'm', upstream: 'u', time: 't', tokensIn: 'i', tokensOut: 'o' } },
  ];
  const ledger = await Ledger.open();
  ledger.setKeepRawPayload(true);   // 账本默认不留原始负载；这里专门测「保留时完整行入库」
  const r1 = await ingestCustomSources({ dataDir: dir, ledger, configs: cfg });
  assert.equal(r1.inserted, 3, 'JSONL 2 完整行 + JSON 1 条');
  assert.equal(r1.badLines, 1, '坏行跳过，尾行等待');
  assert.equal(r1.errors.length, 0);
  const r2 = await ingestCustomSources({ dataDir: dir, ledger, configs: cfg });
  assert.equal(r2.inserted, 0, '复采幂等不重复计数');
  assert.equal(ledger.summary(7).calls, 3);
  assert.equal(ledger.events({ days: 7 }).find(e => e.model === 'glm')?.tokens_in, 200, '字段映射生效');
  assert.equal(ledger.events({ days: 7 }).find(e => e.model === 'hy4' && e.tokens_in === 100)?.raw_payload?.includes('"tokensIn":100'), true, '原始负载保留');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.1：software 归一化把 UA 映射为可读接出方', () => {
  assert.equal(normalizeSoftware('mofang', 'mofang', 'mofang'), '墨坊 MoForge');
  assert.equal(normalizeSoftware('dsh', 'deepseek-official', 'dsh'), 'DSH');
  assert.equal(normalizeSoftware('WorkBuddy/5.11.3 WorkBuddy/5.11.3 CLI/2.176.0', 'opencode', 'bridge'), 'WorkBuddy');
  assert.equal(normalizeSoftware('undici', 'atomcode', 'bridge'), 'AtomCode 客户端');
  assert.equal(normalizeSoftware('curl/8.22.0', 'opencode', 'bridge'), 'curl 脚本');
  assert.equal(normalizeSoftware('node', 'opencode', 'bridge'), 'OpenCode 客户端');
  assert.equal(normalizeSoftware('deepseek-harness/0.2.2-rc.5', 'deepseek-official', 'bridge'), 'DeepSeek Harness');
  assert.equal(normalizeSoftware('Trae-CN/3.3.0', 'atomcode', 'bridge'), 'TRAE CN');
  assert.equal(normalizeSoftware('Doubao/1.2', 'volcengine', 'bridge'), '豆包');
  assert.equal(normalizeSoftware('Lingma/4.0', 'alibaba', 'bridge'), '灵码 Lingma');
  assert.equal(normalizeSoftware('GeminiCLI/0.5', 'google', 'bridge'), 'Gemini CLI');
  assert.equal(normalizeSoftware('QoderWork/2.0', 'qoder', 'bridge'), 'QoderWork');
  assert.equal(normalizeSoftware('unknown', '', ''), '未知客户端');
});

test('v1.1：内置默认价目可配置，用户规则优先，missing 模式不套默认（改历史走重算）', async () => {
  const doc = defaultPricingDoc();
  assert.ok(doc.rules.length >= 10, '内置默认价目覆盖常见模型');
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ model: 'opencode/hy4-flash-free', upstream: 'opencode', costAmount: null, costBasis: null }) as never,
    fullEvent({ model: 'glm5.3-flash', upstream: 'atomcode', costAmount: null, costBasis: null, time: new Date(Date.now() - 1000).toISOString() }) as never,
  ]);
  assert.equal(ledger.summary(7).costTotal, 0, '未注入费率表时入库 ⇒ 未定价（缺价目）');
  ledger.setPricing(mergePricing({ version: 1, rules: [] }, 'builtin'));
  let r = await ledger.recalcPricing({ days: 7 });
  assert.equal(r.changed, 2, '两条未定价的老行补上成本快照');
  let s = ledger.summary(7);
  assert.equal(s.costTotal, 0.005, '免费档 0 + 默认价目补足 glm5.3-flash（0.002/0.006；未配 reasoningPer1K 不重复计推理）');
  const userRule: PriceRule = { upstream: 'atomcode', model: 'glm5.3-flash', currency: 'CNY', inputPer1K: 0.1, outputPer1K: 0.2 };
  ledger.setPricing(mergePricing({ version: 2, rules: [userRule] }, 'builtin'));
  assert.equal(ledger.summary(7).costTotal, 0.005, '改价后不重算 ⇒ 历史成本不变');
  r = await ledger.recalcPricing({ days: 7 });
  assert.equal(r.changed, 1, '重算只更新命中用户规则的那条');
  s = ledger.summary(7);
  assert.ok(s.costTotal > 0.1, '用户自定义规则覆盖内置默认价目');
  ledger.setPricing(mergePricing({ version: 2, rules: [userRule] }, 'missing'));
  await ledger.recalcPricing({ days: 7 });
  s = ledger.summary(7);
  assert.equal(s.missingCost, 1, 'missing 模式不套内置免费档规则 → 该条记为缺价目');
  assert.equal(s.costTotal, 0.2, '仅用户规则生效（0.1/0.2 含缓存；未配推理单价不重复计推理）');
  // 预览只算不写
  const preview = ledger.previewPricingRecalc({ days: 7 });
  assert.equal(preview.changed, 0, '规则未变时重算幂等（无需再写）');
  ledger.close();
});

test('v1.1：设置新增默认价目模式与来源布局，35+ 预置 agent 扫描', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-v11-'));
  assert.equal(defaultSettings().retentionDays, 180);
  assert.equal(defaultSettings().defaultPricingMode, 'builtin');
  assert.equal(defaultSettings().sourceNavLayout, 'left');
  assert.equal(defaultSettings().priceUnit, 'per1K');
  assert.equal(defaultSettings().timePrecision, 'day');
  assert.equal(defaultSettings().ingestIntervalSec, 30);
  assert.equal(defaultSettings().showLatency, true);
  await saveSettings(dir, { ...defaultSettings(), retentionDays: 90, defaultPricingMode: 'missing', sourceNavLayout: 'top', priceUnit: 'per1M', timePrecision: 'minute', ingestIntervalSec: 60, showLatency: false });
  const loaded = await loadSettings(dir);
  assert.equal(loaded.defaultPricingMode, 'missing');
  assert.equal(loaded.sourceNavLayout, 'top');
  assert.equal(loaded.priceUnit, 'per1M');
  assert.equal(loaded.timePrecision, 'minute');
  assert.equal(loaded.ingestIntervalSec, 60);
  assert.equal(loaded.showLatency, false);
  assert.ok(CANDIDATE_PATTERNS.length >= 35, `预置 agent 清单 ${CANDIDATE_PATTERNS.length} 条`);
  const detailed = await discoverLocalSourcesDetailed([dir]);
  assert.ok(Array.isArray(detailed));
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.2：费率模板 v1 严格校验、导出与导入差异预览', async () => {
  const raw = await fs.readFile('G:/15_mofamily/docs/molens/design/molens-pricing-template-v1.json', 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  const ok = validateTemplate(parsed);
  assert.equal(ok.ok, true, '默认模板合规');
  if (!ok.ok) return;
  // 默认模板现在是**墨镜自己的完整默认价目表**（src/core/pricing/defaults-table.json 的分发副本）
  assert.ok(ok.doc.rules.length >= 272, `默认模板应覆盖完整默认价目（≥272 条），实际 ${ok.doc.rules.length}`);
  const exported = exportTemplate(ok.doc.rules, 'user');
  assert.equal(exported.schema, 'molens-pricing/v1');
  assert.equal(exported.unit, 'per1K');
  assert.equal(validateTemplate({ ...parsed, schema: 'other/v2' }).ok, false, 'E_SCHEMA 拒绝');
  assert.equal(validateTemplate({ ...parsed, unit: 'per1M' }).ok, false, 'E_UNIT 拒绝 per1M');
  assert.equal(validateTemplate({ ...parsed, rules: [{ ...ok.doc.rules[0], inputPer1K: -1 }] }).ok, false, 'E_FIELD 拒绝负数');
  assert.equal(validateTemplate({ ...parsed, rules: [{ ...ok.doc.rules[0], effectiveFrom: '2026-13-45' }] }).ok, false, 'E_DATE 拒绝非法日期');
  assert.equal(validateTemplate({ ...parsed, rules: [ok.doc.rules[0], ok.doc.rules[0]] }).ok, false, 'E_DUPLICATE 拒绝重复');
  const current = ok.doc.rules.slice(0, 2).map(r => ({ ...r })) as PriceRule[];
  const incoming = ok.doc.rules.slice(1, 4).map(r => ({ ...r })) as PriceRule[];
  const skip = previewImport(current, incoming, 'skip');
  assert.equal(skip.added, 2);
  assert.equal(skip.skipped, 1);
  const overwrite = previewImport(current, incoming, 'overwrite');
  assert.equal(overwrite.overwritten, 1);
  assert.equal(overwrite.added, 2);
});

test('v1.2：缓存三价与缓存命中率统计', async () => {
  const ledger = await Ledger.open();
  const doc: PricingDoc = {
    version: 1,
    rules: [{ upstream: 'tokenhub', model: 'hy4', currency: 'CNY', inputPer1K: 0.01, outputPer1K: 0.02,
      cacheReadPer1K: 0.001, cacheWritePer1K: 0.005, reasoningPer1K: 0.1 }],
  };
  ledger.setPricing(doc);
  await ledger.insertEvents([fullEvent({ tokensCacheRead: 300, tokensCacheWrite: 100, costAmount: null, costBasis: null }) as never]);
  const s = ledger.summary(7);
  assert.equal(s.cacheTokens, 400);
  // bridge 按「输入已含缓存」口径（OpenAI 系）：含缓存输入 = max(tokensIn, 缓存) = 1000 ⇒ 命中率 = 400/1000
  assert.equal(s.inputWithCache, 1000);
  assert.equal(s.cacheHitRate, 400 / 1000, '缓存命中率 = cacheTokens / 含缓存输入（按来源缓存口径）');
  const priced = ledger.events({ days: 7 })[0];
  assert.equal(priced.cost_basis, 'priced');
  // billableInput=1000-300-100=600→0.006 + cacheRead 300→0.0003 + cacheWrite 100→0.0005
  // + output 500→0.01 + reasoning 80→0.008
  assert.equal(priced.cost_amount, 0.0248);
  ledger.close();
});

test('v1.2：时间范围支持到时分（ISO 局部时间）', async () => {
  const ledger = await Ledger.open();
  const day = dayOf(0);
  await ledger.insertEvents([
    fullEvent({ time: `${day}T09:00:00.000Z` }) as never,
    fullEvent({ time: `${day}T15:00:00.000Z`, tokensIn: 999 }) as never,
  ]);
  assert.equal(ledger.events({ from: `${day}T10:00`, to: `${day}T20:00` }).length, 1, '仅命中 15:00 的事件');
  assert.equal(ledger.summary({ from: `${day}T10:00`, to: `${day}T20:00` }).calls, 1);
  ledger.close();
});

test('v1.3：days=0 表示全量（不钳成 1 天）', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ time: `${dayOf(0)}T09:00:00.000Z` }) as never,
    fullEvent({ time: `${dayOf(200)}T09:00:00.000Z`, tokensIn: 999 }) as never,
  ]);
  assert.equal(ledger.events({ days: 0 }).length, 2, 'days=0 不限时间，包含 200 天前事件');
  assert.equal(ledger.summary({ days: 0 }).calls, 2);
  assert.equal(ledger.events({ days: 7 }).length, 1);
  ledger.close();
});

test('v1.3：WorkBuddy 会话 jsonl rawUsage 精确统计 + 幂等', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-wb-'));
  const proj = path.join(dir, '.workbuddy', 'projects', 'p1');
  await fs.mkdir(proj, { recursive: true });
  await fs.writeFile(path.join(proj, 's1.jsonl'), JSON.stringify({
    id: 'wb-1', timestamp: Date.now(), sessionId: 's1',
    providerData: { model: 'hy4flash-free', rawUsage: {
      prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 0,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 50 },
    } },
  }) + '\n');
  const ledger = await Ledger.open();
  const stateFile = path.join(dir, 'workbuddy-state.json');
  const r1 = await collectRound(workbuddyAdapter, { ledger, stateFile, env: { WORKBUDDY_DATA_DIR: dir } });
  assert.equal(r1.inserted, 1, '精确 rawUsage 入账');
  const row = ledger.events({ days: 7 })[0];
  assert.equal(row.tokens_in, 1000);
  assert.equal(row.tokens_out, 200);
  assert.equal(row.tokens_cache_read, 100);
  assert.equal(row.tokens_reasoning, 50);
  assert.equal(row.session_id, 's1');
  assert.equal(row.model, 'hy4flash-free');
  const r2 = await collectRound(workbuddyAdapter, { ledger, stateFile, env: { WORKBUDDY_DATA_DIR: dir } });
  assert.equal(r2.inserted, 0, '字节游标 + dedupeKey 幂等');

  // 旧版协议（version 1）游标已推进但解析失败：升级后必须自动失效并重采历史
  const raw = await fs.readFile(path.join(proj, 's1.jsonl'), 'utf8');
  const bytes = Buffer.byteLength(raw, 'utf8');
  await fs.writeFile(stateFile, JSON.stringify({ version: 1, files: { [path.join(proj, 's1.jsonl')]: bytes } }));
  const r3 = await collectRound(workbuddyAdapter, { ledger, stateFile, env: { WORKBUDDY_DATA_DIR: dir } });
  assert.equal(r3.inserted, 0, '旧游标失效重采，但靠 dedupeKey 不重复计数');
  assert.equal(r3.emitted, 1, '历史行被重新解析出来');
  const savedState = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { version: number };
  assert.equal(savedState.version, 2, 'state 升级到 version 2');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.2：Claude Code 适配器（会话 jsonl usage 四字段 + 幂等复采）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-claude-'));
  const projects = path.join(dir, 'projects', 'G--test');
  await fs.mkdir(projects, { recursive: true });
  const jsonl = path.join(projects, 'sess.jsonl');
  const line = JSON.stringify({
    type: 'assistant', uuid: 'u-1', timestamp: now(), sessionId: 'cs-1',
    message: { model: 'claude-sonnet-4', usage: { input_tokens: 1000, output_tokens: 200,
      cache_read_input_tokens: 400, cache_creation_input_tokens: 100 } },
  });
  await fs.writeFile(jsonl, `${line}\n`, 'utf8');
  await fs.writeFile(path.join(projects, 'sessions-index.json'), JSON.stringify({
    version: 1, entries: [{ sessionId: 'cs-1', fullPath: jsonl }],
  }), 'utf8');
  const ledger = await Ledger.open();
  const stateFile = path.join(dir, 'claude-state.json');
  const r1 = await collectRound(claudeAdapter, { ledger, stateFile, env: { CLAUDE_DATA_DIR: dir } });
  assert.equal(r1.inserted, 1);
  const row = ledger.events({ days: 7 })[0];
  assert.equal(row.tokens_cache_read, 400);
  assert.equal(row.tokens_cache_write, 100);
  assert.equal(row.session_id, 'cs-1');
  assert.equal(row.source, 'claude');
  const r2 = await collectRound(claudeAdapter, { ledger, stateFile, env: { CLAUDE_DATA_DIR: dir } });
  assert.equal(r2.inserted, 0, '游标+dedupeKey 幂等');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.2：22 款专用适配器全部注册，Codex 精确 usage 含缓存与推理', async () => {
  // 2026-12-28：商汤小浣熊从「WPS 灵犀 / 小浣熊」拆出来独立成一款 ⇒ 15 → 16 款；
  // 同日再增 Pi / iFlow / TeleAgent ⇒ 19 款；2026-12-29 增 Trae ⇒ 20 款；
  // 2026-12-30 千问桌面客户端独立成 qianwen（与千问 CLI=qwen 拆分）⇒ 21 款；同日增华为 DevEco Code CLI ⇒ 22 款。
  assert.equal(ADAPTERS.length, 22, '22 款默认只读适配器注册（qoder 国际版 + qoder-cn 国内版；2026-12-28 增商汤小浣熊/Pi/iFlow/TeleAgent；2026-12-29 增 Trae；2026-12-30 增千问客户端 qianwen 与华为 DevEco Code deveco）');
  assert.deepEqual(ADAPTERS.slice(0, 5).map(a => a.id), ['workbuddy', 'claude', 'codex', 'atomcode', 'qoder']);
  assert.ok(ADAPTERS.some(a => a.id === 'xiaohuanxiong'), '商汤小浣熊独立注册');
  assert.ok(ADAPTERS.some(a => a.id === 'teleagent'), 'TeleAgent 注册');
  assert.ok(ADAPTERS.some(a => a.id === 'trae'), 'Trae 注册');
  assert.ok(ADAPTERS.some(a => a.id === 'qianwen'), '千问客户端独立注册（与千问 CLI qwen 拆分）');
  assert.ok(ADAPTERS.some(a => a.id === 'deveco'), '华为 DevEco Code 注册');
  assert.ok(!ADAPTERS.some(a => a.id === 'xiaohuanxiong' && a.label.includes('WPS')), '小浣熊与 WPS 灵犀不再合并成一款');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-codex-'));
  const sessions = path.join(dir, 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const jsonl = path.join(sessions, 'rollout.jsonl');
  const line = JSON.stringify({
    timestamp: now(), type: 'event_msg',
    payload: { session_id: 'cx-1', turn_id: 3, response_id: 'r-3', model: 'gpt-5',
      usage: { input_tokens: 1000, output_tokens: 200, cached_input_tokens: 300,
        cache_write_input_tokens: 100, reasoning_output_tokens: 50 } },
  });
  await fs.writeFile(jsonl, `${line}\n`, 'utf8');
  const ledger = await Ledger.open();
  const r1 = await collectRound(codexAdapter, { ledger, stateFile: path.join(dir, 'codex-state.json'), env: { CODEX_DATA_DIR: dir } });
  assert.equal(r1.inserted, 1);
  const row = ledger.events({ days: 7 })[0];
  assert.equal(row.tokens_in, 1000);
  assert.equal(row.tokens_out, 200);
  assert.equal(row.tokens_cache_read, 300);
  assert.equal(row.tokens_cache_write, 100);
  assert.equal(row.tokens_reasoning, 50);
  assert.equal(row.session_id, 'cx-1');
  const r2 = await collectRound(codexAdapter, { ledger, stateFile: path.join(dir, 'codex-state.json'), env: { CODEX_DATA_DIR: dir } });
  assert.equal(r2.inserted, 0, '游标+dedupeKey 幂等');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

// AtomCode 适配器已切换为精确 usage（.events / .meta + .jsonl），用例见 tests/atomcode.test.ts。

test('v1.3：CodeArts / 千问 / MiniMax 通用会话引擎字段映射', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-sess-'));
  const ca = path.join(dir, '.codearts', 'kernel', 'sessions', 's1');
  const qw = path.join(dir, '.qwen', 'projects', 'p1');
  const mm = path.join(dir, '.minimax', 'v2', 'sessions');
  await fs.mkdir(ca, { recursive: true });
  await fs.mkdir(qw, { recursive: true });
  await fs.mkdir(mm, { recursive: true });
  await fs.writeFile(path.join(ca, 'history.jsonl'), JSON.stringify({
    id: 'ca-1', timestamp: now(), role: 'assistant', model_ref: { model_id: 'glm-5.3-flash' },
    token_usage: { prompt_tokens: 1000, completion_tokens: 200, reasoning_tokens: 50, cached_tokens: 100 },
  }) + '\n');
  await fs.writeFile(path.join(qw, 'chat.jsonl'), JSON.stringify({
    uuid: 'q-1', timestamp: now(), sessionId: 'qs-1',
    message: { model: 'qwen-flash', usage: { input_token_count: 800, output_token_count: 120,
      cached_content_token_count: 50, thoughts_token_count: 20, duration_ms: 500 } },
  }) + '\n');
  await fs.writeFile(path.join(mm, 'messages.jsonl'), JSON.stringify({
    message_id: 'm-1', turn_id: 'mt-1',
    message: { model: 'MiniMax-M3.1-Flash', timestamp: Date.now(), responseId: 'mr-1',
      usage: { input: 900, output: 150, cacheRead: 300, cacheWrite: 0 } },
  }) + '\n');
  const ledger = await Ledger.open();
  const a1 = await collectRound(makeSessionAdapter(CODEARTS_SPEC), { ledger, stateFile: path.join(dir, 'ca.json'), env: { HOME: dir } });
  const a2 = await collectRound(makeSessionAdapter(QWEN_SPEC), { ledger, stateFile: path.join(dir, 'qw.json'), env: { HOME: dir } });
  const a3 = await collectRound(makeSessionAdapter(MINIMAX_SPEC), { ledger, stateFile: path.join(dir, 'mm.json'), env: { HOME: dir } });
  assert.equal(a1.inserted, 1);
  assert.equal(a2.inserted, 1);
  assert.equal(a3.inserted, 1);
  const rows = ledger.events({ days: 7 });
  const caRow = rows.find(r => r.source === 'codearts');
  assert.equal(caRow?.tokens_in, 1000);
  assert.equal(caRow?.tokens_reasoning, 50);
  assert.equal(caRow?.tokens_cache_read, 100);
  const qwRow = rows.find(r => r.source === 'qwen');
  assert.equal(qwRow?.tokens_in, 800);
  assert.equal(qwRow?.latency_ms, 500);
  const mmRow = rows.find(r => r.source === 'minimax');
  assert.equal(mmRow?.tokens_cache_read, 300);
  const a1b = await collectRound(makeSessionAdapter(CODEARTS_SPEC), { ledger, stateFile: path.join(dir, 'ca.json'), env: { HOME: dir } });
  assert.equal(a1b.inserted, 0, '游标+dedupeKey 幂等');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.3：cagent 会话汇总适配器', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-sqlite-'));
  const cgFile = path.join(dir, 'session.db');
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const db2 = new SQL.Database();
  db2.run('CREATE TABLE sessions (id TEXT, created_at TEXT, input_tokens INTEGER, output_tokens INTEGER, cost REAL)');
  db2.run('INSERT INTO sessions VALUES (?,?,?,?,?)', ['c-1', now(), 1500, 250, 0.005]);
  await fs.writeFile(cgFile, Buffer.from(db2.export()));
  db2.close();
  const ledger = await Ledger.open();
  const c1 = await collectRound(cagentAdapter, { ledger, env: { CAGENT_DATA_DIR: dir }, file: cgFile });
  assert.equal(c1.inserted, 1);
  const cgRow = ledger.events({ days: 7 }).find(r => r.source === 'cagent');
  assert.equal(cgRow?.tokens_out, 250);
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.4：自定义来源可选适配器模板解析真实协议', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-custom-tpl-'));
  const file = path.join(dir, 'myagent.jsonl');
  await fs.writeFile(file, JSON.stringify({
    message_id: 'cm-1', turn_id: 'ct-1',
    message: { model: 'MiniMax-M3.1-Flash', timestamp: Date.now(), responseId: 'cr-1',
      usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 0 } },
  }) + '\n');
  const ledger = await Ledger.open();
  const r = await ingestCustomSources({
    dataDir: dir, ledger,
    configs: [{ id: 'custom-myagent', label: 'MyAgent', path: file, format: 'jsonl',
      adapterId: 'minimax', granularity: 'single', enabled: true }],
  });
  assert.equal(r.inserted, 1, '选 MiniMax 适配器模板后可解析自定义路径');
  const row = ledger.events({ days: 7 })[0];
  assert.equal(row.source, 'custom-myagent');
  assert.equal(row.tokens_in, 500);
  assert.equal(row.tokens_cache_read, 200);

  const jsonFile = path.join(dir, 'myagent.json');
  await fs.writeFile(jsonFile, JSON.stringify([{
    message_id: 'cj-1', turn_id: 'ct-2',
    message: { model: 'MiniMax-M3.1-Flash', timestamp: Date.now(), responseId: 'cr-2',
      usage: { input: 300, output: 60, cacheRead: 0, cacheWrite: 0 } },
  }]), 'utf8');
  const r2 = await ingestCustomSources({
    dataDir: dir, ledger,
    configs: [{ id: 'custom-json', label: 'MyAgent JSON', path: jsonFile, format: 'json',
      adapterId: 'minimax', granularity: 'single', enabled: true }],
  });
  assert.equal(r2.inserted, 1, 'JSON 格式同样支持适配器模板');
  const jsonRow = ledger.events({ days: 7 }).find(e => e.source === 'custom-json');
  assert.equal(jsonRow?.tokens_in, 300);

  const onlyOne = await ingestCustomSources({
    dataDir: dir, ledger,
    configs: [{ id: 'custom-myagent', label: 'MyAgent', path: file, format: 'jsonl',
      adapterId: 'minimax', granularity: 'single', enabled: true }],
  });
  assert.equal(onlyOne.inserted, 0, '只采指定来源时其余来源不被重复消费');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v1.5：单采只保留自己的修剪语义——pruneMissingCursors=false 不删其他自定义来源的游标', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-custom-cursor-'));
  const fileA = path.join(dir, 'a.jsonl');
  const fileB = path.join(dir, 'b.jsonl');
  const line = (model: string) => JSON.stringify({ model, upstream: 'u', software: 's', source: 's',
    time: new Date().toISOString(), tokensIn: 10, tokensOut: 5, ok: true }) + '\n';
  await fs.writeFile(fileA, line('m-a'), 'utf8');
  await fs.writeFile(fileB, line('m-b'), 'utf8');
  const cfg = (id: string, p: string) => ({ id, label: id, path: p, format: 'jsonl' as const, granularity: 'single' as const, enabled: true });
  const ledger = await Ledger.open();
  try {
    const both = await ingestCustomSources({ dataDir: dir, ledger, configs: [cfg('custom-a', fileA), cfg('custom-b', fileB)] });
    assert.equal(both.inserted, 2);
    const cursorFile = path.join(dir, 'custom-state.json');
    const before = JSON.parse(await fs.readFile(cursorFile, 'utf8')) as { files: Record<string, number> };
    assert.ok(Object.keys(before.files).length === 2, '两来源游标都已落盘');

    // 单采 A（与主进程 ingest-source 同参）：不得清掉 B 的游标
    await ingestCustomSources({ dataDir: dir, ledger, configs: [cfg('custom-a', fileA)], pruneMissingCursors: false });
    const after = JSON.parse(await fs.readFile(cursorFile, 'utf8')) as { files: Record<string, number> };
    assert.deepEqual(Object.keys(after.files).sort(), Object.keys(before.files).sort(), 'B 的游标必须保留');

    // 默认修剪（全量采集路径）：可清理已删除来源的游标
    await ingestCustomSources({ dataDir: dir, ledger, configs: [cfg('custom-a', fileA)] });
    const pruned = JSON.parse(await fs.readFile(cursorFile, 'utf8')) as { files: Record<string, number> };
    assert.equal(Object.keys(pruned.files).length, 1, '全量采集时清掉不在配置里的旧游标');
  } finally {
    ledger.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v2.1：byDay.bySource 多来源同日聚合', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ source: 'workbuddy', software: 'workbuddy', tokensIn: 1000, tokensOut: 100 }) as never,
    fullEvent({ source: 'codearts', software: 'codearts', tokensIn: 200, tokensOut: 50 }) as never,
  ]);
  const s = ledger.summary({ days: 7, breakdownBySource: true });
  const today = s.byDay.find(d => d.calls === 2);
  assert.ok(today, '同日两条事件聚合成一个 byDay');
  assert.equal(today?.bySource?.length, 2);
  const wb = today?.bySource?.find(x => x.key === 'workbuddy');
  assert.equal(wb?.tokensIn, 1000);
  assert.equal(wb?.tokensOut, 100);
  const plain = ledger.summary({ days: 7 });
  assert.equal(plain.byDay.find(d => d.calls === 2)?.bySource, undefined, '不开开关不增开销');
  ledger.close();
});

test('v2.1：固定席位颜色注册表稳定不重排 + 4 档强度', () => {
  const first = ensureColorSlots(['workbuddy', 'codearts', 'minimax'], {});
  assert.equal(first.workbuddy, 1);
  assert.equal(first.codearts, 2);
  assert.equal(first.minimax, 3);
  const later = ensureColorSlots(['codearts', 'workbuddy', 'newagent', 'qwen'], first);
  assert.equal(later.workbuddy, 1, '重排后 WorkBuddy 仍为槽 1');
  assert.equal(later.codearts, 2, '重排后 CodeArts 仍为槽 2');
  assert.equal(later.newagent, 4, '新来源按空闲槽分配');
  assert.equal(sourceSlot('unknown', later), 9, '超出 8 槽归其他');
  assert.equal(sourceColorVar('workbuddy', later), '#2E7D6B', '默认个性色优先于历史自动数字槽位');
  assert.equal(sourceColorVar('unknown', later), 'var(--viz-series-9)', '未适配来源仍走槽位兜底');
  assert.equal(sourceBadge('workbuddy'), 'W');
  assert.equal(intensityOpacity(10, 10), 1);
  assert.equal(intensityOpacity(6, 10), 0.85);
  assert.equal(intensityOpacity(4, 10), 0.7);
  assert.equal(intensityOpacity(1, 10), 0.5);
  assert.equal(intensityTextVar(1), 'var(--card-foreground)');
  assert.equal(intensityTextVar(0.5), 'var(--foreground)');
});

test('v2.6：ZCode model_usage 精确统计与幂等', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-zcode-'));
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE model_usage (id TEXT, session_id TEXT, model_id TEXT, status TEXT, started_at INTEGER, first_token_at INTEGER, completed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, raw_usage_json TEXT)');
  db.run('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', ['u1', 's1', 'GLM-5.3', 'completed', Date.now(), Date.now(), Date.now(), 33501, 561, 0, 22080, 0, '{}']);
  await fs.mkdir(path.join(dir, '.zcode', 'cli', 'db'), { recursive: true });
  await fs.writeFile(path.join(dir, '.zcode', 'cli', 'db', 'db.sqlite'), Buffer.from(db.export()));
  db.close();
  const ledger = await Ledger.open();
  const r1 = await collectRound(zcodeAdapter, { ledger, env: { HOME: dir } });
  assert.equal(r1.inserted, 1);
  const row = ledger.events({ days: 7 }).find(e => e.source === 'zcode');
  assert.equal(row?.tokens_in, 33501);
  assert.equal(row?.tokens_out, 561);
  assert.equal(row?.tokens_cache_read, 22080);
  assert.equal(row?.model, 'GLM-5.3');
  const r2 = await collectRound(zcodeAdapter, { ledger, env: { HOME: dir } });
  assert.equal(r2.inserted, 0, 'dedupeKey 幂等');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v2.4：purgeSource 剔除第三方汇总表历史且不影响真实来源', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ source: 'gcswitch', dedupeKey: 'purge-test-gc' }) as never,
    fullEvent({ source: 'workbuddy', dedupeKey: 'purge-test-wb' }) as never,
  ]);
  assert.equal(ledger.summary({ days: 0 }).calls, 2);
  assert.equal(await ledger.purgeSource('gcswitch'), 1);
  assert.equal(ledger.summary({ days: 0 }).calls, 1);
  assert.equal(ledger.summary({ days: 0 }).bySource[0]?.key, 'workbuddy');
  ledger.close();
});

test('v2.6：purgeLegacyZcode 清空旧口径供 model_usage 全量重采', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    fullEvent({ source: 'zcode', software: 'zcode' }) as never,
    fullEvent({ source: 'workbuddy', software: 'workbuddy' }) as never,
  ]);
  assert.equal(await ledger.purgeLegacyZcode(), 1);
  assert.equal(ledger.summary({ days: 0, source: 'zcode' }).calls, 0);
  assert.equal(ledger.summary({ days: 0, source: 'workbuddy' }).calls, 1);
  ledger.close();
});

test('v2.2：统一游标 state 守卫与保守推进（防全适配器游标污染）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-state-guard-'));
  const sf = path.join(dir, 'state.json');
  await fs.writeFile(sf, JSON.stringify({ version: 1, files: { a: 999 } }));
  const old = await readCursorState(sf);
  assert.equal(old.version, 2);
  assert.equal(old.files.a, undefined, '旧 version 1 游标失效');
  await fs.writeFile(sf, '{bad-json');
  assert.deepEqual((await readCursorState(sf)).files, {}, '坏 state 安全重采');
  await writeCursorState(sf, { version: 2, files: { a: 42 } });
  assert.equal((await readCursorState(sf)).files.a, 42);
  assert.equal(safeAdvanceOffset(0, 100, 3, 0), 0, '疑似协议不匹配且零产出不推进游标');
  assert.equal(safeAdvanceOffset(0, 100, 0, 0), 101, '无非 JSON 可疑行可推进');
  assert.equal(safeAdvanceOffset(0, 100, 3, 1), 101, '有产出时正常推进');

  // 真实引擎验证：旧 version 1 state 指向文件末尾时，新守卫仍重采历史
  const root = path.join(dir, '.codearts', 'kernel', 'sessions', 'p1');
  await fs.mkdir(root, { recursive: true });
  const jsonl = path.join(root, 'history.jsonl');
  const raw = JSON.stringify({ id: 'ca-guard', timestamp: now(), role: 'assistant',
    model_ref: { model_id: 'glm-5.3-flash' },
    token_usage: { prompt_tokens: 700, completion_tokens: 90 } }) + '\n';
  await fs.writeFile(jsonl, raw);
  await fs.writeFile(path.join(dir, 'codearts-state.json'),
    JSON.stringify({ version: 1, files: { [jsonl]: Buffer.byteLength(raw) } }));
  const ledger = await Ledger.open();
  const r = await collectRound(makeSessionAdapter(CODEARTS_SPEC), { ledger, stateFile: path.join(dir, 'codearts-state.json'), env: { HOME: dir } });
  assert.equal(r.inserted, 1, '旧游标失效后历史行被重采');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v2.3：Marvis llm_token_usage 与灵码 Lingma 精确 token_info 适配器', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-ml-'));
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const marvisDb = new SQL.Database();
  marvisDb.run('CREATE TABLE llm_token_usage (id INTEGER, usage_date TEXT, conversation_id TEXT, response_id TEXT, model_id TEXT, input_tokens INTEGER, output_tokens INTEGER, thinking_tokens INTEGER, cached_tokens INTEGER, total_tokens INTEGER, created_at TEXT, metadata TEXT)');
  marvisDb.run('INSERT INTO llm_token_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [1, '2026-12-26', 'c1', 'r1', 'hy3', 300, 50, 10, 200, 350, now(), '{}']);
  await fs.mkdir(path.join(dir, '.marvis', 'database'), { recursive: true });
  await fs.writeFile(path.join(dir, '.marvis', 'database', 'data.db'), Buffer.from(marvisDb.export()));
  marvisDb.close();
  const lingmaDb = new SQL.Database();
  lingmaDb.run('CREATE TABLE chat_message (id TEXT, session_id TEXT, token_info TEXT, model_info TEXT, gmt_create INTEGER)');
  lingmaDb.run('INSERT INTO chat_message VALUES (?,?,?,?,?)', ['m1', 's1',
    JSON.stringify({ prompt_tokens: 1000, completion_tokens: 50, cached_tokens: 400 }),
    JSON.stringify({ model_key: 'qwen3-coder-plus' }), Date.now()]);
  await fs.mkdir(path.join(dir, '.lingma', 'cache', 'db'), { recursive: true });
  await fs.writeFile(path.join(dir, '.lingma', 'cache', 'db', 'local.db'), Buffer.from(lingmaDb.export()));
  lingmaDb.close();

  const ledger = await Ledger.open();
  const m = await collectRound(marvisAdapter, { ledger, env: { HOME: dir } });
  assert.equal(m.inserted, 1, 'llm_token_usage 精确入账');
  const mRow = ledger.events({ days: 7 }).find(e => e.source === 'marvis');
  assert.equal(mRow?.tokens_in, 300);
  assert.equal(mRow?.tokens_out, 50);
  assert.equal(mRow?.tokens_cache_read, 200);
  const l = await collectRound(lingmaAdapter, { ledger, env: { HOME: dir } });
  assert.equal(l.inserted, 1);
  const lRow = ledger.events({ days: 7 }).find(e => e.source === 'lingma');
  assert.equal(lRow?.tokens_in, 1000);
  assert.equal(lRow?.tokens_out, 50);
  assert.equal(lRow?.tokens_cache_read, 400);
  assert.equal(lRow?.model, 'qwen3-coder-plus');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v2.7：Qoder chat_message.token_info 精确用量与幂等', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-qoder-'));
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE chat_message (id TEXT, session_id TEXT, token_info TEXT, model_info TEXT, gmt_create INTEGER)');
  db.run('INSERT INTO chat_message VALUES (?,?,?,?,?)', ['q1', 's1',
    JSON.stringify({ prompt_tokens: 11670, completion_tokens: 115, cached_tokens: 11008 }),
    JSON.stringify({ model_key: 'qoder-auto' }), Date.now()]);
  await fs.mkdir(path.join(dir, '.qoder', 'shared_client', 'cache', 'db'), { recursive: true });
  await fs.writeFile(path.join(dir, '.qoder', 'shared_client', 'cache', 'db', 'local.db'), Buffer.from(db.export()));
  db.close();
  const ledger = await Ledger.open();
  const r1 = await collectRound(qoderUsageAdapter, { ledger, env: { HOME: dir } });
  assert.equal(r1.inserted, 1);
  const row = ledger.events({ days: 7 }).find(e => e.source === 'qoder');
  assert.equal(row?.tokens_in, 11670);
  assert.equal(row?.tokens_out, 115);
  assert.equal(row?.tokens_cache_read, 11008);
  assert.equal((await collectRound(qoderUsageAdapter, { ledger, env: { HOME: dir } })).inserted, 0, '幂等');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v2.8：跨机器路径解析支持 MOLENS_HOME / MOLENS_APPDATA 覆盖', async () => {
  const { homeOf, appDataOf } = await import('../src/core/sources/env-paths.ts');
  const fakeHome = path.join(os.tmpdir(), 'other-laptop-user');
  assert.equal(homeOf({ MOLENS_HOME: fakeHome }), fakeHome);
  assert.equal(appDataOf({ MOLENS_HOME: fakeHome, MOLENS_APPDATA: path.join(fakeHome, 'Roaming') }),
    path.join(fakeHome, 'Roaming'));
  assert.equal(appDataOf({ MOLENS_HOME: fakeHome }), path.join(fakeHome, 'AppData', 'Roaming'));
  // Windows 下 USERPROFILE 优先于 Git Bash 的 HOME，避免指错用户目录
  if (process.platform === 'win32') {
    assert.equal(homeOf({ USERPROFILE: fakeHome, HOME: '/c/Users/wrong' }), fakeHome);
  }
  // 以覆盖后的 HOME 定位适配器文件，不依赖本机用户目录
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-portable-'));
  await fs.mkdir(path.join(dir, '.zcode', 'cli', 'db'), { recursive: true });
  const { default: initSqlJs } = await import('sql.js');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run('CREATE TABLE model_usage (id TEXT, session_id TEXT, model_id TEXT, status TEXT, started_at INTEGER, first_token_at INTEGER, completed_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, raw_usage_json TEXT)');
  db.run('INSERT INTO model_usage VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', ['p1', 's1', 'GLM-5.4', 'completed', Date.now(), Date.now(), Date.now(), 500, 20, 0, 100, 0, '{}']);
  await fs.writeFile(path.join(dir, '.zcode', 'cli', 'db', 'db.sqlite'), Buffer.from(db.export()));
  db.close();
  const env = { MOLENS_HOME: dir };
  assert.equal(await zcodeAdapter.locate(env), path.join(dir, '.zcode', 'cli', 'db', 'db.sqlite'));
  const ledger = await Ledger.open();
  const r = await collectRound(zcodeAdapter, { ledger, env });
  assert.equal(r.inserted, 1, '换机覆盖 HOME 后正常采集');
  ledger.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('v2.9：自定义 hex 颜色与固定槽位共存', async () => {
  const { sourceColorVar, resolveColorHex, ensureColorSlots } = await import('../src/core/source-colors.ts');
  const slots = { workbuddy: 1, chatbox: 3, 'custom-123': '#12AB34' };
  assert.equal(sourceColorVar('workbuddy', slots), '#2E7D6B', '默认个性色优先于历史槽位');
  assert.equal(sourceColorVar('chatbox', slots), 'var(--viz-series-3)', '未适配来源保留数字槽位');
  assert.equal(sourceColorVar('custom-123', slots), '#12AB34');
  assert.equal(resolveColorHex('custom-123', slots), '#12AB34');
  assert.equal(resolveColorHex('workbuddy', slots, false), '#2E7D6B');
  assert.equal(resolveColorHex('workbuddy', slots, true), '#2E7D6B', '默认个性色深浅主题一致');
  assert.equal(resolveColorHex('chatbox', slots, true), '#F0947A', '数字槽位按深色主题解析');
  assert.equal(ensureColorSlots(['codearts', 'custom-123'], slots).codearts, 2, '自定义 hex 不占固定槽位');
  assert.equal(ensureColorSlots(['codearts', 'custom-123'], slots)['custom-123'], '#12AB34', 'ensureColorSlots 保留自定义 hex 不被抹回槽位');
});
