// 扫描版 PDF 页面渲染（2026-12-07 用户批准的 OCR 计划）：pdf.js + @napi-rs/canvas 把页面渲染成
// 白底 PNG 交给文字识别（ocr.ts 的 PaddleOCR 体系）——扫描件没有文字层，渲染是唯一通用读法。
// 依赖零编译成本：pdf.js 纯 JS；@napi-rs/canvas 预编译 NAPI 二进制（无 Node ABI 问题，家族 sql.js 同款纪律）。
// pdf.js 是 ESM：运行时从 node_modules 解析后动态 import，不进打包产物（外部依赖，externalizeDeps 兼容）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/** 渲染目标宽度（px）：A4 @150dpi ≈ 1240，更高分辨率识别更准但更慢，按页宽等比缩放。 */
const TARGET_WIDTH = 1240;

/** pdf.js 最小接口（只用文档打开/取页/渲染；类型以运行时为准）。 */
interface PdfPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: { canvasContext: unknown; viewport: unknown }): { promise: Promise<void> };
}
interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}
interface PdfjsModule {
  getDocument(params: Record<string, unknown>): { promise: Promise<PdfDocument>; destroy(): Promise<void> };
}
/** @napi-rs/canvas 2D 上下文的最小面（识别只用白底铺色；渲染内部由 pdf.js 直接使用传入对象）。 */
interface Ctx2D {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
}
interface CanvasLike {
  width: number;
  height: number;
  getContext(type: '2d'): Ctx2D;
  encode(format: 'png'): Promise<Buffer>;
}
type CanvasAndContext = { canvas: CanvasLike; context: Ctx2D };
type CanvasFactory = {
  create(width: number, height: number): CanvasAndContext;
  reset(cc: CanvasAndContext, width: number, height: number): void;
  destroy(cc: { canvas: CanvasLike | null; context: Ctx2D | null }): void;
};

let pdfjsCache: PdfjsModule | null = null;

async function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsCache) {
    const require_ = createRequire(import.meta.url);
    const dir = path.dirname(require_.resolve('pdfjs-dist/package.json'));
    pdfjsCache = (await import(pathToFileURL(path.join(dir, 'legacy/build/pdf.mjs')).href)) as PdfjsModule;
  }
  return pdfjsCache;
}

function canvasFactoryOf(createCanvas: (w: number, h: number) => CanvasLike): CanvasFactory {
  return {
    create(width, height) {
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext('2d') };
    },
    reset(cc, width, height) {
      cc.canvas.width = width;
      cc.canvas.height = height;
    },
    destroy(cc) {
      if (cc.canvas) {
        cc.canvas.width = 0;
        cc.canvas.height = 0;
      }
      cc.canvas = null;
      cc.context = null;
    },
  };
}

export interface RenderedPage {
  /** PDF 页码（1-based）。 */
  page: number;
  /** 渲染出的 PNG 文件（临时目录内）。 */
  file: string;
}

/** 把 PDF 指定页（1-based，自动升序）渲染成白底 PNG 写入 dir。任一页渲染失败如实抛错（调用方决定降级）。 */
export async function renderPdfPages(pdfPath: string, pages: number[], dir: string): Promise<RenderedPage[]> {
  const require_ = createRequire(import.meta.url);
  const napiCanvas = require_('@napi-rs/canvas') as { createCanvas: (w: number, h: number) => CanvasLike };
  const pdfjs = await loadPdfjs();
  const canvasFactory = canvasFactoryOf(napiCanvas.createCanvas);
  // destroy 在 loadingTask 上（PDFDocumentProxy 只有 cleanup）——destroy 会顺带终止渲染 worker
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(await fs.readFile(pdfPath)),
    canvasFactory,
    isEvalSupported: false,
  });
  const doc = await loadingTask.promise;
  const out: RenderedPage[] = [];
  try {
    for (const pageNo of [...pages].sort((a, b) => a - b)) {
      const page = await doc.getPage(pageNo);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(3, Math.max(1, TARGET_WIDTH / base.width));
      const viewport = page.getViewport({ scale });
      const cc = canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
      // 扫描件页面常无背景填充（透明）——白底先铺，避免识别把透明当黑底
      cc.context.fillStyle = '#ffffff';
      cc.context.fillRect(0, 0, cc.canvas.width, cc.canvas.height);
      await page.render({ canvasContext: cc.context, viewport }).promise;
      const file = path.join(dir, `page-${String(pageNo).padStart(4, '0')}.png`);
      await fs.writeFile(file, await cc.canvas.encode('png'));
      out.push({ page: pageNo, file });
    }
  } finally {
    await loadingTask.destroy();
  }
  return out;
}
