// 墨库扫描源配置（V17 配置化）：多扫描源（名称/根目录/忽略规则/启停/路径前缀）。
// 存 dataDir/kb-settings.json；MOKB_DOCS_ROOT 环境变量覆盖默认源 root（service/壳一致）。
// 兼容纪律：**第一个源 prefix=''**（doc_path 与旧版单源完全一致——存量 kb.db/graph 零迁移），
// 追加源 prefix=name（doc_path = `<name>/<相对路径>`，project 维度自动按源分组）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import { DEFAULT_IGNORES } from './scanner.ts';

export interface KbSource {
  /** 源显示名（设置页可改；不影响 doc_path——doc_path 用建源时定死的 prefix）。 */
  name: string;
  /** 扫描根目录（绝对路径；V19：目录或单个可读文本文件）。 */
  root: string;
  /** 源类型：dir=目录递归（忽略规则生效）；file=单文件源（清单只含该文件）。 */
  type: 'dir' | 'file';
  /** 忽略规则：目录名或相对路径前缀（仅 dir 类型生效）。 */
  ignores: string[];
  /** 启停（停用源不扫描不检索，已入库数据保留）。 */
  enabled: boolean;
  /** doc_path 前缀（''=无前缀；追加源=name，建源时定死，改名不变）。 */
  prefix: string;
  /** 源级分片覆盖（V19）：只覆盖给出的键，缺省继承全局默认。 */
  chunking?: ChunkingOverride;
}

export interface KbSettings {
  sources: KbSource[];
  /** 全局分片配置（V19 专业化）：格式白名单/字符片长/重叠/最小片长/标题级别。 */
  chunking: ChunkingConfig;
  /** 系统通知开关（V19）：扫描/检索完成弹系统通知；页内 toast 恒开。 */
  notifyEnabled: boolean;
  // agent 增强标注（2026-12-08 用户定案）：无手拨开关——扫描收尾探测墨坊在线状态
  // （registry 心跳 TTL 内即在线），在线自动增强标注、离线跳过留痕；状态实时反映墨坊。
}

/** 分片配置（V19 多格式 + 专业化）：切分永远确定性（结构边界 → 段落 → 字符降级，可回溯
 * 原文行号，零幻觉）；重叠保证边界语义完整；agent 只做增强标注不做切分（后续版本）。 */
export interface ChunkingConfig {
  /** 允许入片的扩展名（小写、含点）；'.md' 恒启用（知识主体），其余格式开关在此。 */
  extensions: string[];
  /** 单片最大字符数（超过才降级切；按字符不按行——中文/代码行密度差异大）。 */
  maxChunkChars: number;
  /** 相邻片重叠字符数（0=关；仅长度降级切分生效，结构切分天然沿语义边界）。 */
  overlapChars: number;
  /** 最小片长（字符）：低于阈值的段落片并入相邻片。 */
  minChunkChars: number;
  /** Markdown 标题切分最深级别（1-6），更深级标题并入上级内容；仅 .md 生效。 */
  headingLevel: number;
}

export const DEFAULT_CHUNKING: ChunkingConfig = {
  extensions: ['.md', '.txt'],
  maxChunkChars: 2000,
  overlapChars: 200,
  minChunkChars: 100,
  headingLevel: 6,
};

/** 源级分片覆盖：仅覆盖给出的键。 */
export type ChunkingOverride = Partial<Pick<ChunkingConfig, 'extensions' | 'maxChunkChars' | 'overlapChars' | 'minChunkChars' | 'headingLevel'>>;

/** 扩展名清单归一：小写、带点、去重；'.md' 恒启用。 */
function normalizeExtensions(value: unknown): string[] {
  const list = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string' ? value.split(',') : [];
  const cleaned = [...new Set(list
    .map(v => v.trim().toLowerCase())
    .filter(Boolean)
    .map(v => (v.startsWith('.') ? v : `.${v}`))
    .filter(v => /^\.[a-z0-9]+$/.test(v)))];
  // 规范顺序：.md 恒排首位（确定性），其余保持输入序
  return ['.md', ...cleaned.filter(e => e !== '.md')];
}

