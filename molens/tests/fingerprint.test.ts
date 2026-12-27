// 源指纹门控（P3-4，2026-12-27）：源文件一个字节都没变 ⇒ 这一轮不必再读它。
// 安全边界：① 任一文件变了 ⇒ 指纹必变（不会漏采）；② 算不出来 ⇒ null ⇒ 不跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fingerprintOfFiles } from '../src/core/sources/adapters/fingerprint.ts';

async function tmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'molens-fingerprint-'));
}

test('同一组文件 ⇒ 指纹相同；文件变了 ⇒ 指纹必变', async () => {
  const dir = await tmp();
  const a = path.join(dir, 'a.jsonl');
  const b = path.join(dir, 'b.jsonl');
  await fs.writeFile(a, 'line1\n', 'utf8');
  await fs.writeFile(b, 'line2\n', 'utf8');
  const first = await fingerprintOfFiles([a, b]);
  assert.ok(first, '能算出指纹');
  assert.equal(await fingerprintOfFiles([a, b]), first, '文件没变 ⇒ 指纹不变');
  assert.equal(await fingerprintOfFiles([b, a]), first, '顺序不同也一致（与遍历顺序无关）');
  // 追加内容 ⇒ 指纹必变
  await fs.appendFile(a, 'line3\n', 'utf8');
  const after = await fingerprintOfFiles([a, b]);
  assert.notEqual(after, first, '文件变了 ⇒ 指纹必须变（否则会漏采）');
  await fs.rm(dir, { recursive: true, force: true });
});

test('读不到文件 / 空列表 ⇒ null（调用方据此不跳过）', async () => {
  const dir = await tmp();
  assert.equal(await fingerprintOfFiles([]), null, '空列表不跳过');
  assert.equal(await fingerprintOfFiles([path.join(dir, 'missing.jsonl')]), null, '文件不存在不跳过');
  await fs.rm(dir, { recursive: true, force: true });
});

test('mtime 变了（内容没变）也算变了 ⇒ 不会漏掉「同尺寸改写」', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'x.jsonl');
  await fs.writeFile(file, 'abc', 'utf8');
  const first = await fingerprintOfFiles([file]);
  await new Promise(resolve => setTimeout(resolve, 20));
  await fs.writeFile(file, 'abc', 'utf8');       // 同尺寸改写
  const second = await fingerprintOfFiles([file]);
  assert.notEqual(second, first, 'mtime 变了 ⇒ 指纹变');
  await fs.rm(dir, { recursive: true, force: true });
});
