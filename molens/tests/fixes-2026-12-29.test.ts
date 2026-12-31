// 2026-12-29 全面审查 15 项修复（P1-1 ~ P2-15）回归测试。
// 每项至少一个可证伪的断言；不便直接导入的渲染层逻辑已抽到 core 纯函数覆盖。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import type { EventRow } from '../src/core/ledger-types.ts';
import {
  evaluatePricing, TablePricing, NonePricing, savePricing, loadPricing,
  type PriceRule, type PricingDoc,
} from '../src/core/pricing.ts';
import { ruleDupKey, findDuplicateRuleIndex } from '../src/core/rule-key.ts';
import { mergePricing } from '../src/core/default-pricing.ts';
import { commitPricingDoc } from '../src/main/pricing-state.ts';
import {
  rangeStartISO, rangeEndISO, normalizeLocalRange, dayStartISO, dayEndISO,
  formatLocalMonthDayTime, shouldFollowQuery, FOLLOW_QUERY_THROTTLE_MS,
} from '../src/core/ledger-time.ts';
import { readSqliteWithWal } from '../src/core/sources/adapters/wal-merge.ts';
import { ingestDsh } from '../src/core/sources/dsh.ts';
import { lingxiAdapter, lingxiEventFromRow } from '../src/core/sources/adapters/lingxi.ts';
import { SerialQueue } from '../src/core/ingest-queue.ts';
import { explicitTransferFile } from '../src/core/transfer-file.ts';
import { createRequestGuard } from '../src/core/request-seq.ts';
import { sourceSearchText } from '../src/core/source-search.ts';

let evSeq = 0;
function ev(overrides: Record<string, unknown> = {}) {
  evSeq++;
  return {
    software: 'atomcode', model: 'm', upstream: 'atomcode', source: 'bridge',
    tokensIn: 10, tokensOut: 5, latencyMs: 100, ok: true, category: null,
    time: new Date(Date.UTC(2026, 11, 1, 0, 0, evSeq)).toISOString(), schema_version: 1,
    ...overrides,
  };
}

// ── P1-1 费率保存后主进程状态同步 ─────────────────────────────────────
test('P1-1 费率保存/导入后同步主进程状态：随后 settings-save 不会回滚到旧费率', () => {
  let mainPricing: PricingDoc = { version: 1, rules: [] };
  let ledgerPricing: PricingDoc = mergePricing(mainPricing, 'builtin');
  const target = {
    setPricing: (doc: PricingDoc) => { mainPricing = doc; },
    getDefaultPricingMode: () => 'builtin' as const,
    setLedgerPricing: (doc: PricingDoc) => { ledgerPricing = doc; },
  };
  const saved: PricingDoc = {
    version: 2,
    rules: [{ upstream: 'tokenhub', model: 'hy4', currency: 'CNY', inputPer1K: 0.5, outputPer1K: 1 }],
  };
  commitPricingDoc(target, saved);
  assert.equal(mainPricing.version, 2, '主进程持有的 pricing 已更新');
  assert.equal(ledgerPricing.rules.find(r => r.upstream === 'tokenhub' && r.model === 'hy4')?.inputPer1K, 0.5);
  // 模拟主进程 molens:settings-save：用当前 pricing 重设账本计价器
  ledgerPricing = mergePricing(mainPricing, 'builtin');
  assert.equal(
    ledgerPricing.rules.find(r => r.upstream === 'tokenhub' && r.model === 'hy4')?.inputPer1K,
    0.5,
    '保存任意设置后新费率没有被旧缓存回滚',
  );
  const missingTarget = {
    setPricing: (doc: PricingDoc) => { mainPricing = doc; },
    getDefaultPricingMode: () => 'missing' as const,
    setLedgerPricing: (doc: PricingDoc) => { ledgerPricing = doc; },
  };
  commitPricingDoc(missingTarget, saved);
  assert.equal(ledgerPricing.rules.length, 1, 'missing 模式只保留用户规则');
});

