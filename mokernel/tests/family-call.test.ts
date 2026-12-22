import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { familyCall } from '../src/ipc/family-call.ts';
import { defineCapability, register } from '../src/capability/index.ts';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mokernel-call-'));
  const env = { APPDATA: root };
  const token = 'a'.repeat(64);
  const tokenDir = path.join(root, 'actual-data-dir');
  await fs.mkdir(tokenDir, { recursive: true });
  await fs.writeFile(path.join(tokenDir, 'token'), token);
  await register(defineCapability({ id: 'mokb', version: '0.1.0', port: 31320, capabilities: ['search'], dataDir: tokenDir }), { env });
  return {
    env,
    token,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

test('familyCall：Bearer 与版本信封错误优先解出 payload.error.message', async () => {
  const ctx = await fixture();
  try {
    let authorization: string | null = null;
    const result = await familyCall({
      productId: 'mokb', path: '/api/search?q=x', env: ctx.env,
      fetchImpl: async (_url, init) => {
        authorization = new Headers(init?.headers).get('Authorization');
        return new Response(JSON.stringify({ v: 1, ts: Date.now(), payload: { error: { message: '空查询' } } }), { status: 400 });
      },
    });
    assert.equal(authorization, `Bearer ${ctx.token}`);
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.equal(result.error, 'HTTP 400：空查询');
  } finally {
    await ctx.cleanup();
  }
});

test('familyCall：成功响应校验信封并返回 payload', async () => {
  const ctx = await fixture();
  try {
    const result = await familyCall({
      productId: 'mokb', path: '/ledger/health', env: ctx.env,
      fetchImpl: async () => new Response(JSON.stringify({ v: 1, ts: Date.now(), payload: { status: 'healthy' } })),
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.json, { status: 'healthy' });
  } finally {
    await ctx.cleanup();
  }
});

test('familyCall：拒绝过期或错误版本的成功响应', async () => {
  const ctx = await fixture();
  try {
    for (const body of [{ v: 99, ts: Date.now(), payload: {} }, { v: 1, ts: Date.now() - 60_000, payload: {} }]) {
      const result = await familyCall({
        productId: 'mokb', path: '/ledger/health', env: ctx.env,
        fetchImpl: async () => new Response(JSON.stringify(body)),
      });
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /协议校验失败/);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('familyCall：兼容顶层错误与非 JSON 失败响应', async () => {
  const ctx = await fixture();
  try {
    const legacy = await familyCall({
      productId: 'mokb', path: '/api/stats', env: ctx.env,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: '旧版错误' } }), { status: 409 }),
    });
    assert.equal(legacy.error, 'HTTP 409：旧版错误');
    const plain = await familyCall({
      productId: 'mokb', path: '/api/stats', env: ctx.env,
      fetchImpl: async () => new Response('service down', { status: 503 }),
    });
    assert.equal(plain.error, 'HTTP 503：service down');
  } finally {
    await ctx.cleanup();
  }
});
