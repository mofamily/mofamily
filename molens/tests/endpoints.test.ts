// 端点测试（T3.2）：Bearer + 信封 + 两端点载荷 + 错误映射。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/core/ledger.ts';
import { startLedgerEndpoints, ensureToken, type EndpointHandle } from '../src/core/endpoints.ts';
import { SCHEMA_VERSION, type CallEvent } from '@mofamily/kernel';

function event(overrides: Partial<CallEvent> = {}): CallEvent {
  return {
    software: 'workbuddy', model: 'mimo-v2', upstream: 'opencode',
    tokensIn: 10, tokensOut: 20, latencyMs: 100, ok: true,
    time: new Date().toISOString(), category: null, source: 'bridge', schema_version: 1,
    ...overrides,
  };
}

test('ensureToken：一次一发，重复调用读同一份', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'molens-token-'));
  const file = path.join(dir, 'token');
  const first = await ensureToken(file);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(await ensureToken(file), first);
  await fs.rm(dir, { recursive: true, force: true });
});

test('端点：基础端口被占时按号段回退', async () => {
  const ledger = await Ledger.open();
  const blocker = await startLedgerEndpoints({ ledger, port: 0, token: 'b'.repeat(64) });
  let handle: EndpointHandle | null = null;
  try {
    const base = blocker.port;
    handle = await startLedgerEndpoints({ ledger, port: base, portEnd: base + 1, token: 'a'.repeat(64) });
    assert.ok(handle.port > base);
    assert.ok(handle.port <= base + 1);
  } finally {
    await handle?.close();
    await blocker.close();
    ledger.close();
  }
});

test('端点：health/summary 载荷正确 + 鉴权/方法/路由错误映射', async () => {
  const ledger = await Ledger.open();
  await ledger.insertEvents([
    event({ time: new Date(Date.now() - 60_000).toISOString(), latencyMs: 100 }),
    event({ time: new Date(Date.now() - 120_000).toISOString(), ok: false, category: 'timeout', latencyMs: 30_000, tokensIn: null, tokensOut: null }),
  ]);
  const token = 'a'.repeat(64);
  let handle: EndpointHandle | null = null;
  try {
    handle = await startLedgerEndpoints({ ledger, port: 0, token });
    const base = `http://127.0.0.1:${handle.port}`;
    const auth = { Authorization: `Bearer ${token}` };

    const healthRes = await fetch(`${base}/ledger/health?windowHours=24`, { headers: auth });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json() as { v: number; ts: number; payload: Record<string, unknown> };
    assert.equal(healthJson.v, SCHEMA_VERSION.envelope, '信封版本');
    assert.equal(healthJson.payload.calls, 2);
    assert.equal(healthJson.payload.successRate, 0.5);
    assert.equal(healthJson.payload.status, 'degraded', '成功率 <90% → degraded');
    assert.equal(healthJson.payload.p95LatencyMs, 30_000);
    assert.equal(healthJson.payload.events, 2);

    const summaryRes = await fetch(`${base}/ledger/summary?days=7`, { headers: auth });
    const summaryJson = await summaryRes.json() as { payload: { calls: number; byUpstream: Array<{ key: string; calls: number }> } };
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryJson.payload.calls, 2);
    assert.equal(summaryJson.payload.byUpstream.length, 1);

    const allRes = await fetch(`${base}/ledger/summary?days=0`, { headers: auth });
    const allJson = await allRes.json() as { payload: { calls: number } };
    assert.equal(allRes.status, 200);
    assert.equal(allJson.payload.calls, 2, 'days=0 表示全量，不被钳成 1 天');

    const noAuth = await fetch(`${base}/ledger/health`);
    assert.equal(noAuth.status, 401);
    assert.equal(((await noAuth.json()) as { payload: { error: { code: string } } }).payload.error.code, 'unauthorized');

    const badAuth = await fetch(`${base}/ledger/health`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(badAuth.status, 401);

    const notFound = await fetch(`${base}/ledger/nope`, { headers: auth });
    assert.equal(notFound.status, 404);

    const post = await fetch(`${base}/ledger/health`, { method: 'POST', headers: auth });
    assert.equal(post.status, 405);
    assert.equal(((await post.json()) as { payload: { error: { code: string } } }).payload.error.code, 'method_not_allowed');
  } finally {
    await handle?.close();
    ledger.close();
  }
});