// ── P1-2 推理 token 去重计价 ─────────────────────────────────────────
test('P1-2 推理 token 去重计价：未配置 reasoningPer1K 不再按输出单价重复加价', () => {
  const row = {
    software: 'workbuddy', model: 'm', upstream: 'u', source: 'workbuddy',
    tokens_in: 0, tokens_out: 1000, tokens_cache_read: null, tokens_cache_write: null,
    tokens_reasoning: 800, cost_amount: null, cost_currency: null, cost_basis: null,
  } as unknown as EventRow;
  const baseRule: PriceRule = { upstream: 'u', model: 'm', currency: 'CNY', inputPer1K: 1, outputPer1K: 2 };
  const chain = [new TablePricing(), new NonePricing()];
  const noReasoning = evaluatePricing(row, { version: 1, rules: [baseRule] }, chain)?.amount;
  assert.equal(noReasoning, 2, 'tokens_out 已含 reasoning ⇒ 只按输出 1000 计 2');
  const withReasoning = evaluatePricing(row, { version: 1, rules: [{ ...baseRule, reasoningPer1K: 3 }] }, chain)?.amount;
  assert.equal(withReasoning, 4.4, '显式配置 reasoningPer1K 才单独计：2 + 0.8*3');
  const zeroReasoning = evaluatePricing(row, { version: 1, rules: [{ ...baseRule, reasoningPer1K: 0 }] }, chain)?.amount;
  assert.equal(zeroReasoning, 2, '显式 0 = 推理免费，不额外加价');
});

// ── P1-3 带时区时间范围 ──────────────────────────────────────────────
test('P1-3 带 Z / ±HH:mm 的时间范围按对应时区解析并保留末位包含语义', () => {
  assert.equal(rangeStartISO('2026-12-29T00:00:00.000Z'), '2026-12-29T00:00:00.000Z', 'Z 不被当成本地时间');
  assert.equal(rangeEndISO('2026-12-29T00:00:00.000Z'), '2026-12-29T00:00:00.000Z', '带毫秒精确比较');
  assert.equal(rangeStartISO('2026-12-29T10:45+08:00'), '2026-12-29T02:45:00.000Z');
  assert.equal(rangeEndISO('2026-12-29T10:45+08:00'), '2026-12-29T02:45:59.999Z', '到分包含该分末位');
  assert.equal(rangeEndISO('2026-12-29T10:45:03+08:00'), '2026-12-29T02:45:03.999Z', '到秒包含该秒末位');
  assert.equal(rangeEndISO('2026-12-29T10:45:03.250Z'), '2026-12-29T10:45:03.250Z');
});

// ── P1-4 WAL 合并丢弃未提交帧 ────────────────────────────────────────
function makeWal(pageSize: number, frames: Array<{ pageNo: number; commitSize: number; byte: number }>): Buffer {
  const sum = (buf: Buffer, s1 = 0, s2 = 0): [number, number] => {
    for (let i = 0; i + 8 <= buf.length; i += 8) {
      const w1 = buf.readUInt32LE(i);
      const w2 = buf.readUInt32LE(i + 4);
      s1 = (s1 + w1 + s2) >>> 0;
      s2 = (s2 + w2 + s1) >>> 0;
    }
    return [s1, s2];
  };
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x377f0682, 0); // 小端校验和 magic（与 wal-merge.ts 读取一致）
  header.writeUInt32BE(pageSize, 8);
  header.writeUInt32BE(1, 16);
  header.writeUInt32BE(2, 20);
  const [h1, h2] = sum(header.subarray(0, 24));
  header.writeUInt32BE(h1, 24);
  header.writeUInt32BE(h2, 28);
  let prev: [number, number] = [h1, h2];
  const chunks: Buffer[] = [header];
  for (const fr of frames) {
    const fh = Buffer.alloc(24);
    fh.writeUInt32BE(fr.pageNo, 0);
    fh.writeUInt32BE(fr.commitSize, 4);
    fh.writeUInt32BE(1, 8);
    fh.writeUInt32BE(2, 12);
    const page = Buffer.alloc(pageSize, fr.byte);
    const [c1, c2] = sum(Buffer.concat([fh.subarray(0, 8), page]), prev[0], prev[1]);
    fh.writeUInt32BE(c1, 16);
    fh.writeUInt32BE(c2, 20);
    prev = [c1, c2];
    chunks.push(fh, page);
  }
  return Buffer.concat(chunks);
}

