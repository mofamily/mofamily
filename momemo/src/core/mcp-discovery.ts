// MCP 配置自动发现：只读扫描本机已有配置，不启动 server、不联网、不写回配置。
// 数据纪律：只输出白名单元数据；env/headers/token 等敏感字段绝不进入返回值或诊断。
// 单文件/单 server 失败隔离；未知形状与损坏配置跳过并给出不含原文的诊断。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Stats } from 'node:fs';

export type McpScope = 'project' | 'user';
export type McpTransport = 'stdio' | 'sse' | 'streamable-http';
export type McpConfigSource = 'project' | 'cursor' | 'claude' | 'codex';

/** 可安全展示的 server 元数据；command/args 仅用于说明，不应直接用于执行。 */
export interface McpServerMetadata {
  name: string;
  command?: string;
  args: string[];
  transport: McpTransport;
  url?: string;
  sourcePath: string;
  scope: McpScope;
  source: McpConfigSource;
  /** 来源配置是否包含必要的连接信息；敏感 URL 被脱敏时为 false。 */
  complete: boolean;
}

export type McpDiscoveryDiagnosticCode =
  | 'invalid-root'
  | 'path-escape'
  | 'symlink-rejected'
  | 'not-a-file'
  | 'too-large'
  | 'unstable-file'
  | 'read-failed'
  | 'invalid-utf8'
  | 'invalid-json'
  | 'invalid-toml'
  | 'invalid-shape'
  | 'invalid-server'
  | 'invalid-name'
  | 'unsupported-transport'
  | 'incomplete-server'
  | 'sensitive-url'
  | 'sensitive-command'
  | 'duplicate-server';

/** 诊断不包含解析器原文、异常 message 或配置字段值。 */
export interface McpDiscoveryDiagnostic {
  code: McpDiscoveryDiagnosticCode;
  message: string;
  sourcePath: string;
  source: McpConfigSource;
  scope: McpScope;
  serverName?: string;
}

export interface McpDiscoveryResult {
  servers: McpServerMetadata[];
  diagnostics: McpDiscoveryDiagnostic[];
}

export interface McpDiscoveryOptions {
  /** 注入根目录；未提供时 project 取 cwd，home 按 platform 读取 HOME/USERPROFILE。 */
  roots?: {
    project?: string;
    home?: string;
  };
  /** projectRoot/homeDir 是 roots 的便捷别名，roots 优先。 */
  projectRoot?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** 单文件读取上限；默认 1 MiB，硬上限 8 MiB。 */
  maxFileBytes?: number;
}

interface SourceSpec {
  id: McpConfigSource;
  scope: McpScope;
  root: string;
  segments: string[];
  format: 'json' | 'toml';
}

type ParsedConfig =
  | { status: 'ok'; entries: Array<[string, unknown]> }
  | { status: 'error'; code: McpDiscoveryDiagnosticCode };

type ReadResult =
  | { status: 'ok'; text: string; sourcePath: string }
  | { status: 'missing' }
  | { status: 'error'; code: McpDiscoveryDiagnosticCode; sourcePath: string };

type NormalizeResult =
  | { status: 'ok'; server: McpServerMetadata; diagnostic?: McpDiscoveryDiagnosticCode }
  | { status: 'error'; code: McpDiscoveryDiagnosticCode; serverName?: string };

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_NAME_LENGTH = 128;
const MAX_COMMAND_LENGTH = 4096;
const MAX_URL_LENGTH = 4096;
const MAX_ARGS = 128;
const MAX_ARG_LENGTH = 4096;
const MAX_ARGS_LENGTH = 32 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SENSITIVE_KEY = /token|secret|passw(?:or)?d|authorization|credential|api[-_]?key|access[-_]?key|private[-_]?key|cookie|headers?/i;

