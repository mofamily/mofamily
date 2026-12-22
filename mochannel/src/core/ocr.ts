// 图片文字识别：把图片交给 PaddleOCR（开源，Apache 2.0），读出图里的文字。
// PaddleOCR 和它的模型随墨渠安装包一起提供，运行时不联网下载。
// 它只能读出图中清晰的文字，读不懂图表里方块和箭头的关系；识别结果可能有错字——
// 所以由它得到的文字在交给模型和用户时都会注明「来自文字识别」。工具缺失时由调用方如实说明。

import fs from 'node:fs/promises';
import path from 'node:path';
import { bundledPythonEnv, locateOcrPython, locateTool, makeTempDir, missingToolHint, ocrModelsDir, ocrScriptPath, resourcesRoot, runProcess, type CommandRunner } from './tools.ts';

export interface OcrLine {
  text: string;
  /** 识别置信度（0–1）。 */
  score: number;
}

export interface OcrPageResult {
  file: string;
  lines: OcrLine[];
  /** 这一张图识别失败时的原因；成功为 null。 */
  error: string | null;
  /** 内容完全相同的图片只识别一次：这一张与前面某张相同、没有重复识别时，指向那一张的文件名；否则为 null。 */
  duplicateOf: string | null;
}

/** 低于这个置信度的文字不采用（避免把噪点认成字）。 */
export const OCR_MIN_SCORE = 0.6;

export interface OcrIo {
  runCommand?: CommandRunner;
  /** 识别脚本的位置；不传时用随程序发布的 scripts/tools/ocr_images.py。 */
  ocrScript?: string;
  env?: NodeJS.ProcessEnv;
}

/** 本机是否装了文字识别工具。 */
export function ocrInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!locateTool('paddleocr', env);
}

/** 解析识别脚本输出的一段 JSON；输出不是合法 JSON 时返回 null。 */
export function parseOcrOutput(stdout: string): OcrPageResult[] | null {
  const start = stdout.indexOf('[');
  const end = stdout.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(stdout.slice(start, end + 1)) as unknown;
    if (!Array.isArray(value)) return null;
    return value.map(item => {
      const record = (item ?? {}) as Record<string, unknown>;
      const lines = Array.isArray(record.lines) ? record.lines : [];
      return {
        file: String(record.file ?? ''),
        lines: lines.flatMap(line => {
          const entry = (line ?? {}) as Record<string, unknown>;
          const text = String(entry.text ?? '').replace(/\s+/g, ' ').trim();
          const score = Number(entry.score);
          return text && Number.isFinite(score) ? [{ text, score }] : [];
        }),
        error: record.error ? String(record.error) : null,
        duplicateOf: record.duplicate_of ? String(record.duplicate_of) : null,
      };
    });
  } catch {
    return null;
  }
}

/** 一张图的识别结果里可以采用的文字（去掉低置信度的行）。 */
export function acceptedText(result: OcrPageResult, minScore = OCR_MIN_SCORE): string {
  return result.lines.filter(line => line.score >= minScore).map(line => line.text).join('\n').trim();
}

/**
 * 这张图的文字是否已经包含在另一张图里（同一张大图的缩小版、局部切图）。按行比较。
 * 同一张图的不同版本识别出的错字可能不一样（如「AI Agent」与「Al Agent」），所以长一点的行允许两成以内的字不同。
 */
export function imageTextCovered(text: string, other: string, threshold = 0.9): boolean {
  const squeeze = (value: string): string => value.replace(/\s+/g, '');
  const lines = text.split('\n').map(squeeze).filter(line => line.length >= 2);
  if (!lines.length) return false;
  const otherLines = other.split('\n').map(squeeze).filter(Boolean);
  const haystack = otherLines.join('\n');
  if (haystack.length < squeeze(text).length * 0.8) return false;
  const lineCovered = (line: string): boolean => {
    if (haystack.includes(line)) return true;
    if (line.length < 4) return false;
    return otherLines.some(candidate => {
      const shorter = Math.min(line.length, candidate.length);
      if (shorter / Math.max(line.length, candidate.length) < 0.7) return false;
      const chars = new Set(line);
      const shared = [...candidate].filter(char => chars.has(char)).length;
      return shared / line.length >= 0.8;
    });
  };
  return lines.filter(lineCovered).length / lines.length >= threshold;
}

/**
 * 识别一组本地图片文件。一张图失败不影响其他图（原因记在该图的 error 里）。
 * 脚本只带标准输出上的 JSON 结果；PaddleOCR 自己的日志走标准错误，不混进结果。
 */
export async function ocrImages(files: string[], signal?: AbortSignal, io: OcrIo = {}): Promise<OcrPageResult[]> {
  const env = io.env ?? process.env;
  if (!files.length) return [];
  const missing = !locateTool('paddleocr', env);
  const python = locateOcrPython(env);
  if (missing || !python) throw new Error(`读取图片里的文字需要文字识别工具。${missingToolHint(['paddleocr'])}`);
  const script = io.ocrScript ?? ocrScriptPath(resourcesRoot(env));
  // 打包后脚本在程序包里，Python 读不到：先读出来写到临时目录再运行。
  const temp = await makeTempDir('mochannel-ocr-');
  const scriptCopy = path.join(temp, 'ocr_images.py');
  try {
    await fs.writeFile(scriptCopy, await fs.readFile(script));
    const runCommand = io.runCommand ?? runProcess;
    const timeoutMs = Number(env.MOCHANNEL_OCR_TIMEOUT_MS || 300_000);
    // 时间预算比超时少 30 秒：留给工具启动，让超出的图片在脚本里被如实标记，而不是整批被强行结束、一张都没有结果。
    // 模型目录指向随安装包带的模型：脚本先确认模型都在，不在就如实报错，不会联网下载。
    // 用环境变量指定了自己装的文字识别工具时不动它的设置，按它自己的方式找模型。
    const ownTool = !!env.MOCHANNEL_OCR?.trim();
    const stdout = await runCommand(python, [scriptCopy, '--output', 'json', '--time-budget', String(Math.max(30, Math.round(timeoutMs / 1000) - 30)), ...files], { signal, timeoutMs, extraEnv: ownTool ? {} : { PADDLE_PDX_CACHE_HOME: ocrModelsDir(env) } });
    const parsed = parseOcrOutput(stdout);
    if (!parsed) throw new Error('文字识别工具没有返回可读的结果（输出不是 JSON）');
    return parsed;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