function normalizeChunking(value: unknown): ChunkingConfig {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const d = DEFAULT_CHUNKING;
  // 旧参数迁移：maxChunkLines（行，V18）→ maxChunkChars ≈ 行×40
  const legacyLines = Number(raw.maxChunkLines);
  const legacyChars = Number.isFinite(legacyLines) && raw.maxChunkChars === undefined ? legacyLines * 40 : undefined;
  const maxRaw = Number(raw.maxChunkChars ?? legacyChars);
  const max = Number.isFinite(maxRaw) && maxRaw >= 200 && maxRaw <= 1_000_000 ? Math.floor(maxRaw) : d.maxChunkChars;
  const ovRaw = Number(raw.overlapChars);
  const overlap = Number.isFinite(ovRaw) && ovRaw >= 0 && ovRaw <= Math.floor(max / 3) ? Math.floor(ovRaw) : d.overlapChars;
  const mnRaw = Number(raw.minChunkChars);
  const min = Number.isFinite(mnRaw) && mnRaw >= 0 && mnRaw <= 100_000 ? Math.floor(mnRaw) : d.minChunkChars;
  const hRaw = Number(raw.headingLevel);
  return {
    extensions: raw.extensions === undefined ? [...d.extensions] : normalizeExtensions(raw.extensions),
    maxChunkChars: max,
    overlapChars: overlap,
    minChunkChars: min,
    headingLevel: Number.isInteger(hRaw) && hRaw >= 1 && hRaw <= 6 ? hRaw : d.headingLevel,
  };
}

/** 源级分片覆盖归一（V19）：只收已知键、逐项钳制；空对象返回 undefined（继承全局）。 */
function normalizeOverride(value: unknown): ChunkingOverride | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const d = DEFAULT_CHUNKING;
  const out: ChunkingOverride = {};
  const num = (v: unknown, lo: number, hi: number, fallback: number): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : fallback;
  };
  if (raw.extensions !== undefined) out.extensions = normalizeExtensions(raw.extensions);
  if (raw.maxChunkChars !== undefined) out.maxChunkChars = num(raw.maxChunkChars, 200, 1_000_000, d.maxChunkChars);
  if (raw.overlapChars !== undefined) out.overlapChars = num(raw.overlapChars, 0, Math.floor((out.maxChunkChars ?? d.maxChunkChars) / 3), d.overlapChars);
  if (raw.minChunkChars !== undefined) out.minChunkChars = num(raw.minChunkChars, 0, 100_000, d.minChunkChars);
  if (raw.headingLevel !== undefined) {
    const h = Number(raw.headingLevel);
    if (Number.isInteger(h) && h >= 1 && h <= 6) out.headingLevel = h;
  }
  return Object.keys(out).length ? out : undefined;
}

const DOCS_ROOT_DEFAULT = 'G:\\15_mofamily\\docs';

/** prefix 清洗：非空、不含路径分隔符与冒号（doc_path 唯一性依赖它）；非法回落 name。 */
function safePrefix(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return fallback;
  if (/[\\/:*?"<>|]/.test(text)) return fallback;
  return text;
}

function toBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1) return true;
  if (value === 'false' || value === 0) return false;
  return fallback;
}