const DIAGNOSTIC_MESSAGES: Record<McpDiscoveryDiagnosticCode, string> = {
  'invalid-root': '配置根目录无效或不可访问',
  'path-escape': '配置路径越过允许的根目录',
  'symlink-rejected': '配置路径包含符号链接，已拒绝读取',
  'not-a-file': '配置路径不是普通文件',
  'too-large': '配置文件超过读取大小上限',
  'unstable-file': '配置文件在读取过程中发生变化',
  'read-failed': '配置文件读取失败',
  'invalid-utf8': '配置文件不是有效的 UTF-8 文本',
  'invalid-json': 'JSON 配置损坏或无法解析',
  'invalid-toml': 'TOML 配置损坏或无法可靠解析',
  'invalid-shape': '配置不是受支持的 MCP 配置形状',
  'invalid-server': 'server 条目缺失或字段类型无效',
  'invalid-name': 'server 名称为空、过长或包含控制字符',
  'unsupported-transport': 'server transport 不受支持',
  'incomplete-server': 'server 缺少对应 transport 所需的连接信息',
  'sensitive-url': 'URL 含凭据、查询参数或片段，已脱敏且标记为不完整',
  'sensitive-command': 'command 疑似包含敏感赋值，已跳过',
  'duplicate-server': '同名 server 已由更高优先级来源提供',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function configuredRoot(value: string | undefined, fallback: string): string {
  return typeof value === 'string' && value.trim() ? path.resolve(value) : path.resolve(fallback);
}

function defaultHomeDir(platform: NodeJS.Platform): string {
  const preferred = platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  const alternate = platform === 'win32' ? process.env.HOME : process.env.USERPROFILE;
  for (const candidate of [preferred, alternate, os.homedir()]) {
    if (candidate && path.isAbsolute(candidate)) return path.resolve(candidate);
  }
  return path.resolve(os.homedir());
}

function configuredMaxBytes(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return DEFAULT_MAX_FILE_BYTES;
  return Math.min(value, MAX_FILE_BYTES);
}

function sourceSpecs(opts: McpDiscoveryOptions, platform: NodeJS.Platform): SourceSpec[] {
  const projectRoot = configuredRoot(opts.roots?.project ?? opts.projectRoot, process.cwd());
  const homeDir = configuredRoot(opts.roots?.home ?? opts.homeDir, defaultHomeDir(platform));
  return [
    { id: 'project', scope: 'project', root: projectRoot, segments: ['.mcp.json'], format: 'json' },
    { id: 'cursor', scope: 'user', root: homeDir, segments: ['.cursor', 'mcp.json'], format: 'json' },
    { id: 'claude', scope: 'user', root: homeDir, segments: ['.claude.json'], format: 'json' },
    { id: 'codex', scope: 'user', root: homeDir, segments: ['.codex', 'config.toml'], format: 'toml' },
  ];
}

/** 逐段 lstat，拒绝文件本身及中间目录的 symlink/junction。 */
async function inspectCandidate(
  root: string,
  candidate: string,
): Promise<{ status: 'ok'; stat: Stats } | { status: 'missing' } | { status: 'error'; code: McpDiscoveryDiagnosticCode }> {
  const relative = path.relative(root, candidate);
  if (!isInside(root, candidate)) return { status: 'error', code: 'path-escape' };

  let current = root;
  const segments = relative.split(path.sep).filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index]);
    let stat: Stats;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      return isMissing(error) ? { status: 'missing' } : { status: 'error', code: 'read-failed' };
    }
    if (stat.isSymbolicLink()) return { status: 'error', code: 'symlink-rejected' };
    if (index < segments.length - 1 && !stat.isDirectory()) return { status: 'error', code: 'not-a-file' };
    if (index === segments.length - 1) {
      if (!stat.isFile()) return { status: 'error', code: 'not-a-file' };
      return { status: 'ok', stat };
    }
  }
  return { status: 'error', code: 'not-a-file' };
}

