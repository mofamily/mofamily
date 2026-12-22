// 文本化管线（M1）：网页 fetch + 内置正文提取、本地文档直读。输出带锚点的文本段。
// 设计文档 §四-1：网页/文档与视频适配器共享带真实锚点的 TextSegment 契约。
// 网页提取不引第三方依赖（readability 等）：内置轻量 HTML→文本，覆盖文档站/文章页主干场景。
// 文本层 PDF 与 .docx 解析（2026-12-07 用户要求支持）引入两个纯 JS 解析器：pdf-parse（pdf.js）/ mammoth；
// 扫描版 PDF（无文字层）与旧版 .doc 如实报错，不假装读出。

import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fetchPublicHttp } from './url-policy.ts';
import { acceptedText, imageTextCovered, type OcrPageResult } from './ocr.ts';
import { renderPdfPages } from './pdf-render.ts';
import { makeTempDir, missingToolHint } from './tools.ts';

/** 段数封顶 + 截断标注（L1 修复：统一所有提取路径的截断口径）。 */
function capSegments(segments: TextSegment[], max: number): TextSegment[] {
  const capped = segments.slice(0, max);
  if (segments.length > max) capped.push({ anchor: '截断说明', text: `内容已截断：原文 ${segments.length} 段，仅保留前 ${max} 段（LLM 上下文预算）` });
  return capped;
}

export interface TextSegment {
  /** 来源锚点：doc=行号区间；web=段落序号（决策门卡片与产物 frontmatter 共用）。 */
  anchor: string;
  text: string;
}

export interface ExtractResult {
  title: string;
  segments: TextSegment[];
  /** 使用的提取路径（口径诚实：web-fetch / local-file）。 */
  via: string;
  /** 提取时的限制说明（如「正文含 N 张图片，图片里的文字由文字识别得到」），会如实告诉模型与用户。 */
  note?: string;
}

/** 识别一组本地图片文件里的文字；由管线注入本机的文字识别工具（没有安装时不注入，这里如实说明）。 */
export type OcrFunction = (files: string[], signal?: AbortSignal) => Promise<OcrPageResult[]>;

/** 一个页面最多读取多少张图片里的文字（控制下载量与识别时间）。 */
export const MAX_PAGE_IMAGES = 12;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/**
 * 页面里正文图片的地址（去重、最多 MAX_PAGE_IMAGES 张）。
 * 微信文章的图片写在 data-src 里（页面由脚本再加载），普通网页写在 src 里；表情动图和矢量图标不算正文图片。
 */