/** 任意输入 → 合法设置（缺失/非法逐项回落默认，绝不抛错卡启动——家族 settings 同款纪律）。 */
export function normalizeKbSettings(input: unknown = {}, env: NodeJS.ProcessEnv = process.env): KbSettings {
  const hasSourcesKey = Array.isArray((input as { sources?: unknown })?.sources);
  const rawSources = hasSourcesKey ? (input as { sources: unknown[] }).sources : [];
  const sources: KbSource[] = [];
  const usedPrefixes = new Set<string>();
  for (const item of rawSources) {
    if (!item || typeof item !== 'object') continue;
    const src = item as Record<string, unknown>;
    const root = typeof src.root === 'string' ? src.root.trim() : '';
    if (!root || !path.isAbsolute(root)) continue; // root 缺失/相对路径的源丢弃
    const name = typeof src.name === 'string' && src.name.trim() ? src.name.trim() : path.basename(root);
    const ignoresRaw = Array.isArray(src.ignores)
      ? src.ignores.filter((v): v is string => typeof v === 'string' && !!v.trim()).map(v => v.trim())
      : typeof src.ignores === 'string'
        ? src.ignores.split(',').map(v => v.trim()).filter(Boolean)
        : [...DEFAULT_IGNORES];
    // prefix 是源的持久化身份（已入库的 doc_path 前缀），不能按位置重新推导：
    // 否则删掉默认源后，下一个源会被静默提成无前缀源，存量 doc_path 全部失配。
    // 只有"旧配置没有 prefix 字段"才做一次兼容：首源 → ''，其余 → name。
    let prefix: string;
    if (typeof src.prefix === 'string' && !src.prefix.trim()) prefix = ''; // 显式默认源
    else if (typeof src.prefix === 'string') prefix = safePrefix(src.prefix, name); // 显式前缀原样保留
    else prefix = sources.length === 0 && !usedPrefixes.has('') ? '' : safePrefix(name, name);
    if (prefix === '' && usedPrefixes.has('')) prefix = safePrefix(name, name); // 默认源只能有一个
    while (usedPrefixes.has(prefix)) prefix = `${prefix}-2`; // 兜底去重
    usedPrefixes.add(prefix);
    sources.push({
      name,
      root,
      type: src.type === 'file' ? 'file' : 'dir',
      ignores: ignoresRaw.length ? ignoresRaw : [...DEFAULT_IGNORES],
      enabled: toBool(src.enabled, true),
      prefix,
      chunking: normalizeOverride(src.chunking),
    });
  }
  // 兜底 docs 源：仅当输入完全没有 sources 键（首启引导前）或全无效时注入；
  // 显式 sources: [] = 用户删光了源（V19 首启引导语义，尊重之，不得傀儡复活）
  if (!sources.length && !(hasSourcesKey && rawSources.length === 0)) {
    sources.push({
      name: 'docs',
      root: env.MOKB_DOCS_ROOT ?? DOCS_ROOT_DEFAULT,
      type: 'dir',
      ignores: [...DEFAULT_IGNORES],
      enabled: true,
      prefix: '',
    });
  }
  return { sources, chunking: normalizeChunking((input as { chunking?: unknown })?.chunking), notifyEnabled: toBool((input as { notifyEnabled?: unknown })?.notifyEnabled, true) };
}

export function kbSettingsFile(dataDir: string): string {
  return path.join(dataDir, 'kb-settings.json');
}

export async function readKbSettings(file: string, env: NodeJS.ProcessEnv = process.env): Promise<KbSettings> {
  try {
    return normalizeKbSettings(JSON.parse(await fs.readFile(file, 'utf8')), env);
  } catch {
    return normalizeKbSettings({}, env); // 无配置文件/坏 JSON → 默认单源
  }
}

export async function writeKbSettings(file: string, settings: KbSettings): Promise<KbSettings> {
  const normalized = normalizeKbSettings(settings);
  await atomicWrite(file, JSON.stringify(normalized, null, 2));
  return normalized;
}

/** docPath（可能带 prefix）→ 所属源；找不到返回 null。显式前缀最长匹配，无命中落 prefix='' 的默认源。 */
export function sourceOfDoc(docPath: string, sources: KbSource[]): KbSource | null {
  const explicit = sources
    .filter(s => s.prefix !== '' && docPath.startsWith(`${s.prefix}/`))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  if (explicit) return explicit;
  return sources.find(s => s.prefix === '') ?? null;
}