/** O_NOFOLLOW + 有界读取 + 打开前后 stat，避免跟随链接和读取超大/变化中的文件。 */
async function readSourceText(source: SourceSpec, maxFileBytes: number): Promise<ReadResult> {
  const originalCandidate = path.resolve(source.root, ...source.segments);
  let root: string;
  try {
    root = await fs.realpath(source.root);
  } catch (error) {
    return isMissing(error)
      ? { status: 'missing' }
      : { status: 'error', code: 'invalid-root', sourcePath: originalCandidate };
  }

  let rootStat: Stats;
  try {
    rootStat = await fs.stat(root);
  } catch {
    return { status: 'error', code: 'invalid-root', sourcePath: originalCandidate };
  }
  if (!rootStat.isDirectory()) return { status: 'error', code: 'invalid-root', sourcePath: originalCandidate };

  const candidate = path.resolve(root, ...source.segments);
  const inspected = await inspectCandidate(root, candidate);
  if (inspected.status === 'missing') return { status: 'missing' };
  if (inspected.status === 'error') return { ...inspected, sourcePath: candidate };
  if (inspected.stat.size > maxFileBytes) return { status: 'error', code: 'too-large', sourcePath: candidate };

  try {
    const realCandidate = await fs.realpath(candidate);
    if (!isInside(root, realCandidate)) return { status: 'error', code: 'path-escape', sourcePath: candidate };
  } catch {
    return { status: 'error', code: 'read-failed', sourcePath: candidate };
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(candidate, flags);
  } catch (error) {
    return {
      status: 'error',
      code: errorCode(error) === 'ELOOP' ? 'symlink-rejected' : 'read-failed',
      sourcePath: candidate,
    };
  }

  try {
    // 打开后再复验一次：若中间目录在 open 前被换成链接，文件句柄可能已指向根外。
    const realOpenedPath = await fs.realpath(candidate);
    if (!isInside(root, realOpenedPath)) return { status: 'error', code: 'path-escape', sourcePath: candidate };

    const opened = await handle.stat();
    if (!opened.isFile()) return { status: 'error', code: 'not-a-file', sourcePath: candidate };
    if (opened.size > maxFileBytes) return { status: 'error', code: 'too-large', sourcePath: candidate };
    if (opened.dev !== inspected.stat.dev || opened.ino !== inspected.stat.ino) {
      return { status: 'error', code: 'unstable-file', sourcePath: candidate };
    }

    const buffer = Buffer.alloc(maxFileBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxFileBytes) return { status: 'error', code: 'too-large', sourcePath: candidate };

    const after = await handle.stat();
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      return { status: 'error', code: 'unstable-file', sourcePath: candidate };
    }

    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total));
      return { status: 'ok', text: text.replace(/^\uFEFF/, ''), sourcePath: candidate };
    } catch {
      return { status: 'error', code: 'invalid-utf8', sourcePath: candidate };
    }
  } catch {
    return { status: 'error', code: 'read-failed', sourcePath: candidate };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseJsonConfig(text: string): ParsedConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: 'error', code: 'invalid-json' };
  }
  if (!isRecord(parsed)) return { status: 'error', code: 'invalid-shape' };
  const servers = parsed.mcpServers ?? parsed.mcp_servers;
  if (!isRecord(servers)) return { status: 'error', code: 'invalid-shape' };
  return { status: 'ok', entries: Object.entries(servers) };
}

interface TomlServerTable {
  name: string;
  values: Record<string, unknown>;
}

/** 轻量 TOML 词法：只保留直接 mcp_servers.<name> 表，忽略 env/headers 等子表。 */
function splitTomlStatements(text: string): string[] | null {
  const statements: string[] = [];
  let buffer: string[] = [];
  let quote: '"' | "'" | null = null;
  let triple = false;
  let squareDepth = 0;
  let curlyDepth = 0;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      buffer.push(char);
      if (triple) {
        if (text.startsWith(quote.repeat(3), index)) {
          buffer.push(text[index + 1], text[index + 2]);
          quote = null;
          triple = false;
          index += 2;
        } else if (quote === '"' && char === '\\' && index + 1 < text.length) {
          buffer.push(text[index + 1]);
          index += 1;
        }
      } else if (quote === '"' && char === '\\' && index + 1 < text.length) {
        buffer.push(text[index + 1]);
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '#') {
      while (index + 1 < text.length && text[index + 1] !== '\n' && text[index + 1] !== '\r') index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      buffer.push(char);
      if (text.startsWith(char.repeat(3), index)) {
        buffer.push(text[index + 1], text[index + 2]);
        quote = char;
        triple = true;
        index += 2;
      } else {
        quote = char;
      }
      continue;
    }
    if (char === '[') squareDepth += 1;
    else if (char === ']') {
      squareDepth -= 1;
      if (squareDepth < 0) return null;
    } else if (char === '{') curlyDepth += 1;
    else if (char === '}') {
      curlyDepth -= 1;
      if (curlyDepth < 0) return null;
    }

    if (char === '\n' || char === '\r') {
      if (squareDepth === 0 && curlyDepth === 0) {
        const statement = buffer.join('').trim();
        if (statement) statements.push(statement);
        buffer = [];
      } else {
        buffer.push(' ');
      }
      continue;
    }
    buffer.push(char);
  }

  if (quote || squareDepth !== 0 || curlyDepth !== 0) return null;
  const statement = buffer.join('').trim();
  if (statement) statements.push(statement);
  return statements;
}