export function pageImageUrls(raw: string, body: string | null = null): string[] {
  const urls: string[] = [];
  for (const match of (body ?? raw).matchAll(/<img\b[^>]*>/gi)) {
    const url = (/\b(?:data-src|src)\s*=\s*["']([^"']+)["']/i.exec(match[0])?.[1] ?? '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (/\.(?:gif|svg)(?:[?#]|$)/i.test(url) || /wx_fmt=gif/i.test(url)) continue;
    urls.push(url.replace(/^http:\/\//i, 'https://'));
  }
  return [...new Set(urls)].slice(0, MAX_PAGE_IMAGES);
}

function imageExtension(contentType: string): string | null {
  const type = contentType.split(';')[0].trim().toLowerCase();
  const known: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/gif': '.gif' };
  return known[type] ?? null;
}

/** 把页面图片下载到临时目录，返回本地文件（跳过下载失败或不是图片的地址）。调用方负责删除目录。 */
export async function downloadPageImages(urls: string[], dir: string, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<Array<{ file: string; index: number }>> {
  const files: Array<{ file: string; index: number }> = [];
  for (const [position, url] of urls.entries()) {
    if (signal?.aborted) throw new Error('任务已停止');
    try {
      const response = await fetchPublicHttp(url, { signal: signal ?? AbortSignal.timeout(20_000), headers: { 'user-agent': 'Mozilla/5.0 (MoChannel; family content ingest)' } }, fetchImpl);
      if (!response.ok) continue;
      const ext = imageExtension(response.headers.get('content-type') ?? '');
      if (!ext) continue;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) continue;
      const file = path.join(dir, `image-${position + 1}${ext}`);
      await fs.writeFile(file, bytes);
      files.push({ file, index: position + 1 });
    } catch (error) {
      if (signal?.aborted) throw error;
      // 单张图片下载失败不影响其他图片。
    }
  }
  return files;
}

interface ImageText {
  segments: TextSegment[];
  read: number;
  /** 文字已经包含在别的图片里、没有重复附上的张数。 */
  repeated: number;
  /** 没有识别完的张数和原因（如超出时间预算）。 */
  failed: string[];
}

/**
 * 识别已下载的图片；每张识别出文字的图片成为一段，锚点为「图片#n」（n 是它在页面里的序号）。
 * 微信常把同一张大图以缩小版、局部切图的形式放好几张：文字已被另一张图包含的，不重复附上。
 */
async function readImageText(files: Array<{ file: string; index: number }>, ocr: OcrFunction, signal?: AbortSignal): Promise<ImageText> {
  if (!files.length) return { segments: [], read: 0, repeated: 0, failed: [] };
  const results = await ocr(files.map(item => item.file), signal);
  const read = results.flatMap((result, position) => {
    const text = result ? acceptedText(result) : '';
    return text ? [{ index: files[position]?.index ?? position + 1, text }] : [];
  }).sort((a, b) => a.text.length - b.text.length);
  // 一张图的文字如果已被另一张图包含，就不重复附上。文字一样多的两张只留先出现的那张，所以只和「文字更多的」或「已经保留的」比较。
  const sorted = [...read].sort((a, b) => a.text.length - b.text.length);
  const keptIndexes = new Set<number>();
  let repeated = 0;
  for (const item of sorted) {
    const covered = read.some(other => other !== item && (other.text.length > item.text.length || keptIndexes.has(other.index)) && imageTextCovered(item.text, other.text));
    if (covered) repeated += 1;
    else keptIndexes.add(item.index);
  }
  const failed = results.flatMap(result => (result?.error ? [result.error] : []));
  // 输出按图片在页面里的顺序排列。
  const segments = read.filter(item => keptIndexes.has(item.index)).sort((a, b) => a.index - b.index).map(item => ({ anchor: `图片#${item.index}`, text: item.text }));
  return { segments, read: segments.length, repeated, failed };
}

const OCR_NOTE = '图片里的文字由本机文字识别得到，可能有错字；图表的结构关系读不出来。';

/** 把「重复了几张、几张没有识别完」如实写进说明。 */
function imageTextDetail(text: ImageText): string {
  const parts: string[] = [];
  if (text.repeated) parts.push(`另有 ${text.repeated} 张的文字已包含在这些图里，不重复附上`);
  if (text.failed.length) parts.push(`${text.failed.length} 张没有识别完（${text.failed[0]}）`);
  return parts.length ? `；${parts.join('；')}` : '';
}

/**
 * 给已经取到文字的页面补上图片里的文字。
 * lead 是说明的前半句（如「这是一条图文消息：正文含 3 张图片」）；没有文字识别工具、图片下载失败或识别失败时，
 * 文字部分照常返回，并在说明里如实写明图片里的文字没有读到及原因。
 */
async function addImageText(base: ExtractResult, images: string[], lead: string, ocr: OcrFunction | undefined, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<ExtractResult> {
  const attach = (note: string): ExtractResult => ({ ...base, note: [base.note, note].filter(Boolean).join(' ') });
  if (!images.length) return base;
  if (!ocr) return attach(`${lead}，墨渠读不到图片里的文字，以下只是其中的文字部分。`);
  const temp = await makeTempDir('mochannel-images-');
  try {
    const files = await downloadPageImages(images, temp, signal, fetchImpl);
    if (!files.length) return attach(`${lead}，图片没有下载成功，图片里的文字没有读取。`);
    let imageText: ImageText;
    try {
      imageText = await readImageText(files, ocr, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return attach(`${lead}，图片里的文字没有读取（${(error as Error).message}）。`);
    }
    if (!imageText.read) return attach(`${lead}，文字识别没有在图片里找到文字。`);
    return { ...attach(`${lead}，其中 ${imageText.read} 张识别出文字，附在正文之后${imageTextDetail(imageText)}（${OCR_NOTE}）`), segments: [...base.segments, ...imageText.segments] };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** 整条内容只有图片（没有文字部分）：识别图片，读不出文字就如实报错。 */
async function imageOnlyContent(images: string[], what: string, ocr: OcrFunction | undefined, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch): Promise<{ segments: TextSegment[]; note: string }> {
  if (!ocr) throw new Error(`${what}，墨渠读不到图片里的文字`);
  const temp = await makeTempDir('mochannel-images-');
  try {
    const files = await downloadPageImages(images, temp, signal, fetchImpl);
    if (!files.length) throw new Error(`${what}，图片没有下载成功`);
    const imageText = await readImageText(files, ocr, signal);
    if (!imageText.read) throw new Error(`${what}，文字识别也没有在图片里找到文字`);
    return { segments: imageText.segments, note: `这条内容以图片为主：共 ${images.length} 张图片，其中 ${imageText.read} 张识别出文字${imageTextDetail(imageText)}（${OCR_NOTE}）` };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/** HTML → 纯文本段：剥 script/style/nav、块级标签转行、压缩空白。 */
export function htmlToSegments(html: string, maxSegmentChars = 1200): { title: string; segments: TextSegment[] } {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<title[\s\S]*?<\/title>/gi, ' ')   // 标题不算正文段落（标题单独取）
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const ogTitle = cleaned.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i);
  const title = decodeEntities((ogTitle?.[1] || titleMatch?.[1] || '').trim()).slice(0, 120) || '（无标题网页）';
  // 块级标签当段落分隔
  const blocks = cleaned
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre)>/gi, '\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const segments: TextSegment[] = [];
  let buffer = '';
  for (const rawLine of blocks.split('\n')) {
    const line = decodeEntities(rawLine.replace(/\s+/g, ' ')).trim();
    if (!line || line.length < 2) continue;
    buffer = buffer ? `${buffer} ${line}` : line;
    if (buffer.length >= maxSegmentChars) {
      segments.push({ anchor: `段落#${segments.length + 1}`, text: buffer });
      buffer = '';
    }
  }
  if (buffer) segments.push({ anchor: `段落#${segments.length + 1}`, text: buffer });
  const capped = segments.slice(0, 200);
  if (segments.length > 200) capped.push({ anchor: '截断说明', text: `内容已截断：原文 ${segments.length} 段，仅保留前 200 段（LLM 上下文预算）` });
  return { title, segments: capped }; // 200 段封顶（LLM 上下文预算，超出截断如实标注）
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x?[0-9a-fA-F]+;/g, m => {
      const num = m.startsWith('&#x') ? parseInt(m.slice(3, -1), 16) : parseInt(m.slice(2, -1), 10);
      return Number.isFinite(num) && num > 0 && num < 0x110000 ? String.fromCodePoint(num) : m;
    });
}

/** 图片文件（作为本地来源接入时，读取图中的文字）。 */
export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];

export function isImageFile(file: string): boolean {
  return IMAGE_EXTENSIONS.includes(path.extname(file).toLowerCase());
}

/** 本地图片：用文字识别读出图中的文字；没有工具或读不出文字时如实报错。 */
async function readLocalImage(filePath: string, name: string, size: number, ocr?: OcrFunction): Promise<ExtractResult> {
  if (size > 20 * 1024 * 1024) throw new Error('图片超过 20MB，请先压缩后接入');
  if (!ocr) throw new Error(`这是图片文件，读取图中的文字需要文字识别工具。${missingToolHint(['paddleocr'])}`);
  const [result] = await ocr([filePath]);
  const text = result ? acceptedText(result) : '';
  if (!text) throw new Error(result?.error ? `图片文字识别失败：${result.error}` : '图片里没有识别出文字');
  return { title: name, segments: [{ anchor: '图片#1', text }], via: 'local-ocr', note: OCR_NOTE };
}

/** 把一批行按字符预算聚成文本段（md/txt/Word/PDF 共用），锚点带可读前缀。 */
function groupLinesToSegments(lines: string[], maxSegmentChars: number, anchorPrefix: (start: number, end: number) => string): TextSegment[] {
  const segments: TextSegment[] = [];
  let buffer: string[] = [];
  let startLine = 1;
  let bufferChars = 0;
  lines.forEach((line, idx) => {
    const content = line.trim();
    if (!content) {
      if (buffer.length) {
        const text = buffer.join('\n').trim();
        if (text) segments.push({ anchor: anchorPrefix(startLine, idx), text });
        buffer = [];
        bufferChars = 0;
      }
      return;
    }
    if (!buffer.length) startLine = idx + 1;
    buffer.push(line);
    bufferChars += line.length + 1;
    if (bufferChars >= maxSegmentChars) {
      const text = buffer.join('\n').trim();
      if (text) segments.push({ anchor: anchorPrefix(startLine, idx + 1), text });
      buffer = [];
      bufferChars = 0;
    }
  });
  if (buffer.length) {
    const text = buffer.join('\n').trim();
    if (text) segments.push({ anchor: anchorPrefix(startLine, lines.length), text });
  }
  return segments;
}

interface PdfParseFn {
  (bytes: Uint8Array, options?: {
    pagerender?: (pageData: { getTextContent: (opts?: { normalizeWhitespace?: boolean }) => Promise<{ items: Array<{ str: string; transform: number[] }> }> }) => Promise<string>;
  }): Promise<{ text: string; numpages: number }>;
}

/** PDF：逐页提取文字层（pdf.js，纯 JS；延迟 require——不影响应用启动速度）。
 * 扫描版页（无文字层）交给文字识别：渲染成图片走注入的 OcrFunction（PaddleOCR，2026-12-07 用户批准计划）；
 * 未装识别工具时如实报错/如实标注，不假装读出。 */
async function readLocalPdf(filePath: string, name: string, maxSegmentChars: number, ocr?: OcrFunction): Promise<ExtractResult> {
  const require_ = createRequire(import.meta.url);
  const pageTexts: string[] = []; // 下标 0 = 第 1 页
  try {
    const pdfParse = require_('pdf-parse/lib/pdf-parse.js') as PdfParseFn;
    // 不能直接给 Node 的 Buffer，要给一份普通 Uint8Array（2026-12-11 排查「PDF 解析失败：bad XRef entry」）：
    // pdf-parse 内含的老版 pdf.js 会把数据再复制一份，复制时用的是「同类型构造」——传入 Buffer，副本还是 Buffer，
    // 4KB 以下的 Buffer 从 Node 的共享内存池里切、可能落在池子中间；而它按位置读对象时用的是底层整块内存、
    // 丢掉了起始偏移，于是读错位——小 PDF 时好时坏（坏的时候报 bad XRef entry 或 Command token too long）。
    // 传普通 Uint8Array，副本独占一块内存，位置永远对。渲染页图（pdf-render.ts）本来就是 Uint8Array。
    const bytes = new Uint8Array(await fs.readFile(filePath));
    await pdfParse(bytes, {
      pagerender: async pageData => {
        const current = pageTexts.push('');
        const content = await pageData.getTextContent({ normalizeWhitespace: true });
        let last = NaN;
        let text = '';
        for (const item of content.items) {
          const y = item.transform[5];
          if (text && Math.abs(y - last) > 2) text += '\n';
          text += item.str;
          last = y;
        }
        pageTexts[current - 1] = text;
        return ''; // 文本由 pageTexts 统一处理，不再经 pdf.text 拼接
      },
    });
  } catch (error) {
    throw new Error(`PDF 解析失败：${(error as Error).message}`);
  }
  // 扫描版页判定：文字层几乎为空（低于阈值视为无有效文字层——目录页零星页码不算有字）
  const MIN_PAGE_CHARS = 20;
  const emptyPages = pageTexts.flatMap((text, i) => (text.trim().length < MIN_PAGE_CHARS ? [i + 1] : []));
  let note = '';
  if (emptyPages.length) {
    if (!ocr) {
      if (emptyPages.length === pageTexts.length) {
        throw new Error(`PDF 没有可提取的文字层（可能是扫描件），本机也没有装文字识别工具——装好 PaddleOCR 后即可直接读取扫描件。${missingToolHint(['paddleocr'])}`);
      }
      note = `第 ${emptyPages.join('、')} 页没有文字层且未装文字识别工具——这些页没有读取，其余页正常提取`;
    } else {
      const temp = await makeTempDir('mochannel-pdfocr-');
      try {
        const rendered = await renderPdfPages(filePath, emptyPages, temp);
        const results = await ocr(rendered.map(r => r.file));
        const textOfPage = new Map(rendered.map(r => [r.page, results.find(x => x.file === r.file) ?? null]));
        let ocrPages = 0;
        const failedPages: string[] = [];
        for (const pageNo of emptyPages) {
          const result = textOfPage.get(pageNo);
          const text = result && !result.error ? acceptedText(result) : '';
          if (text) {
            pageTexts[pageNo - 1] = text;
            ocrPages += 1;
          } else {
            failedPages.push(result?.error ? `页${pageNo}（${result.error}）` : `页${pageNo}（未读出文字）`);
          }
        }
        if (!ocrPages && emptyPages.length === pageTexts.length) {
          throw new Error(`扫描版 PDF 的文字识别没有读出内容${failedPages.length ? `：${failedPages.join('；')}` : ''}`);
        }
        note = ocrPages
          ? `${ocrPages}/${emptyPages.length} 页由文字识别读出（可能有错字）${failedPages.length ? `；未读出：${failedPages.join('；')}` : ''}`
          : `文字识别未读出任何页面内容${failedPages.length ? `：${failedPages.join('；')}` : ''}`;
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    }
  }
  const segments: TextSegment[] = [];
  for (const [i, text] of pageTexts.entries()) {
    const lines = text.split(/\r?\n/);
    segments.push(...groupLinesToSegments(lines, maxSegmentChars, (start, end) => `页${i + 1}·行${start}-${end}`));
  }
  if (!segments.length && !note) throw new Error('PDF 文字层提取到了，但没有解析出有效正文段落');
  const scanned = emptyPages.length === pageTexts.length;
  return { title: name, segments: capSegments(segments, 200), via: scanned ? 'local-pdf-ocr' : 'local-pdf', ...(note ? { note } : {}) };
}

/** Word .docx：mammoth 抽纯文本（表格/图片形状的内容不保真，如实按纯文本处理）；旧版 .doc 不支持。 */
async function readLocalDocx(filePath: string, name: string, maxSegmentChars: number): Promise<ExtractResult> {
  const require_ = createRequire(import.meta.url);
  let text: string;
  try {
    const mammoth = require_('mammoth') as { extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }> };
    text = (await mammoth.extractRawText({ buffer: await fs.readFile(filePath) })).value;
  } catch (error) {
    throw new Error(`Word 文档解析失败（注意：旧版 .doc 不支持，请另存为 .docx）：${(error as Error).message}`);
  }
  if (!text.trim()) throw new Error('Word 文档里没有提取到文字');
  const segments = groupLinesToSegments(text.split(/\r?\n/), maxSegmentChars, (start, end) => `段${start}-${end}`);
  if (!segments.length) throw new Error('Word 文档里没有解析出有效正文段落');
  return { title: name, segments: capSegments(segments, 200), via: 'local-docx' };
}

/** 本地文档 → 行号锚点文本段。图片/PDF/Word 各走各的读取器（由管线注入 ocr）。 */
export async function extractLocalDoc(filePath: string, maxSegmentChars = 1200, ocr?: OcrFunction): Promise<ExtractResult> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error('来源不是可读文件');
  if (stat.size > 8 * 1024 * 1024) throw new Error('本地文档超过 8MB，请先拆分后接入');
  const name = path.basename(filePath);
  if (isImageFile(name)) return readLocalImage(filePath, name, stat.size, ocr);
  if (/\.pdf$/i.test(name)) return readLocalPdf(filePath, name, maxSegmentChars, ocr);
  if (/\.docx$/i.test(name)) return readLocalDocx(filePath, name, maxSegmentChars);
  const raw = await fs.readFile(filePath, 'utf8');
  if (/\.html?$/i.test(name)) {
    const { title, segments } = htmlToSegments(raw, maxSegmentChars);
    return { title: title === '（无标题网页）' ? name : title, segments, via: 'local-file' };
  }
  const segments = groupLinesToSegments(raw.split(/\r?\n/), maxSegmentChars, (start, end) => `行${start}-${end}`);
  return { title: name, segments: capSegments(segments, 200), via: 'local-file' };
}

/**
 * 公众号文章页：正文在 id="js_content" 容器里，标题在 og:title。
 * 微信对一部分内容只返回「微信扫一扫可打开此内容」的壳页面——里面没有正文容器，只有页面自己的按钮文字。
 * 这种情况必须如实识别出来；把壳页面当正文送去甄别，会得到「操作提示和界面文案」这种完全错误的结论。
 */
function gzhArticle(raw: string): { title: string | null; body: string | null } {
  const title = decodeEntities((raw.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i)?.[1] ?? '').trim()).slice(0, 120);
  const at = raw.indexOf('id="js_content"');
  if (at < 0) return { title: title || null, body: null };
  const start = raw.lastIndexOf('<', at);
  const scriptAt = raw.indexOf('<script', at);
  return { title: title || null, body: raw.slice(start, scriptAt > at ? scriptAt : raw.length) };
}

/** 页面结构摘要：不返回整页 HTML，只给「标题 / 描述 / 小标题 / 可见段落 / 图片数量 / 结构线索」，供来源获取 agent 判断正文在哪。 */
export interface PageInspection {
  title: string;
  description: string;
  headings: string[];
  paragraphs: string[];
  images: number;
  hints: string[];
}

export function inspectHtml(raw: string): PageInspection {
  const generic = htmlToSegments(raw);
  const description = (raw.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i)?.[1] ?? '')
    .replace(/\\x0a/gi, '\n').replace(/\\x22/g, '"').slice(0, 4000);
  const headings = [...raw.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi)]
    .map(match => match[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).slice(0, 20);
  const hints: string[] = [];
  if (raw.includes('id="js_content"')) hints.push('有公众号文章正文容器（js_content）');
  if (raw.includes('picture_page_info_list')) hints.push('页面数据里有图片清单（picture_page_info_list）——这通常是「图片 + 文字」类公众号内容，文字常在 description 里');
  if (/微信扫一扫可打开此内容|请在微信客户端打开/.test(raw)) hints.push('页面提示需要在微信里打开');
  if (/该内容已被发布者删除|此内容因违规无法查看/.test(raw)) hints.push('页面提示内容已删除或不可查看');
  return {
    title: generic.title === '（无标题网页）' ? '' : generic.title,
    description,
    headings,
    paragraphs: generic.segments.slice(0, 15).map(segment => segment.text.slice(0, 600)),
    images: (raw.match(/<img[\s>]/gi) ?? []).length,
    hints,
  };
}

/**
 * 公众号「图文消息」（图片 + 文字，appmsg_type=9）：微信不在页面里渲染正文，而是把文字放在
 * meta description、把图片清单放在脚本数据 window.cgiDataNew.picture_page_info_list 里，由浏览器脚本画出来。
 * 页面里没有 id="js_content"，但内容是齐的——墨渠读得到文字，读不到图片里的字（没有识图能力）。
 */
function gzhPicturePost(raw: string): { title: string | null; text: string; images: string[] } | null {
  if (!raw.includes('picture_page_info_list')) return null;
  const title = decodeEntities((raw.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/i)?.[1] ?? '').trim()).slice(0, 120);
  const description = raw.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i)?.[1] ?? '';
  const text = description.replace(/\\x0a/gi, '\n').replace(/\\x22/g, '"').split('\n').map(line => line.trim()).filter(Boolean).join('\n');
  const images = [...new Set([...raw.matchAll(/cdn_url:\s*'([^']+)'/g)].map(match => match[1].trim()))]
    .filter(url => /^https?:\/\//.test(url)).slice(0, 50);
  return { title: title || null, text, images };
}

/** 网页 → 抓取 + 提取。signal 贯穿（硬中断家族铁律）。ocr：本机的图片文字识别；不传时图片里的文字读不到，说明里如实写明。 */
export async function extractWebPage(url: string, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch, ocr?: OcrFunction): Promise<ExtractResult> {
  const res = await fetchPublicHttp(url, { signal: signal ?? AbortSignal.timeout(30_000), headers: { 'user-agent': 'Mozilla/5.0 (MoChannel; family content ingest)' } }, fetchImpl);
  if (!res.ok) throw new Error(`网页抓取失败：HTTP ${res.status}（页面可能需要登录或已失效；若你的系统开着代理/防火墙，也可能被代理规则拦截——请确认浏览器能直接打开该页面）`);
  const contentType = res.headers.get('content-type') ?? '';
  if (!/text\/html|text\/plain|application\/xhtml|application\/xhtml\+xml/i.test(contentType)) {
    throw new Error(`不支持的内容类型：${contentType || '未知'}（仅处理网页与文本文档；视频请使用视频适配器）`);
  }
  const raw = await res.text();
  if (/text\/plain/i.test(contentType)) {
    const lines = raw.split(/\r?\n/);
    const segments: TextSegment[] = [];
    let text = '';
    let start = 1;
    lines.forEach((line, index) => {
      if (!text) start = index + 1;
      if (text && `${text}\n${line}`.length > 1200) {
        segments.push({ anchor: `行${start}-${index}`, text: text.trim() });
        text = '';
        start = index + 1;
      }
      text = text ? `${text}\n${line}` : line;
    });
    if (text.trim()) segments.push({ anchor: `行${start}-${lines.length}`, text: text.trim() });
    return { title: new URL(url).hostname, segments, via: 'web-fetch' };
  }
  if (new URL(url).hostname.toLowerCase() === 'mp.weixin.qq.com') {
    const article = gzhArticle(raw);
    if (article.body === null) {
      const removed = /该内容已被发布者删除|此内容因违规无法查看|内容已被删除/.test(raw);
      const post = removed ? null : gzhPicturePost(raw);
      if (post) {
        // 文字部分按段落成段（锚点与其他网页一致用「段落#n」）；图片里的文字用本机的文字识别读取（没有工具时如实说明）。
        const lead = post.images.length ? `这是一条图文消息：正文含 ${post.images.length} 张图片` : '';
        if (!post.text) {
          const only = await imageOnlyContent(post.images, '这条公众号内容只有图片，没有文字', ocr, signal, fetchImpl);
          return { title: post.title ?? '（无标题网页）', segments: only.segments, via: 'web-fetch', note: only.note };
        }
        const segments = post.text.split('\n').filter(Boolean).map((text, index) => ({ anchor: `段落#${index + 1}`, text }));
        return addImageText({ title: post.title ?? '（无标题网页）', segments, via: 'web-fetch' }, post.images, lead, ocr, signal, fetchImpl);
      }
      throw new Error(removed
        ? `微信没有把这篇文章的正文返回给墨渠（标题：${article.title ?? '未知'}）——这篇文章已被删除或不可查看`
        : `微信没有把这篇文章的正文返回给墨渠（标题：${article.title ?? '未知'}）——这类内容需要在微信里打开`);
    }
    const { segments } = htmlToSegments(article.body);
    const images = pageImageUrls(raw, article.body);
    if (!segments.length) {
      if (!images.length) throw new Error('这篇文章的正文是图片，墨渠读不到图片里的文字');
      const only = await imageOnlyContent(images, '这篇文章的正文是图片', ocr, signal, fetchImpl);
      return { title: article.title ?? '（无标题网页）', segments: only.segments, via: 'web-fetch', note: only.note };
    }
    return addImageText({ title: article.title ?? '（无标题网页）', segments, via: 'web-fetch' }, images, `这篇文章含 ${images.length} 张图片`, ocr, signal, fetchImpl);
  }
  const { title, segments } = htmlToSegments(raw);
  if (!segments.length) throw new Error('页面未提取到正文（可能是纯脚本渲染的应用页）');
  // 只取到几十个字的界面文字（按钮、提示、导航）时不当作正文：这类页面通常需要在客户端内打开，或正文由脚本加载。
  // 如实报错后，管线会让来源获取 agent 再判断一次正文在页面的哪一部分。
  const totalChars = segments.reduce((sum, segment) => sum + segment.text.replace(/\s+/g, '').length, 0);
  const description = (raw.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i)?.[1] ?? '').replace(/\s+/g, '');
  if (totalChars < 200 && (description.length >= 60 || /微信扫一扫可打开此内容|请在微信客户端打开/.test(raw))) {
    throw new Error(`页面只取到 ${totalChars} 字的界面文字，没有取到正文（标题：${title}）`);
  }
  const images = pageImageUrls(raw);
  return addImageText({ title, segments, via: 'web-fetch' }, images, `页面含 ${images.length} 张图片`, ocr, signal, fetchImpl);
}
