// ipc 协议测试：信封往返/过期/版本/载荷缺失 + Bearer 解析 + 常量时间比较。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FamilyError, newToken, envelope, verifyEnvelope, bearerOf, tokenEquals } from '../src/ipc/prepare.ts';

test('信封往返：构造后原样解出载荷', () => {
  const payload = { kind: 'search', query: '授权模式' };
  const decoded = verifyEnvelope<typeof payload>(envelope(payload));
  assert.deepEqual(decoded, payload);
});

test('信封过期：超过 maxAgeMs 拒绝（防重放）', () => {
  const stale = { v: 1, ts: Date.now() - 60_000, payload: { x: 1 } };
  assert.throws(() => verifyEnvelope(stale), (error: FamilyError) => error.code === 'stale_envelope');
  // 放宽时限可通过
  assert.doesNotThrow(() => verifyEnvelope(stale, { maxAgeMs: 120_000 }));
});

test('信封版本不匹配拒绝', () => {
  assert.throws(
    () => verifyEnvelope({ v: 99, ts: Date.now(), payload: {} }),
    (error: FamilyError) => error.code === 'version_mismatch',
  );
});

test('信封畸形：非对象/缺时间戳/缺载荷分别报错', () => {
  assert.throws(() => verifyEnvelope(null), FamilyError);
  assert.throws(() => verifyEnvelope('text'), FamilyError);
  assert.throws(() => verifyEnvelope({ v: 1, payload: {} }), FamilyError);
  assert.throws(() => verifyEnvelope({ v: 1, ts: Date.now() }), FamilyError);
});

test('Bearer 解析：合法/缺失/格式错', () => {
  assert.equal(bearerOf('Bearer abc123'), 'abc123');
  assert.equal(bearerOf('bearer  xyz'), 'xyz', '大小写不敏感');
  assert.equal(bearerOf(undefined), null);
  assert.equal(bearerOf('Basic abc'), null);
});

test('令牌：长度 64 的 hex', () => {
  const token = newToken();
  assert.match(token, /^[0-9a-f]{64}$/);
});

test('常量时间比较：相等/不等/长度不等', () => {
  assert.equal(tokenEquals('abc', 'abc'), true);
  assert.equal(tokenEquals('abc', 'abd'), false);
  assert.equal(tokenEquals('abc', 'abcd'), false);
});