function parseTomlStringToken(text: string, start: number): { value: string; end: number } | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  let value = '';
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === quote) return { value, end: index + 1 };
    if (quote === "'" || char !== '\\') {
      const code = char.charCodeAt(0);
      if ((code < 0x20 && char !== '\t') || code === 0x7f) return null;
      value += char;
      index += 1;
      continue;
    }

    index += 1;
    if (index >= text.length) return null;
    const escaped = text[index];
    const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
    if (Object.prototype.hasOwnProperty.call(simple, escaped)) {
      value += simple[escaped];
      index += 1;
      continue;
    }
    if (escaped === 'u' || escaped === 'U') {
      const length = escaped === 'u' ? 4 : 8;
      const digits = text.slice(index + 1, index + 1 + length);
      if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(digits)) return null;
      const codePoint = Number.parseInt(digits, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
      value += String.fromCodePoint(codePoint);
      index += length + 1;
      continue;
    }
    return null;
  }
  return null;
}

function parseTomlDottedKey(text: string): string[] | null {
  const parts: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) return null;
    if (text[index] === '"' || text[index] === "'") {
      const token = parseTomlStringToken(text, index);
      if (!token) return null;
      parts.push(token.value);
      index = token.end;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(index));
      if (!match) return null;
      parts.push(match[0]);
      index += match[0].length;
    }
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index === text.length) return parts;
    if (text[index] !== '.') return null;
    index += 1;
    if (index === text.length) return null;
  }
  return parts;
}

function parseTomlValue(text: string): string | string[] | null {
  const raw = text.trim();
  if (!raw) return null;
  if (raw[0] === '"' || raw[0] === "'") {
    const token = parseTomlStringToken(raw, 0);
    return token && !raw.slice(token.end).trim() ? token.value : null;
  }
  if (raw[0] !== '[') return null;

  const values: string[] = [];
  let index = 1;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index])) index += 1;
    if (raw[index] === ']') return values;
    const token = parseTomlStringToken(raw, index);
    if (!token) return null;
    values.push(token.value);
    index = token.end;
    while (index < raw.length && /\s/.test(raw[index])) index += 1;
    if (raw[index] === ']') return values;
    if (raw[index] !== ',') return null;
    index += 1;
  }
  return null;
}

function assignmentIndex(statement: string): number {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < statement.length; index += 1) {
    const char = statement[index];
    if (quote) {
      if (quote === '"' && char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '=') {
      return index;
    }
  }
  return -1;
}

function parseTomlConfig(text: string): ParsedConfig {
  const statements = splitTomlStatements(text);
  if (!statements) return { status: 'error', code: 'invalid-toml' };

  const tables: TomlServerTable[] = [];
  const seenTables = new Set<string>();
  const knownKeys = new Set(['command', 'args', 'transport', 'type', 'url']);
  let current: TomlServerTable | null = null;
  let sawMcpRoot = false;

  for (const statement of statements) {
    if (statement.startsWith('[')) {
      const arrayTable = statement.startsWith('[[');
      if (arrayTable ? !statement.endsWith(']]') : !statement.endsWith(']')) {
        return { status: 'error', code: 'invalid-toml' };
      }
      const inner = statement.slice(arrayTable ? 2 : 1, arrayTable ? -2 : -1).trim();
      const tablePath = parseTomlDottedKey(inner);
      if (!tablePath) return { status: 'error', code: 'invalid-toml' };
      current = null;
      if (tablePath[0] !== 'mcp_servers') continue;
      sawMcpRoot = true;
      if (arrayTable || tablePath.length > 2) continue;
      if (tablePath.length === 2) {
        if (seenTables.has(tablePath[1])) return { status: 'error', code: 'invalid-toml' };
        seenTables.add(tablePath[1]);
        current = { name: tablePath[1], values: Object.create(null) as Record<string, unknown> };
        tables.push(current);
      }
      continue;
    }

    if (!current) continue;
    const equals = assignmentIndex(statement);
    if (equals < 0) return { status: 'error', code: 'invalid-toml' };
    const keyPath = parseTomlDottedKey(statement.slice(0, equals));
    if (!keyPath) return { status: 'error', code: 'invalid-toml' };
    if (keyPath.length !== 1 || !knownKeys.has(keyPath[0])) continue;
    const key = keyPath[0];
    if (Object.prototype.hasOwnProperty.call(current.values, key)) return { status: 'error', code: 'invalid-toml' };
    const value = parseTomlValue(statement.slice(equals + 1));
    if (value === null) return { status: 'error', code: 'invalid-toml' };
    current.values[key] = value;
  }

  if (!sawMcpRoot) return { status: 'error', code: 'invalid-shape' };
  return { status: 'ok', entries: tables.map(table => [table.name, table.values]) };
}

