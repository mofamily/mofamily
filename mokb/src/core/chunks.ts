// 分节算法（V19 专业化）：文本 → 分片（与 zg 分片对齐的元数据形态）。
// 分片键纪律（实现指南 #2）：hash(doc_path#标题链#同标题链出现序号)——
//   doc_path 已含数据源前缀（数据源身份）；标题链 = H1::H2::H3 的完整路径（不含序号）；
//   序号按"同一标题链"计数（不是按级别全局计数）——在前面插入一个不同标题的章节，
//   后面所有分片的 id 都不变；只有插入同名章节才会让其后同路径的重复项序号后移（内容本身的歧义）。
//   section 重命名 = 新分片（历史不丢，M4 建 supersedes 边）。
// 确定性纪律：切分永远确定性、可回溯原文行号、零幻觉；LLM/agent 只做增强标注不做切分。
// V19 语义完整性三重保障：
//   ① 切分器按格式自动匹配，沿结构边界下刀（md 标题 / 代码定义块 / json-yaml 顶层 key / 空行段落）；
//   ② 长度降级切分带 overlapChars 重叠——边界处语义至少在一片中完整（结构切分不重叠）；
//   ③ 每片记录原文起止行号，可随时回溯全文。
// 参数全部按字符计（中文一行 ≈ 30 字符、代码一行 ≈ 120 字符，按行配是 V18 的不专业旧账）。

import { createHash } from 'node:crypto';
import path from 'node:path';

/** 分片标识算法版本（2026-12-09 #3）：版本变化触发一次性全量重建，避免 hash 未变时旧 id 残留。 */
export const CHUNK_ID_VERSION = 2;
/** kb.db settings 键：记录当前库已按哪个版本重建过分片 id。 */
export const CHUNK_ID_SETTING_KEY = 'chunk_id_version';

export interface ChunkDraft {
  id: string;
  doc_path: string;
  section: string;
  content: string;
  line_start: number;
  line_end: number;
}

/** 分片 id：sha1(path#section#序号) 截 24 hex（确定性、可重现）。 */
function chunkId(docPath: string, section: string, index: number): string {
  return createHash('sha1').update(`${docPath}#${section}#${index}`, 'utf8').digest('hex').slice(0, 24);
}

/** 草稿 → 分片 id（快照 diff 重建新 id 集用）。 */
export function chunkIdOf(draft: ChunkDraft): string {
  return draft.id;
}

/** 文档类型（按扩展名）——T2.3 过滤维度（文档类型 + 时间范围的"类型"那一半）。
 * 分类口径固定、纯函数、可测：markdown / code / config / text / pdf / other。 */
export function docTypeOf(docPath: string): string {
  const ext = path.extname(docPath).toLowerCase();
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.txt') return 'text';
  if (ext === '.pdf') return 'pdf';
  if (['.json', '.yaml', '.yml', '.toml', '.ini', '.properties'].includes(ext)) return 'config';
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.java', '.kt', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.sql', '.sh', '.ps1'].includes(ext)) return 'code';
  return 'other';
}

export interface SplitOptions {
  /** 单片最大字符数（默认 2000）——超过才降级切。 */
  maxChunkChars?: number;
  /** 相邻片重叠字符数（默认 200；仅长度降级切分生效——结构切分天然沿语义边界）。 */
  overlapChars?: number;
  /** 最小片长（字符，默认 100）：低于阈值的段落片并入相邻片（仅段落切分；结构片保持完整性）。 */
  minChunkChars?: number;
  /** Markdown 标题切分最深级别（1-6，默认 6）——仅 .md 生效。 */
  headingLevel?: number;
}

interface ResolvedOptions { max: number; overlap: number; min: number; headingLevel: number }

function resolveOpts(o: SplitOptions = {}): ResolvedOptions {
  const max = Math.max(200, Math.floor(o.maxChunkChars ?? 2000));
  const overlap = Math.min(Math.max(0, Math.floor(o.overlapChars ?? 200)), Math.floor(max / 3));
  return { max, overlap, min: Math.max(0, Math.floor(o.minChunkChars ?? 100)), headingLevel: Math.min(6, Math.max(1, Math.floor(o.headingLevel ?? 6))) };
}

