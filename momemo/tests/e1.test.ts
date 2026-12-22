// E1 embedding 测试：池化纯函数 / 真实模型（skip 保护——模型文件缺失跳过）/ 异步 EmbedFn 兼容。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { modelsDir } from '@mofamily/kernel';
import { poolClsNormalized, embedText, EMBED_DIMENSION } from '../src/core/embedding.ts';
import { VectorIndex, pseudoEmbedding } from '../src/core/vector.ts';

function fakeTokenMatrix(tokens: number, dim = EMBED_DIMENSION): Float32Array {
  const data = new Float32Array(tokens * dim);
  for (let i = 0; i < data.length; i++) data[i] = ((i * 37) % 97) / 97 - 0.5;
  return data;
}

test('poolClsNormalized：CLS 取首 token + L2 归一化（范数=1）', () => {
  const dim = EMBED_DIMENSION;
  const data = fakeTokenMatrix(5, dim);
  const vec = poolClsNormalized(data, [1, 5, dim]);
  assert.equal(vec.length, dim);
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9, `归一化范数 ${norm}≈1`);
  // CLS 语义：输出向量与原始首 token 向量同方向（比例 = 归一化系数）
  const raw = Array.from(data.slice(0, dim));
  const rawNorm = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(vec[0] - raw[0] / rawNorm) < 1e-9, '首元素 = CLS 首值 / 原始范数');
});

test('poolClsNormalized：维度异常/多 batch 抛明确错误', () => {
  assert.throws(() => poolClsNormalized(new Float32Array(384), [1, 1, 384]), /维度异常/);
  assert.throws(() => poolClsNormalized(fakeTokenMatrix(3), [2, 3, EMBED_DIMENSION]), /batch/);
});

const modelFile = path.join(modelsDir(), 'embed', 'onnx-community', 'bge-small-zh-v1.5-ONNX', 'onnx', 'model_quantized.onnx');
const modelReady = fs.existsSync(modelFile);

test('embedText：真实模型（skip 保护——模型未下载跳过）', { skip: !modelReady }, async () => {
  const similar = await embedText('授权模式 approval_mode 的配置在 settings.json');
  const unrelated = await embedText('今天中午吃了一碗牛肉面味道不错');
  assert.equal(similar.length, EMBED_DIMENSION, '维度 512');
  const norm = Math.sqrt(similar.reduce((s, v) => s + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6, 'L2 归一化');
  // 语义相关性判定（E1 probe 口径）：改写句相似度必须显著高于无关句
  const paraphrase = await embedText('approval_mode 授权档位配置存放在 settings.json 里');
  const cos = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0);
  const hit = cos(similar, paraphrase);
  const miss = cos(similar, unrelated);
  assert.ok(hit > miss + 0.15, `区分度 ${(hit - miss).toFixed(4)} 不足（hit=${hit.toFixed(3)} miss=${miss.toFixed(3)}）`);
});

test('VectorIndex：异步 EmbedFn 兼容（async 包装伪向量 upsert → search 回环）', async () => {
  const os = await import('node:os');
  const base = path.join(os.tmpdir(), `momemo-e1-vec-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(base, { recursive: true });
  const asyncEmbed = async (text: string) => pseudoEmbedding(text, 64); // 模拟真模型的异步形态
  const vector = new VectorIndex(base, 64, asyncEmbed);
  const entry = {
    id: 'e1', software: 'workbuddy', project: 'Alpha', content: '授权模式配置在 settings.json',
    time: '2026-11-19T10:00:00Z', collected_at: '2026-11-20T02:00:00Z',
    confidence: 'high' as const, tags: [], source_path: 'C:\\fake', owner: 'momemo', schema_version: 1,
  };
  await vector.upsert(entry);
  // 同文本查询（确定性伪向量）→ 相似度≈1；不同文本只是"命中"，不承诺高分
  const hits = await vector.search(entry.content, 5);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, 'e1');
  assert.ok(hits[0].score > 0.99, '同文本相似度≈1');
});