function normalizeTransport(value: string): McpTransport | null {
  switch (value.trim().toLowerCase()) {
    case 'stdio': return 'stdio';
    case 'sse': return 'sse';
    case 'http':
    case 'streamable-http':
    case 'streamable_http':
    case 'streamablehttp': return 'streamable-http';
    default: return null;
  }
}

function safeUrl(raw: string): { ok: true; url: string; redacted: boolean } | { ok: false } {
  if (!raw || raw.length > MAX_URL_LENGTH || CONTROL_CHARS.test(raw)) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false };
  const redacted = Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
  return { ok: true, url: `${parsed.origin}${parsed.pathname}`, redacted };
}

function sensitiveInlineValue(value: string): boolean {
  return (SENSITIVE_KEY.test(value) && /[:=]/.test(value))
    || /^Bearer\s+/i.test(value)
    || /["']?(?:authorization|api[-_]?key|token|password|secret)["']?\s*:/i.test(value);
}

/** 脱敏参数值只改变展示字符串；不把 env/headers 原文或 token 值带出。 */
function sanitizeArgs(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ARGS) return null;
  let totalLength = 0;
  for (const arg of raw) {
    if (typeof arg !== 'string' || arg.length > MAX_ARG_LENGTH || CONTROL_CHARS.test(arg)) return null;
    totalLength += arg.length;
  }
  if (totalLength > MAX_ARGS_LENGTH) return null;

  const args: string[] = [];
  let redactNext = false;
  for (const arg of raw) {
    if (redactNext) {
      args.push('[redacted]');
      redactNext = false;
      continue;
    }
    if (/^https?:\/\//i.test(arg)) {
      const parsed = safeUrl(arg);
      if (parsed.ok) {
        args.push(parsed.url);
        continue;
      }
    }
    const equals = arg.indexOf('=');
    if (equals > 0 && SENSITIVE_KEY.test(arg.slice(0, equals))) {
      args.push(`${arg.slice(0, equals + 1)}[redacted]`);
      continue;
    }
    if (sensitiveInlineValue(arg)) {
      args.push('[redacted]');
      continue;
    }
    if (SENSITIVE_KEY.test(arg) && /^(?:--?)?[A-Za-z][A-Za-z0-9_-]*$/.test(arg)) {
      args.push(arg);
      redactNext = true;
      continue;
    }
    args.push(arg);
  }
  return args;
}