test('P1-4 WAL 合并：尾部未提交帧不覆盖已提交页', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p14-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pageSize = 512;
  const dbFile = path.join(dir, 'x.db');
  await fs.writeFile(dbFile, Buffer.alloc(pageSize * 2, 0xaa));
  // 事务 1：提交页 1 = 0xBB；随后尾部未提交帧写页 1 = 0xCC
  await fs.writeFile(dbFile + '-wal', makeWal(pageSize, [
    { pageNo: 1, commitSize: 1, byte: 0xbb },
    { pageNo: 1, commitSize: 0, byte: 0xcc },
  ]));
  const merged = await readSqliteWithWal(dbFile);
  assert.ok(merged);
  assert.equal(merged.length, pageSize, '按提交页数 1 收尾');
  assert.equal(merged[0], 0xbb, '保留已提交页，尾部未提交帧被丢弃');
  assert.equal(merged.includes(0xcc), false, '未提交帧内容不得出现');

  // 提交页 2 = 0xDD 后，尾部未提交帧写页 1 = 0xCC：页 1 应保持主文件原值 0xAA
  await fs.writeFile(dbFile + '-wal', makeWal(pageSize, [
    { pageNo: 2, commitSize: 2, byte: 0xdd },
    { pageNo: 1, commitSize: 0, byte: 0xcc },
  ]));
  const merged2 = await readSqliteWithWal(dbFile);
  assert.ok(merged2);
  assert.equal(merged2.length, pageSize * 2);
  assert.equal(merged2[0], 0xaa, '未提交帧不得覆盖已提交事务之外的页');
  assert.equal(merged2[pageSize], 0xdd, '已提交事务写入页 2');
});