// ── 行块工具（行号回溯的基础：一切片都是原文行区间 [s, e)）──

function charsOf(lines: string[], s: number, e: number): number {
  let n = 0;
  for (let i = s; i < e; i++) n += lines[i].length + 1;
  return n - 1;
}

/** 块内出片回调收集器：统一 trim、跳空、section/id 回填（'(top)' 单片 / '(body)@n' 多片）。 */
class Emitter {
  private readonly docPath: string;
  private readonly lineOffset: number;
  private parts: Array<{ s: number; e: number; lines: string[] }> = [];

  constructor(docPath: string, lineOffset: number) {
    this.docPath = docPath;
    this.lineOffset = lineOffset;
  }

  push(s: number, e: number, lines: string[]): void {
    const text = lines.slice(s, e).join('\n').trim();
    if (text) this.parts.push({ s, e, lines });
  }

  /** minChunkChars：过短的段落片并入前一片（仅段落切分调用）。 */
  mergeShort(min: number): void {
    const merged: Array<{ s: number; e: number; lines: string[] }> = [];
    for (const p of this.parts) {
      const prev = merged[merged.length - 1];
      const len = p.e > p.s ? p.lines.slice(p.s, p.e).join('\n').trim().length : 0;
      if (prev && len < min) {
        prev.e = p.e; // 并入前片（行区间连续或含空行都成立）
      } else {
        merged.push({ ...p });
      }
    }
    this.parts = merged;
  }

  draft(sectionName: (seq: number, total: number) => string): ChunkDraft[] {
    const total = this.parts.length;
    return this.parts.map((p, seq) => {
      const section = sectionName(seq, total);
      return {
        id: chunkId(this.docPath, section, seq),
        doc_path: this.docPath,
        section,
        content: p.lines.slice(p.s, p.e).join('\n').trim(),
        line_start: p.s + this.lineOffset + 1,
        line_end: p.e + this.lineOffset,
      };
    });
  }
}

/** 固定字符预算 + 重叠切一个行块（长度降级核心；确定性）。 */
function sliceByChars(em: Emitter, lines: string[], s: number, e: number, max: number, overlap: number): void {
  let start = s;
  while (start < e) {
    let i = start + 1;
    while (i < e && charsOf(lines, start, i) < max) i++;
    if (i === start + 1 && charsOf(lines, start, Math.min(i + 1, e)) > max * 4) i = Math.min(i + 1, e); // 单行超长也放行
    em.push(start, i, lines);
    if (i >= e) break;
    // 回退 overlap 对应行数（至少 1 行，不超过本片头）
    let back = i - 1;
    let acc = 0;
    while (back > start && acc < overlap) { acc += lines[back].length + 1; back--; }
    start = Math.max(back, start + 1);
  }
}

/** 文本三级降级（.txt / 未知格式）：空行段落 → 字符预算组段 → 单段超限固定字符+重叠切。 */
export function splitTextIntoChunks(docPath: string, content: string, options: SplitOptions = {}, lineOffset = 0): ChunkDraft[] {
  const { max, overlap, min } = resolveOpts(options);
  const lines = content.split(/\r?\n/);
  // 段落边界：连续非空行块 [s, e)
  const paras: Array<[number, number]> = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') {
      if (start >= 0 && i > start) paras.push([start, i]);
      start = -1;
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0 && lines.length > start) paras.push([start, lines.length]);
  if (!paras.length) return [];

  const em = new Emitter(docPath, lineOffset);
  // 贪心组段：相邻段落合并到 ≤ max 字符（单段超限在出片阶段固定字符+重叠切）
  let gs = paras[0][0];
  let ge = paras[0][1];
  const groups: Array<[number, number]> = [];
  for (let k = 1; k < paras.length; k++) {
    const [s, e] = paras[k];
    if (charsOf(lines, gs, e) <= max) ge = e;
    else { groups.push([gs, ge]); gs = s; ge = e; }
  }
  groups.push([gs, ge]);
  for (const [s, e] of groups) {
    if (charsOf(lines, s, e) <= max) em.push(s, e, lines);
    else sliceByChars(em, lines, s, e, max, overlap);
  }
  em.mergeShort(min);
  return em.draft((seq, total) => total === 1 ? '(top)' : `(body)@${seq + 1}`);
}

