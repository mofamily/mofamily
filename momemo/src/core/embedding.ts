// 本地 embedding（E1 定案，2026-11-20 实测）：
//   模型   onnx-community/bge-small-zh-v1.5-ONNX（q8 量化，CPU ONNX）
//   池化   CLS（首 token，BGE 官方口径）+ L2 归一化
//   维度   512
// 实测区分度 0.6614（相似对 0.9054 vs 无关对 0.2440）、单条 ~4ms、模型加载 ~120ms。
// 模型文件放家族共享目录 modelsDir()/embed（下载助手 scripts/download-embedding-model.ps1）。
// 红线：推理绝不联网（allowRemoteModels=false）——模型缺失/依赖缺失显式报错，不静默降级。

import path from 'node:path';
import { modelsDir } from '@mofamily/kernel';

export const EMBED_MODEL = 'onnx-community/bge-small-zh-v1.5-ONNX';
export const EMBED_DIMENSION = 512;

type Extractor = (text: string) => Promise<{ data: Float32Array; dims: number[] }>;
let extractorPromise: Promise<Extractor> | null = null;
let extractor: Extractor | null = null;

/** 懒加载 pipeline：首次调用才 import/加载（~120ms），进程内复用。
 * 加载失败（依赖缺失/模型文件缺失/ABI 不兼容）抛明确错误。 */
async function getExtractor(): Promise<Extractor> {
  if (extractor) return extractor;
  extractorPromise ??= (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    env.localModelPath = path.join(modelsDir(), 'embed');
    env.allowLocalModels = true;
    env.allowRemoteModels = false; // 家族红线：推理绝不联网
    const pipe = await pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' });
    const fn: Extractor = async (text: string) => {
      const out = await pipe(text);
      return { data: out.data as Float32Array, dims: out.dims as number[] };
    };
    extractor = fn;
    return fn;
  })();
  return extractorPromise;
}

/** v4 返回 token 级矩阵 (1, N, 512)——pooler 选项不生效（probe 实测），自行 CLS 池化 + L2 归一化。
 * 抽成纯函数：单测覆盖（无需模型）。 */
export function poolClsNormalized(data: Float32Array, dims: number[]): number[] {
  const [batch, , dim] = dims;
  if (batch !== 1) throw new Error(`batch=${batch}（v1 只处理单条文本）`);
  if (dim !== EMBED_DIMENSION) throw new Error(`模型维度异常: ${dim}（期望 ${EMBED_DIMENSION}）`);
  const vec: number[] = new Array(dim);
  for (let i = 0; i < dim; i++) vec[i] = data[i];
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

/** 文本 → 512 维归一化向量（T2.2 检索管线与采集索引共用）。 */
export async function embedText(text: string): Promise<number[]> {
  const ex = await getExtractor();
  const out = await ex(text);
  return poolClsNormalized(out.data, out.dims);
}
