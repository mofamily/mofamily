// DSH 用量源适配器测试（V17）：新键入账（历史回填）/ 当日差额增量 / 幂等 / 坏文件降级。
// fixture 用真实 ledger.json 形状（days.<date>.<provider>.<model> 聚合）——测试路径=生产路径。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { ingestDsh, locateDshDir, readDshUsage, dshRowToEvent } from '../src/core/sources/dsh.ts';

type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; calls: number };

function dayDoc(usage: Record<string, Record<string, Usage>>): { version: number; days: Record<string, typeof usage> } {
  return { version: 1, days: usage };
}

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-dsh-'));
  const dshDir = path.join(dir, 'dsh-home', 'dsh-usage');
  await fs.mkdir(dshDir, { recursive: true });
  const ledgerFile = path.join(dshDir, 'usage-ledger.json');
  const ledger = await Ledger.open(path.join(dir, 'ledger.db'));
  return {
    dir,
    ledger,
    ledgerFile,
    writeLedger: async (doc: unknown) => { await fs.writeFile(ledgerFile, JSON.stringify(doc), 'utf8'); },
    cleanup: async () => {
      ledger.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

test('DSH 目录解析：环境变量覆盖优先，缺省 ~/.dsh', () => {
  assert.equal(locateDshDir({ DSH_DATA_DIR: 'G:\\dsh-data' }), 'G:\\dsh-data');
  assert.equal(locateDshDir({}, 'C:\\Users\\jz'), path.join('C:\\Users\\jz', '.dsh'));
});

test('readDshUsage：真实形状解析 + 坏文件/缺文件静默空', async () => {
  const f = await fixture();
  try {
    await f.writeLedger(dayDoc({
      '2026-09-13': {
        'deepseek-official': {
          'deepseek-v4-flash': { inputTokens: 3736, outputTokens: 18196, cacheReadTokens: 7405056, cacheWriteTokens: 0, reasoningTokens: 11362, calls: 14, cost: 0.224621 },
        },
      },
    }));
    const rows = await readDshUsage(f.ledgerFile);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].date, '2026-09-13');
    assert.equal(rows[0].provider, 'deepseek-official');
    assert.equal(rows[0].model, 'deepseek-v4-flash');
    assert.equal(rows[0].calls, 14);
    assert.deepEqual(await readDshUsage(path.join(f.dir, 'nope.json')), [], '缺文件静默空');
    await fs.writeFile(path.join(f.dir, 'bad.json'), '这不是 JSON');
    assert.deepEqual(await readDshUsage(path.join(f.dir, 'bad.json')), [], '坏 JSON 静默空');
  } finally {
    await f.cleanup();
  }
});

test('dshRowToEvent：增量映射——tokensOut 只含 output，缓存/推理走独立字段', () => {
  const event = dshRowToEvent({
    date: '2026-09-13', provider: 'deepseek-official', model: 'deepseek-v4-flash',
    inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 40, reasoningTokens: 50, calls: 3,
  }, { in: 100, out: 200, cr: 300, cw: 40, rs: 50, cost: 1.5 }, 'transition-1');
  assert.equal(event.software, 'dsh');
  assert.equal(event.upstream, 'deepseek-official');
  assert.equal(event.tokensIn, 100);
  assert.equal(event.tokensOut, 200, '只含 output——reasoning 由定价公式单独计价，不能并进 tokensOut');
  assert.equal(event.tokensCacheRead, 300);
  assert.equal(event.tokensCacheWrite, 40);
  assert.equal(event.tokensReasoning, 50);
  assert.equal(event.costAmount, 1.5);
  assert.equal(event.costBasis, 'reported');
  assert.equal(event.dedupeKey, 'transition-1');
  assert.equal(event.ok, true);
  assert.equal(event.latencyMs, null);
  assert.ok(event.time.startsWith('2026-09-13'), '事件时间落在聚合日');
});