/** Markdown（.md）：标题结构切分（围栏内 # 不切、headingLevel 限制级别）；
 * 标题片超 max → 片内固定字符+重叠降级；无可用标题 → 段落降级（单片仍叫 '(top)' 兼容旧键）。 */
export function splitMarkdownIntoChunks(docPath: string, content: string, options: SplitOptions = {}): ChunkDraft[] {
  const opts = resolveOpts(options);
  const lines = content.split(/\r?\n/);
  // 剥 frontmatter（仅当首行是 ---）
  let startLine = 0;
  if (lines[0]?.trim() === '---') {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { startLine = i + 1; break; }
    }
  }

  const headings: Array<{ line: number; level: number; title: string }> = [];
  let inFence = false;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (!inFence) {
      const m = /^(#{1,6})\s+(.*)$/.exec(line);
      if (m && m[1].length <= opts.headingLevel) headings.push({ line: i, level: m[1].length, title: m[2].trim() });
    }
  }

  // 三级降级：无（可用）标题 → 段落 → 固定字符（单片仍叫 '(top)'）
  if (!headings.length) {
    const body = lines.slice(startLine).join('\n');
    const fallback = splitTextIntoChunks(docPath, body, options, startLine);
    return fallback.length === 1
      ? [{ ...fallback[0], section: '(top)', id: chunkId(docPath, '(top)', 0) }]
      : fallback;
  }

  const chunks: ChunkDraft[] = [];
  // 同一标题链的出现次数（按 path 计数，不按 level 全局计数）
  const siblings = new Map<string, number>();
  const pathOf = (idx: number): string => {
    const parts: string[] = [];
    let level = headings[idx].level;
    for (let j = idx; j >= 0; j--) {
      if (headings[j].level <= level) { parts.unshift(headings[j].title); level = headings[j].level - 1; }
    }
    return parts.join('::');
  };

  // 首标题前的引言（超限同标题片降级）
  if (headings[0].line > startLine) {
    const introLines = lines.slice(startLine, headings[0].line);
    const em = new Emitter(docPath, startLine);
    if (charsOf(introLines, 0, introLines.length) <= opts.max) em.push(0, introLines.length, introLines);
    else sliceByChars(em, introLines, 0, introLines.length, opts.max, opts.overlap);
    for (const d of em.draft(() => '(intro)')) chunks.push(d);
  }

  for (let k = 0; k < headings.length; k++) {
    const h = headings[k];
    const end = k + 1 < headings.length ? headings[k + 1].line : lines.length;
    const bodyLines = lines.slice(h.line, end);
    if (!bodyLines.join('\n').trim()) continue;
    const headingPath = pathOf(k);
    const seq = (siblings.get(headingPath) ?? 0) + 1;
    siblings.set(headingPath, seq);
    const sectionPath = `${headingPath}@${seq}`;
    // 结构片完整性优先：不超限整片出；超限才片内降级（带重叠）
    // id 只由 (doc_path, 标题链, 出现序号) 决定——不再含全局标题下标 k，插入章节不会让后面的 id 漂移
    if (charsOf(bodyLines, 0, bodyLines.length) <= opts.max) {
      chunks.push({
        id: chunkId(docPath, headingPath, seq),
        doc_path: docPath,
        section: sectionPath,
        content: bodyLines.join('\n').trim(),
        line_start: h.line + 1,
        line_end: end,
      });
    } else {
      const em = new Emitter(docPath, h.line);
      sliceByChars(em, bodyLines, 0, bodyLines.length, opts.max, opts.overlap);
      em.draft((seqN, totalN) => totalN === 1 ? sectionPath : `${sectionPath}#${seqN + 1}`).forEach((d, seqN) => {
        // 超长章节的子片：section 带 #N，id 的序号位用子片序号（不再用 k*100+seqN 拼接）
        chunks.push({ ...d, id: chunkId(docPath, d.section, seqN + 1) });
      });
    }
  }
  return chunks;
}