// ── P1-5 采集历史日期筛选 + 本地时间展示 ────────────────────────────
test('P1-5 采集历史：本地自然日归一化为 ISO 边界（含当天），展示用本地时间', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p15-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  t.after(async () => { ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const mk = (id: string, startedAt: string) => ({
    id, startedAt, finishedAt: startedAt, durationMs: 1, triggerType: 'auto' as const, triggerSource: null,
    ok: true, error: null, sourceCount: 1, inserted: 0, duplicates: 0, badLines: 0, failed: 0,
    ledgerTotal: 0, sources: [],
  });
  const late = new Date(2026, 11, 29, 23, 30, 0).toISOString();
  const nextEarly = new Date(2026, 11, 30, 0, 30, 0).toISOString();
  await ledger.recordIngestRun(mk('late', late));
  await ledger.recordIngestRun(mk('next', nextEarly));

  const { from, to } = normalizeLocalRange('2026-12-29', '2026-12-29');
  assert.equal(from, dayStartISO('2026-12-29'));
  assert.equal(to, dayEndISO('2026-12-29'));
  const res = ledger.ingestRuns({ from, to });
  assert.equal(res.total, 1);
  assert.equal(res.rows[0].id, 'late', '本地当天 23:30 的记录被包含');
  assert.equal(ledger.ingestRuns({ from: '2026-12-29', to: '2026-12-29' }).total, 0, '旧文本比较口径会漏掉当天');

  assert.equal(formatLocalMonthDayTime(late), '12-29 23:30', '列表展示按本地时间而不是 UTC 切片');
});

// ── P1-6 pricing-init 全量聚合 ───────────────────────────────────────
test('P1-6 pricing-init 聚合扫全表：超过 1000 条事件时早期老模型仍被统计', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p16-'));
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  t.after(async () => { ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const base = Date.UTC(2026, 11, 29, 0, 0, 0);
  const events = [];
  for (let i = 0; i < 1100; i++) {
    events.push(ev({ model: 'new-model', time: new Date(base + i * 1000).toISOString(), tokensIn: 10, tokensOut: 5, costAmount: 0.1 }));
  }
  events.push(ev({ model: 'old-model', time: new Date(base - 86_400_000).toISOString(), tokensIn: 100, tokensOut: 20, costAmount: 1 }));
  await ledger.insertEvents(events as never);
  assert.equal(ledger.events({ days: 0, limit: 1000 }).some(r => r.model === 'old-model'), false, '旧口径最近 1000 条看不到老模型');
  const agg = ledger.pricingInitSummary();
  const old = agg.find(r => r.model === 'old-model');
  assert.ok(old, '全量聚合必须包含早期老模型');
  assert.equal(old?.calls, 1);
  assert.equal(old?.tokens, 120);
  assert.equal(old?.cost, 1);
  const newest = agg.find(r => r.model === 'new-model');
  assert.equal(newest?.calls, 1100);
  assert.equal(newest?.tokens, 16500);
  assert.equal(Math.round((newest?.cost ?? 0) * 10) / 10, 110);
});

// ── P1-7 编辑费率规则保留元数据 + 判重键 ─────────────────────────────
test('P1-7 费率规则判重键含 software/生效期，保存往返保留元数据', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p17-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const meta = { upstream: 'tokenhub', model: 'hy4', software: 'mofang', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31' };
  assert.notEqual(ruleDupKey(meta), ruleDupKey({ ...meta, effectiveFrom: '2026-06-01' }), '不同生效期不是同一键');
  assert.notEqual(ruleDupKey(meta), ruleDupKey({ ...meta, software: 'dsh' }), '不同 software 不是同一键');
  const rules: PriceRule[] = [
    { ...meta, currency: 'CNY', inputPer1K: 1, outputPer1K: 2 },
    { ...meta, effectiveFrom: '2026-06-01', currency: 'CNY', inputPer1K: 3, outputPer1K: 4 },
  ];
  assert.equal(findDuplicateRuleIndex(rules, { ...rules[0], effectiveFrom: '2026-09-01' }), -1, '同渠道+模型但生效期不同不算重复');
  assert.equal(findDuplicateRuleIndex(rules, { ...meta, currency: 'CNY', inputPer1K: 1, outputPer1K: 2 }), 0, '同键命中');
  assert.equal(findDuplicateRuleIndex(rules, rules[0], 0), -1, '编辑自身不与自身判重');
  await savePricing(dir, { version: 2, rules });
  const loaded = await loadPricing(dir);
  assert.equal(loaded.rules[0].software, 'mofang', 'software 元数据保存往返不丢');
  assert.equal(loaded.rules[0].effectiveFrom, '2026-01-01');
  assert.equal(loaded.rules[0].effectiveTo, '2026-12-31');
});

// ── P2-8 灵犀大整数 id 精度 ──────────────────────────────────────────
test('P2-8 灵犀 18 位大整数 id 不丢精度：stableKey/dedupeKey 保留原始 id', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p28-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fileDir = path.join(dir, 'WPS 灵犀', 'app-server-data', 'state', 'accounts', 'acc-1', 'sessions', 's1');
  await fs.mkdir(fileDir, { recursive: true });
  const line = '{"id":776729114689145136,"session_id":"12136392227750120","type":"component.end","content":{"full_content":{"usage_available":true,"usage":{"input_tokens":100,"output_tokens":20}}},"create_time":1794645851871}';
  await fs.writeFile(path.join(fileDir, 'rollout.jsonl'), line + '\n', 'utf8');
  assert.equal(String((JSON.parse(line) as { id: number }).id), '776729114689145100', '前提：JSON.parse 会舍入 18 位 id');
  const env = { ...process.env, MOLENS_APPDATA: dir };
  const res = await lingxiAdapter.read({ stateFile: path.join(dir, 'lingxi-state.json'), env });
  assert.equal(res.emitted, 1);
  assert.equal(res.events[0].stableKey, 'lingxi:776729114689145136', '稳定行键保留原始 id');
  assert.equal(res.events[0].dedupeKey, 'lingxi:776729114689145136');
  const direct = lingxiEventFromRow(JSON.parse(line) as Record<string, unknown>, { rawId: '776729114689145136' });
  assert.equal(direct?.stableKey, 'lingxi:776729114689145136', '函数支持 rawId 覆盖');
});

// ── P2-9 单采与全量采集串行化 ───────────────────────────────────────
test('P2-9 SerialQueue：全量与单采共用队列严格串行，失败不阻塞后续任务', async () => {
  const queue = new SerialQueue();
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = queue.run(async () => { log.push('a-start'); await gate; log.push('a-end'); return 1; });
  const second = queue.run(async () => { log.push('b-start'); return 2; });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(log, ['a-start'], '前一个任务未结束，后一个不得开始');
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(log, ['a-start', 'a-end', 'b-start']);
  await assert.rejects(queue.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await queue.run(async () => 'ok'), 'ok', '失败任务不阻塞队列后续任务');
});

// ── P2-10 跟随当前时间查询节流 ──────────────────────────────────────
test('P2-10 跟随当前时间：显示每秒更新，但查询按节流间隔触发', () => {
  assert.equal(FOLLOW_QUERY_THROTTLE_MS, 5_000);
  assert.equal(shouldFollowQuery(1_000, 0, false), false);
  assert.equal(shouldFollowQuery(5_000, 0, false), true);
  assert.equal(shouldFollowQuery(9_999, 5_000, false), false);
  assert.equal(shouldFollowQuery(10_000, 5_000, false), true);
  assert.equal(shouldFollowQuery(10_000, 5_000, true), false, '上一轮未结束时跳过');
});

// ── P2-11 导出/导入 file 策略 + CSP ─────────────────────────────────
test('P2-11 导出/导入仅自检环境变量允许 renderer 传 file；renderer 带 CSP', async () => {
  assert.equal(explicitTransferFile({ file: 'C:/evil.jsonl' }, false), '', '生产环境忽略 renderer 传入路径');
  assert.equal(explicitTransferFile({ file: 'C:/test.jsonl' }, true), 'C:/test.jsonl', '自检环境变量允许脚本化');
  assert.equal(explicitTransferFile({ file: '' }, true), '');
  assert.equal(explicitTransferFile({ file: 123 }, true), '');
  assert.equal(explicitTransferFile(null, true), '');
  const html = await fs.readFile(path.resolve('src/renderer/index.html'), 'utf8');
  assert.ok(html.includes('Content-Security-Policy'), 'index.html 需带 CSP meta');
  assert.ok(html.includes("default-src 'self'"), 'CSP 默认只允许本地资源');
});

// ── P2-12 DSH 负差额高水位 ──────────────────────────────────────────
test('P2-12 DSH 负差额后回升不重复计量：100→90→100→110 只记首次 + 真正新高', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p212-'));
  const dshDir = path.join(dir, 'dsh-home', 'dsh-usage');
  await fs.mkdir(dshDir, { recursive: true });
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  t.after(async () => { ledger.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const ledgerFile = path.join(dshDir, 'usage-ledger.json');
  const write = (input: number, output: number) => fs.writeFile(ledgerFile, JSON.stringify({
    version: 1,
    days: {
      '2026-09-13': {
        'deepseek-official': {
          'deepseek-v4-flash': {
            inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0,
            reasoningTokens: 0, calls: 1, cost: 0,
          },
        },
      },
    },
  }), 'utf8');
  await write(100, 50);
  assert.equal((await ingestDsh({ dataDir: dir, ledger, ledgerFile })).inserted, 1);
  await write(90, 40);
  assert.equal((await ingestDsh({ dataDir: dir, ledger, ledgerFile })).emitted, 0, '负差额不造事件');
  await write(100, 50);
  assert.equal((await ingestDsh({ dataDir: dir, ledger, ledgerFile })).emitted, 0, '回升到原值不得重复计');
  await write(110, 55);
  const last = await ingestDsh({ dataDir: dir, ledger, ledgerFile });
  assert.equal(last.emitted, 1, '真正超过历史高点才记差额');
  const events = ledger.events({ days: 0, limit: 100 });
  assert.equal(events.reduce((s, e) => s + (e.tokens_in ?? 0), 0), 110, '总量 = 初始 100 + 新高 10');
  assert.ok(events.some(e => e.tokens_in === 10 && e.tokens_out === 5), '新高差额事件 Δ10/Δ5');
  const state = JSON.parse(await fs.readFile(path.join(dir, 'dsh-state.json'), 'utf8')) as { rows: Record<string, { i: number }> };
  assert.equal(state.rows['2026-09-13::deepseek-official::deepseek-v4-flash'].i, 110);
});

// ── P2-13 延迟落盘引用计数 ──────────────────────────────────────────
test('P2-13 延迟落盘引用计数：先结束的层不提前落盘，最后一层释放才写盘', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-p213-'));
  const file = path.join(dir, 'ledger.db');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ledger = await Ledger.open(file);
  let persists = 0;
  const orig = ledger.persist.bind(ledger);
  ledger.persist = async () => { persists++; await orig(); };
  ledger.setPersistDeferred(true);
  ledger.setPersistDeferred(true);
  await ledger.insertEvents([ev({ tokensIn: 1 }) as never]);
  assert.equal(persists, 0);
  await ledger.releasePersistDeferred();
  assert.equal(persists, 0, '还剩一层延迟 → 不落盘');
  await ledger.insertEvents([ev({ tokensIn: 2 }) as never]);
  await ledger.releasePersistDeferred();
  assert.equal(persists, 1, '最后一层释放才落盘一次');

  ledger.setPersistDeferred(true);
  ledger.setPersistDeferred(true);
  ledger.setPersistDeferred(false);
  await ledger.insertEvents([ev({ tokensIn: 3 }) as never]);
  assert.equal(persists, 1, 'setPersistDeferred(false) 只释放一层，不强制归零');
  await ledger.releasePersistDeferred();
  assert.equal(persists, 2);
  ledger.close();
  const reopened = await Ledger.open(file);
  assert.equal(reopened.events({ days: 0, limit: 10 }).length, 3, '释放后数据已落盘');
  reopened.close();
});

// ── P2-14 采集历史请求竞态 ──────────────────────────────────────────
test('P2-14 请求序号守卫：只接受最后一次发起请求的响应', () => {
  const guard = createRequestGuard();
  const first = guard.begin();
  const second = guard.begin();
  assert.equal(guard.isLatest(first), false, '先发后到的旧响应应丢弃');
  assert.equal(guard.isLatest(second), true);
  const third = guard.begin();
  assert.equal(guard.isLatest(second), false, '新请求发起后旧请求立即过期');
  assert.equal(guard.isLatest(third), true);
});

// ── P2-15 来源搜索不包含状态标签 ────────────────────────────────────
test('P2-15 来源搜索串只含稳定字段，不随采集状态变化', () => {
  const text = sourceSearchText({
    id: 'workbuddy', label: 'WorkBuddy', note: '桌面端 Agent', startupCommand: 'workbuddy',
    paths: ['C:\\Users\\jz\\.workbuddy'], status: '已采集',
  } as never);
  assert.ok(text.includes('workbuddy'));
  assert.ok(text.includes('桌面端 agent'));
  assert.equal(text.includes('已采集'), false, '状态标签不得参与搜索');
  assert.ok(sourceSearchText({ id: 'custom-1', label: 'X' }).includes('自定义'));
  assert.ok(sourceSearchText({ id: 'workbuddy', label: 'WorkBuddy', paths: ['a'] }, ['D:\\detail\\path']).includes('d:\\detail\\path'), '详情路径优先');
});