test('ingestDsh：首轮全量入账（历史回填）→ 二轮幂等 → 当日增量差额 → 新日期新事件', async () => {
  const f = await fixture();
  try {
    const u: Usage = { inputTokens: 3736, outputTokens: 18196, cacheReadTokens: 7405056, cacheWriteTokens: 0, reasoningTokens: 11362, calls: 14 };
    await f.writeLedger(dayDoc({
      '2026-09-12': { 'deepseek-official': { 'deepseek-v4-flash': u } },
      '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': u } },
    }));

    const first = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(first.ok, true);
    assert.equal(first.rows, 2);
    assert.equal(first.inserted, 2, '历史回填：两天各一条日聚合事件');

    const second = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(second.emitted, 0, '无变化零事件（幂等）');
    assert.equal(second.inserted, 0);

    // 当日持续写入：同日 tokens/calls 变大 → 差额入账
    await f.writeLedger(dayDoc({
      '2026-09-12': { 'deepseek-official': { 'deepseek-v4-flash': u } },
      '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, inputTokens: u.inputTokens + 500, calls: u.calls + 2 } } },
    }));
    const third = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(third.emitted, 1, '只有变化的一天出事件');
    assert.equal(third.inserted, 1);
    const all = f.ledger.events({ days: 0, limit: 100 });
    const delta = all.find(e => e.time.startsWith('2026-09-13') && e.tokens_in === 500);
    assert.ok(delta, '差额事件 tokens_in=Δ500');
    assert.ok(all.filter(e => e.time.startsWith('2026-09-13')).length === 2, '13 日两条（首入+差额）');

    // 新日期出现 → 新键立即入账
    await f.writeLedger(dayDoc({
      '2026-09-12': { 'deepseek-official': { 'deepseek-v4-flash': u } },
      '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, inputTokens: u.inputTokens + 500, calls: u.calls + 2 } } },
      '2026-09-14': { 'deepseek-official': { 'deepseek-v4-flash': u } },
    }));
    const fourth = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(fourth.emitted, 1, '新日期 1 条');
    assert.ok(f.ledger.events({ days: 0, limit: 100 }).some(e => e.time.startsWith('2026-09-14')));
  } finally {
    await f.cleanup();
  }
});

test('ingestDsh：缺文件/坏文件 ok:false 静默（没装 DSH 是常态）', async () => {
  const f = await fixture();
  try {
    const missing = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: path.join(f.dir, 'nope.json') });
    assert.equal(missing.ok, true, '缺文件=没装，ok:true 零事件');
    assert.equal(missing.rows, 0);
    const badFile = path.join(f.dir, 'bad.json');
    await fs.writeFile(badFile, '这不是 JSON');
    const bad = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: badFile });
    assert.equal(bad.ok, true, '坏 JSON 静默零事件（不阻塞主账本）');
    assert.equal(bad.rows, 0);
  } finally {
    await f.cleanup();
  }
});

test('ingestDsh：同日两次相同增量各入一条（幂等键带累计跃迁，不再被当作重放丢账）', async () => {
  const f = await fixture();
  try {
    const u: Usage = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 };
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': u } } }));
    await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });

    // 第一次 +100 in / +50 out
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, inputTokens: 1100, outputTokens: 550, calls: 2 } } } }));
    const step1 = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(step1.inserted, 1);

    // 第二次又是 +100 / +50：整行内容（含当日正午 time）与上一次完全相同
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, inputTokens: 1200, outputTokens: 600, calls: 3 } } } }));
    const step2 = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(step2.emitted, 1);
    assert.equal(step2.inserted, 1, '相同增量第二次也入账（旧实现整行 hash 相同会丢一条）');
    assert.equal(f.ledger.events({ days: 0, limit: 100 }).filter(e => e.tokens_in === 100).length, 2, '两条 Δ100 事件都在账本里');

    // 真正的字节级重放（游标回退重读同一份账本）仍然幂等
    const replay = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(replay.emitted, 0, '同一累计值再读一次零事件');
  } finally {
    await f.cleanup();
  }
});

