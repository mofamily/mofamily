// 本地 embedding（V22：跨源向量索引的向量来源）。
//
// 与墨忆同款口径（E1 定案，2026-11-20 实测）：
//   模型   onnx-community/bge-small-zh-v1.5-ONNX（q8 量化，CPU ONNX）
//   池化   CLS（首 token，BGE 官方口径）+ L2 归一化
//   维度   512
//   模型文件在家族共享目录 modelsDir()/embed（已由墨忆下载过——**不重复下载、不联网**）。
//
// 红线：推理绝不联网（allowRemoteModels=false）——模型缺失/依赖缺失/ABI 不兼容都显式报错，
//       上层据此降级到 zg 检索并如实标注 degraded，**不静默假装向量检索可用**。

import path from 'node:path';
import { modelsDir } from '@mofamily/kernel';

export const EMBED_MODEL = 'onnx-community/bge-small-zh-v1.5-ONNX';
export const EMBED_DIMENSION = 512;

type Extractor = (text: string) => Promise<{ data: Float32Array; dims: number[] }>;
let extractorPromise: Promise<Extractor> | null = null;
let extractor: Extractor | null = null;

/** 懒加载 pipeline：首次调用才 import/加载（~120ms），进程内复用。
 * 加载失败（依赖缺失/模型文件缺失/ABI 不兼容）抛明确错误（上层降级）。 */
async function getExtractor(): Promise<Extractor> {
  if (extractor) return extractor;
  extractorPromise ??= (async () => {
    let mod: typeof import('@huggingface/transformers');
    try {
      mod = await import('@huggingface/transformers');
    } catch (error) {
      throw new Error(
        '@huggingface/transformers 加载失败（依赖缺失或原生 ABI 不兼容）——语义向量检索不可用；' +
        '请在墨库目录执行 npm install',
        { cause: error },
      );
    }
    const { pipeline, env } = mod;
    env.localModelPath = path.join(modelsDir(), 'embed');
    env.allowLocalModels = true;
    env.allowRemoteModels = false; // 家族红线：推理绝不联网
    try {
      const pipe = await pipeline('feature-extraction', EMBED_MODEL, { dtype: 'q8' });
      const fn: Extractor = async (text: string) => {
        const out = await pipe(text);
        return { data: out.data as Float32Array, dims: out.dims as number[] };
      };
      extractor = fn;
      return fn;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `embedding 模型加载失败（${EMBED_MODEL} 未在 ${env.localModelPath} 中就绪或 ABI 不兼容）——` +
        '语义向量检索不可用；模型只允许本机就位（绝不联网下载）',
        { cause: new Error(detail) },
      );
    }
  })();
  return extractorPromise;
}

/** v4 返回 token 级矩阵 (1, N, 512)——pooler 选项不生效（墨忆 probe 实测），自行 CLS 池化 + L2 归一化。
 * 抽成纯函数：单测覆盖（无需模型）。 */
export function poolClsNormalized(data: Float32Array, dims: number[]): number[] {
  const [batch, , dim] = dims;
  if (batch !== 1) throw new Error(`batch=${batch}（只处理单条文本）`);
  if (dim !== EMBED_DIMENSION) throw new Error(`模型维度异常: ${dim}（期望 ${EMBED_DIMENSION}）`);
  const vec: number[] = new Array(dim);
  for (let i = 0; i < dim; i++) vec[i] = data[i];
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

/** 文本 → 512 维归一化向量。 */
export async function embedText(text: string): Promise<number[]> {
  const ex = await getExtractor();
  const out = await ex(text);
  return poolClsNormalized(out.data, out.dims);
}

/** 确定性伪向量（单测用：不依赖模型与原生依赖）。
 * FNV-1a 播种 + 确定性伪随机——同文本恒同向量，不同文本大概率不同。 */
export function pseudoEmbedding(text: string, dimension: number = EMBED_DIMENSION): number[] {
  const vec = new Array<number>(dimension).fill(0);
  let seed = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 0x01000193) >>> 0;
    vec[i % dimension] += ((seed >>> ((i % 4) * 8)) & 0xff) / 255;
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

/** 余弦相似度（两向量均已 L2 归一化时等价于点积；未归一化也安全）。 */
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}