function normalizeServer(name: string, raw: unknown, source: SourceSpec, sourcePath: string): NormalizeResult {
  const normalizedName = name.trim();
  if (!normalizedName || normalizedName.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(normalizedName)) {
    return { status: 'error', code: 'invalid-name' };
  }
  if (!isRecord(raw)) return { status: 'error', code: 'invalid-server', serverName: normalizedName };

  const args = sanitizeArgs(raw.args);
  if (args === null) return { status: 'error', code: 'invalid-server', serverName: normalizedName };

  let command: string | undefined;
  if (raw.command !== undefined) {
    if (typeof raw.command !== 'string') return { status: 'error', code: 'invalid-server', serverName: normalizedName };
    const value = raw.command.trim();
    if (value.length > MAX_COMMAND_LENGTH || CONTROL_CHARS.test(value)) {
      return { status: 'error', code: 'invalid-server', serverName: normalizedName };
    }
    if (value && SENSITIVE_KEY.test(value) && /(?:^|[\s;&])[^\s=]+\s*=/.test(value)) {
      return { status: 'error', code: 'sensitive-command', serverName: normalizedName };
    }
    const commandParts = value.split(/\s+/);
    for (let index = 1; index < commandParts.length; index++) {
      const part = commandParts[index];
      const sensitiveFlag = SENSITIVE_KEY.test(part) && /^(?:--?)?[A-Za-z][A-Za-z0-9_-]*$/.test(part);
      if (sensitiveFlag || sensitiveInlineValue(part)) {
        return { status: 'error', code: 'sensitive-command', serverName: normalizedName };
      }
    }
    if (value) command = value;
  }

  let parsedUrl: { url: string; redacted: boolean } | undefined;
  if (raw.url !== undefined) {
    if (typeof raw.url !== 'string') return { status: 'error', code: 'invalid-server', serverName: normalizedName };
    const value = safeUrl(raw.url.trim());
    if (!value.ok) return { status: 'error', code: 'invalid-server', serverName: normalizedName };
    parsedUrl = value;
  }

  let transport: McpTransport | null = null;
  const rawTransport = raw.transport ?? raw.type;
  if (rawTransport !== undefined) {
    if (typeof rawTransport !== 'string') return { status: 'error', code: 'unsupported-transport', serverName: normalizedName };
    transport = normalizeTransport(rawTransport);
    if (!transport) return { status: 'error', code: 'unsupported-transport', serverName: normalizedName };
  }
  transport ??= command ? 'stdio' : parsedUrl ? 'streamable-http' : null;
  if (!transport) return { status: 'error', code: 'invalid-server', serverName: normalizedName };

  const server: McpServerMetadata = {
    name: normalizedName,
    args,
    transport,
    sourcePath,
    scope: source.scope,
    source: source.id,
    complete: false,
  };
  if (transport === 'stdio') {
    if (!command) return { status: 'ok', server, diagnostic: 'incomplete-server' };
    server.command = command;
    server.complete = true;
    return { status: 'ok', server };
  }

  if (!parsedUrl) return { status: 'ok', server, diagnostic: 'incomplete-server' };
  server.url = parsedUrl.url;
  server.complete = !parsedUrl.redacted;
  return { status: 'ok', server, diagnostic: parsedUrl.redacted ? 'sensitive-url' : undefined };
}

/**
 * 发现本机常见 MCP 配置。优先级：project > Cursor > Claude > Codex；同名 server 首个有效条目获胜。
 * 缺失来源静默跳过；损坏/越界/超大来源返回诊断；任何情况下都不执行 command 或访问 url。
 */
export async function discoverMcpServers(opts: McpDiscoveryOptions = {}): Promise<McpDiscoveryResult> {
  const maxFileBytes = configuredMaxBytes(opts.maxFileBytes);
  const servers: McpServerMetadata[] = [];
  const diagnostics: McpDiscoveryDiagnostic[] = [];
  const seenNames = new Set<string>();

  const diagnose = (
    code: McpDiscoveryDiagnosticCode,
    source: SourceSpec,
    sourcePath: string,
    serverName?: string,
  ): void => {
    const diagnostic: McpDiscoveryDiagnostic = {
      code,
      message: DIAGNOSTIC_MESSAGES[code],
      sourcePath,
      source: source.id,
      scope: source.scope,
    };
    if (serverName) diagnostic.serverName = serverName;
    diagnostics.push(diagnostic);
  };

  for (const source of sourceSpecs(opts, opts.platform ?? process.platform)) {
    const read = await readSourceText(source, maxFileBytes);
    if (read.status === 'missing') continue;
    if (read.status === 'error') {
      diagnose(read.code, source, read.sourcePath);
      continue;
    }

    const parsed = source.format === 'json' ? parseJsonConfig(read.text) : parseTomlConfig(read.text);
    if (parsed.status === 'error') {
      diagnose(parsed.code, source, read.sourcePath);
      continue;
    }

    for (const [name, raw] of parsed.entries) {
      const normalized = normalizeServer(name, raw, source, read.sourcePath);
      if (normalized.status === 'error') {
        diagnose(normalized.code, source, read.sourcePath, normalized.serverName);
        continue;
      }
      if (seenNames.has(normalized.server.name)) {
        diagnose('duplicate-server', source, read.sourcePath, normalized.server.name);
        continue;
      }
      seenNames.add(normalized.server.name);
      servers.push(normalized.server);
      if (normalized.diagnostic) diagnose(normalized.diagnostic, source, read.sourcePath, normalized.server.name);
    }
  }

  return { servers, diagnostics };
}