// 2026-12-28 三重口径修正的回归：缓存/推理与 tokens 一样做差额（旧版直塞当日累计 ⇒ 缓存重复计、命中率虚高）。
test('ingestDsh：缓存增量差额——首轮全量，二轮只入 Δ缓存', async () => {
  const f = await fixture();
  try {
    const u: Usage = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 100, reasoningTokens: 0, calls: 1 };
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': u } } }));
    const first = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(first.inserted, 1);
    const firstEvent = f.ledger.events({ days: 0, limit: 10 })[0];
    assert.equal(firstEvent.tokens_cache_read, 1000, '新键首轮：当日累计即增量');

    // 当日缓存继续命中：累计 1000 → 1800 ⇒ 增量事件只带 Δ800
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, cacheReadTokens: 1800, calls: 2 } } } }));
    const second = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(second.emitted, 1, '缓存增量也该出事件');
    const delta = f.ledger.events({ days: 0, limit: 10 }).find(e => e.tokens_cache_read === 800);
    assert.ok(delta, '差额事件 tokens_cache_read=Δ800');
    // 累计值不再被原样塞进事件：账本里没有 cacheRead=1800 的行（那就是重复计）
    assert.equal(f.ledger.events({ days: 0, limit: 10 }).some(e => e.tokens_cache_read === 1800), false);
  } finally {
    await f.cleanup();
  }
});

test('ingestDsh：旧版 state（无缓存基线）读到时只建基线，不补造缓存增量', async () => {
  const f = await fixture();
  try {
    // 手写一份旧格式 state（2026-12-28 之前的形状：只有 i/o/c）
    const u: Usage = { inputTokens: 2000, outputTokens: 800, cacheReadTokens: 50000, cacheWriteTokens: 0, reasoningTokens: 300, calls: 5 };
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': u } } }));
    await fs.writeFile(path.join(f.dir, 'dsh-state.json'), JSON.stringify({
      version: 1,
      rows: { '2026-09-13::deepseek-official::deepseek-v4-flash': { i: 1500, o: 700, c: 4 } },
    }), 'utf8');
    const result = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(result.emitted, 1, 'tokens 有增量照常出事件');
    const event = f.ledger.events({ days: 0, limit: 10 }).find(e => e.tokens_in === 500);
    assert.ok(event);
    assert.equal(event.tokens_cache_read, 0, '缓存基线缺失 ⇒ 本轮不补缓存增量（旧版会把当日累计 50000 整个塞进来 = 重复计）');
    assert.equal(event.tokens_reasoning, 0, '推理同理');
    // 下一轮起基线已建：缓存继续涨时正常出 Δ
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': { ...u, cacheReadTokens: 51000, calls: 6 } } } }));
    const next = await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    assert.equal(next.emitted, 1);
    assert.ok(f.ledger.events({ days: 0, limit: 10 }).some(e => e.tokens_cache_read === 1000), 'Δ1000 正常入账');
  } finally {
    await f.cleanup();
  }
});

// reasoning 双重计价回归：定价公式 output 与 reasoning 分别计价，tokensOut 必须不含 reasoning。
test('ingestDsh：入库定价——reasoning 不再被按 output 单价重复计', async () => {
  const f = await fixture();
  try {
    f.ledger.setPricing({
      version: 1,
      rules: [{ upstream: 'deepseek-official', model: 'deepseek-v4-flash', currency: 'CNY', inputPer1K: 1, outputPer1K: 2, reasoningPer1K: 4 }],
    });
    const u: Usage = { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 100, calls: 1 };
    await f.writeLedger(dayDoc({ '2026-09-13': { 'deepseek-official': { 'deepseek-v4-flash': u } } }));
    await ingestDsh({ dataDir: f.dir, ledger: f.ledger, ledgerFile: f.ledgerFile });
    const event = f.ledger.events({ days: 0, limit: 10 })[0];
    assert.equal(event.tokens_out, 500, 'tokensOut 不含 reasoning');
    // 期望：1000/1000×1 + 500/1000×2 + 100/1000×4 = 1 + 1 + 0.4 = 2.4
    // 旧算法 tokensOut=600 ⇒ 1000/1000×1 + 600/1000×2 + 100/1000×4 = 1 + 1.2 + 0.4 = 2.6（reasoning 被多算一次）
    assert.equal(event.cost_amount, 2.4, 'reasoning 只按 reasoning 单价计一次');
    assert.equal(event.cost_basis, 'priced');
  } finally {
    await f.cleanup();
  }
});