// ── V19 按格式切分器矩阵 ──

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.java', '.go', '.rs', '.c', '.h', '.cpp', '.cs', '.rb', '.php', '.kt', '.swift', '.sql', '.sh', '.bat', '.ps1']);
const STRUCTURED_EXTS = new Set(['.json', '.yaml', '.yml']);

/** 顶层定义行启发式（缩进 0 的函数/类/类型等定义——代码块边界）。 */
const CODE_DEF_RE = /^(export )?(default )?(async )?(function\*? |class |interface |type |enum |def |fn |func |struct |impl |trait |public |private |protected |CREATE TABLE|create table)/;

/** 代码文件：顶层定义块切分 → 块内超限固定字符+重叠降级；无定义行 → 段落降级。 */
export function splitCodeIntoChunks(docPath: string, content: string, options: SplitOptions = {}): ChunkDraft[] {
  const opts = resolveOpts(options);
  const lines = content.split(/\r?\n/);
  const bounds: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    if (!lines[i].startsWith(' ') && !lines[i].startsWith('\t') && CODE_DEF_RE.test(lines[i])) bounds.push(i);
  }
  if (bounds.length === 0 || bounds[0] !== 0) bounds.unshift(0); // 文件头（imports/注释）单独一块
  if (bounds.length <= 1) return splitTextIntoChunks(docPath, content, options);

  const em = new Emitter(docPath, 0);
  for (let k = 0; k < bounds.length; k++) {
    const s = bounds[k];
    const e = k + 1 < bounds.length ? bounds[k + 1] : lines.length;
    if (!lines.slice(s, e).join('\n').trim()) continue;
    if (charsOf(lines, s, e) <= opts.max) em.push(s, e, lines);
    else sliceByChars(em, lines, s, e, opts.max, opts.overlap);
  }
  return em.draft((seq, total) => total === 1 ? '(top)' : `(code)@${seq + 1}`);
}

/** 结构化文件（json/yaml）：顶层 key 行边界（一片一 key）；坏结构/无 key → 段落降级。 */
export function splitStructuredIntoChunks(docPath: string, content: string, options: SplitOptions = {}): ChunkDraft[] {
  const opts = resolveOpts(options);
  const lines = content.split(/\r?\n/);
  const bounds: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    // json 顶层 key（缩进 1-2 的 "key":）与 yaml 顶层 key（缩进 0 的 key:）
    if (/^ {1,2}"[^"]+"\s*:/.test(lines[i]) || /^[^\s#\-}[{][^:]*:\s*($|\s)/.test(lines[i])) bounds.push(i);
  }
  if (bounds.length <= 1) return splitTextIntoChunks(docPath, content, options);
  const em = new Emitter(docPath, 0);
  for (let k = 0; k < bounds.length; k++) {
    const s = bounds[k];
    const e = k + 1 < bounds.length ? bounds[k + 1] : lines.length;
    if (!lines.slice(s, e).join('\n').trim()) continue;
    if (charsOf(lines, s, e) <= opts.max) em.push(s, e, lines);
    else sliceByChars(em, lines, s, e, opts.max, opts.overlap);
  }
  return em.draft((seq, total) => total === 1 ? '(top)' : `(key)@${seq + 1}`);
}

/** 统一入口：按扩展名分发切分器（md=标题结构 / 代码=定义块 / json-yaml=顶层 key / 其他=段落）。 */
export function splitDocumentIntoChunks(docPath: string, content: string, ext: string, options: SplitOptions = {}): ChunkDraft[] {
  const e = ext.toLowerCase();
  if (e === '.md' || e === '.markdown') return splitMarkdownIntoChunks(docPath, content, options);
  if (CODE_EXTS.has(e)) return splitCodeIntoChunks(docPath, content, options);
  if (STRUCTURED_EXTS.has(e)) return splitStructuredIntoChunks(docPath, content, options);
  return splitTextIntoChunks(docPath, content, options);
}
