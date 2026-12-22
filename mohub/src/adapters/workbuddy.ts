// WorkBuddyAdapter —— 墨枢状态聚合的第一条适配线（v1 核心）。
// 数据源（调研 R1/R5 实探结论，docs/mohub/dev/调研-R1-R5-实探结论.md）：
//   会话：~/.workbuddy/workbuddy.db（SQLite，sessions 表，只读）
//   项目名：~/.workbuddy/workspace-display-names.json
//   运行状态：~/.workbuddy/sessions/<pid>.json（心跳：lastHeartbeat < 30s = 运行中，cwd = 当前项目）
// SQLite 读取用 sql.js（WASM，墨桥同款）——零原生模块，无 Electron ABI 问题。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs, { type SqlJsStatic } from 'sql.js';
// FamilyAdapter 等是纯类型（interface）——必须 import type，否则运行时导出不存在。
import type {
  FamilyAdapter, ProbeResult, SessionSummary, AgentStatus,
  DispatchCommand, DispatchOutcome, WriteResult, SkillPack,
} from '@mofamily/kernel';
import { atomicWrite, normalizeMemoryEntry, readOwnerBlocks, upsertOwnerBlock, type MemoryEntry } from '@mofamily/kernel';
import { dispatchToWorkbuddy, type DispatchHost } from '../service/dispatch-engine.ts';
import { dataDir } from '../service/storage.ts';
import { ExternalSkills } from '../service/skills-store.ts';

/** WorkBuddy 各部分路径（支持测试注入根目录）。 */
export interface WorkbuddyPaths {
  home: string;            // ~/.workbuddy（默认 C:\Users\<u>\.workbuddy）
  dbFile: string;          // workbuddy.db
  displayNames: string;    // workspace-display-names.json
  sessionsDir: string;     // sessions\（<pid>.json 心跳）
  memoryDir: string;       // memory\<uuid>_memory.md
  globalMemory: string;    // MEMORY.md
  skillsDir: string;       // skills\<id>\SKILL.md
}

export interface WorkbuddyAdapterOptions {
  resolveExe?: () => Promise<string | null>;
  dataDir?: string;
}

export function workbuddyPaths(homeDir: string = path.join(os.homedir(), '.workbuddy')): WorkbuddyPaths {
  return {
    home: homeDir,
    dbFile: path.join(homeDir, 'workbuddy.db'),
    displayNames: path.join(homeDir, 'workspace-display-names.json'),
    sessionsDir: path.join(homeDir, 'sessions'),
    memoryDir: path.join(homeDir, 'memory'),
    globalMemory: path.join(homeDir, 'MEMORY.md'),
    skillsDir: path.join(homeDir, 'skills'),
  };
}

/** 活动阈值（毫秒）：会话 last_activity_at 距今小于此值 = 进行中。 */
export const ACTIVE_THRESHOLD_MS = 5 * 60_000;
/** 心跳新鲜阈值（毫秒）：sessions\<pid>.json 的 lastHeartbeat 距今小于此值 = 进程运行中。
 * ⚠️ 实测 WorkBuddy 心跳写入间隔约 29 秒——阈值必须远大于写入间隔，否则读取时心跳年龄
 * 常年贴着红线（v1 用 30s 造成"明明开着却显示离线"的误判，2026-11-22 采样实锤）。
 * 90s = 3 倍写入间隔，容忍进程挂起一拍；main 层另有 tasklist 进程探测兜底。 */
export const HEARTBEAT_FRESH_MS = 90_000;

/** 从注册表 command 解析 WorkBuddy.exe 路径（probe 用，不硬编码安装盘）。
 * 查 HKCR（=HKCU+HKLM 合并视图）——单用户与全用户安装都能命中。 */
export async function resolveExeFromRegistry(): Promise<string | null> {
  // reg query 由调用方（main 进程）执行；service 层用 child_process。
  try {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const run = promisify(execFile);
    const { stdout } = await run('reg', ['query', 'HKCR\\workbuddy\\shell\\open\\command', '/ve']);
    const match = /"([^"]+\.exe)"\s+"%1"/i.exec(stdout);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** 心跳文件集合：运行中的 WorkBuddy 进程（lastHeartbeat 新鲜）及其当前项目。 */
export interface WorkbuddyHeartbeat {
  pid: number;
  sessionId: string;
  cwd: string | null;
  lastHeartbeatMs: number;
  fresh: boolean;
}

export async function readHeartbeats(paths: WorkbuddyPaths, now: number = Date.now()): Promise<WorkbuddyHeartbeat[]> {
  let names: string[];
  try {
    names = await fs.readdir(paths.sessionsDir);
  } catch {
    return [];
  }
  const beats: WorkbuddyHeartbeat[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('spool')) continue;
    try {
      const raw = await fs.readFile(path.join(paths.sessionsDir, name), 'utf8');
      const doc = JSON.parse(raw) as {
        pid?: number; sessionId?: string; cwd?: string;
        lastHeartbeat?: number; kind?: string;
      };
      if (typeof doc.pid !== 'number' || typeof doc.lastHeartbeat !== 'number') continue;
      beats.push({
        pid: doc.pid,
        sessionId: doc.sessionId ?? '',
        cwd: typeof doc.cwd === 'string' && doc.cwd ? doc.cwd : null,
        lastHeartbeatMs: doc.lastHeartbeat,
        fresh: now - doc.lastHeartbeat < HEARTBEAT_FRESH_MS && now - doc.lastHeartbeat >= -HEARTBEAT_FRESH_MS,
      });
    } catch { /* 损坏心跳跳过 */ }
  }
  return beats;
}

/** 项目名映射：workspace 小写路径 id → displayName。 */
export async function readDisplayNames(paths: WorkbuddyPaths): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const raw = await fs.readFile(paths.displayNames, 'utf8');
    const doc = JSON.parse(raw) as { workspaces?: Record<string, { displayName?: string }> };
    for (const [id, ws] of Object.entries(doc.workspaces ?? {})) {
      if (ws?.displayName) map.set(id.toLowerCase(), ws.displayName);
    }
  } catch { /* 无映射文件时项目名用 cwd 兜底 */ }
  return map;
}

export interface WorkbuddySessionRow {
  id: string;
  cwd: string;
  title: string | null;
  custom_title: string | null;
  status: string;
  last_activity_at: number | null;
  model: string | null;
}

// sql.js WASM 实例模块级缓存：initSqlJs 每次调用都要加载/编译 wasm，
// 适配器高频调用 sessions() 不能重复付出这笔成本。
let sqlJsStatic: Promise<SqlJsStatic> | null = null;
function sqlJs(): Promise<SqlJsStatic> {
  sqlJsStatic ??= initSqlJs();
  return sqlJsStatic;
}

/** 只读打开 workbuddy.db（sql.js WASM，零 ABI），查询最近会话。 */
export async function readRecentSessions(
  paths: WorkbuddyPaths,
  limit = 20,
): Promise<WorkbuddySessionRow[]> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(paths.dbFile);
  } catch {
    return []; // WorkBuddy 未安装/数据目录缺失
  }
  const SQL = await sqlJs();
  // 脏库隔离：上游升级 schema 变更/文件损坏时 prepare 会抛英文错——一个源脏不能拖死
  // 整条聚合链（此前 mohub:sessions-all 整体 reject，三个源全灭）。如实返回空 + console.warn 留痕。
  let db: import('sql.js').Database | null = null;
  try {
    db = new SQL.Database(bytes);
    const stmt = db.prepare(
      `SELECT id, cwd, title, custom_title, status, last_activity_at, model
       FROM sessions
       WHERE deleted_at IS NULL
       ORDER BY COALESCE(last_activity_at, updated_at, created_at) DESC
       LIMIT ?`,
    );
    stmt.bind([limit]);
    const rows: WorkbuddySessionRow[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      rows.push({
        id: String(r.id ?? ''),
        cwd: String(r.cwd ?? ''),
        title: typeof r.title === 'string' ? r.title : null,
        custom_title: typeof r.custom_title === 'string' ? r.custom_title : null,
        status: String(r.status ?? ''),
        last_activity_at: typeof r.last_activity_at === 'number' ? r.last_activity_at : null,
        model: typeof r.model === 'string' ? r.model : null,
      });
    }
    stmt.free();
    return rows;
  } catch (error) {
    console.warn('[mohub] paths.dbFile 读取失败（上游结构变更或文件损坏）：', (error as Error).message);
    return [];
  } finally {
    db?.close();
  }
}

/** 项目名解析：优先 workspace 映射 displayName，否则取 cwd 的尾段目录名。 */
function projectOf(cwd: string, displayNames: Map<string, string>): string {
  const key = cwd.replace(/\\/g, '/').toLowerCase();
  const mapped = displayNames.get(key) ?? displayNames.get(`${key}/`);
  if (mapped) return mapped;
  const tail = cwd.split(/[\\/]/).filter(Boolean).pop();
  return tail ?? cwd;
}

export interface WorkbuddyRawMemory { uid: string; memoryBlock: string; version: number; updatedAt: string }

export function parseRawJsonBlock(text: string): WorkbuddyRawMemory | null {
  const match = /<!--\s*RAW_JSON_START\s*([\s\S]*?)\s*RAW_JSON_END\s*-->/.exec(text);
  if (!match) return null;
  try {
    const doc = JSON.parse(match[1]) as Record<string, unknown>;
    if (typeof doc.uid !== 'string' || typeof doc.memoryBlock !== 'string') return null;
    return {
      uid: doc.uid,
      memoryBlock: doc.memoryBlock,
      version: typeof doc.version === 'number' ? doc.version : 0,
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : new Date().toISOString(),
    };
  } catch { return null; }
}

export function workbuddyMemoryEntries(text: string, sourcePath: string, project: string): MemoryEntry[] {
  const entries: MemoryEntry[] = [];
  for (const block of readOwnerBlocks(text, 'mohub')) {
    const lines = block.content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const marker = /^\s*<!-- mohub:entry=(.+) -->\s*$/.exec(lines[index]);
      const rendered = marker && index > 0 ? /^-\s+\[([^\]]+)\]\s+\(([^)]+)\)\s+([\s\S]+)$/.exec(lines[index - 1]) : null;
      if (!marker || !rendered) continue;
      let id = marker[1];
      try { id = decodeURIComponent(id); } catch { /* 损坏 id 用稳定路径回落 */ }
      const day = rendered[1];
      entries.push(normalizeMemoryEntry({
        id, software: 'workbuddy', project: rendered[2], content: rendered[3].trim(),
        time: Number.isNaN(Date.parse(day)) ? new Date(0).toISOString() : new Date(day).toISOString(),
        confidence: 'high', tags: ['workbuddy', 'mohub'], source_path: sourcePath, owner: 'mohub',
      }));
      index += 1;
    }
  }
  const external = text.replace(/<!--\s*mokernel:owner=[^\s]+\s+begin\b[\s\S]*?<!--\s*mokernel:owner=[^\s]+\s+end\s*-->/g, '').trim();
  if (entries.length) {
    if (external) entries.push(normalizeMemoryEntry({
      id: `md:${sourcePath}`, software: 'workbuddy', project, content: external,
      confidence: 'low', tags: ['workbuddy', 'markdown-fallback'], source_path: sourcePath, owner: 'workbuddy',
    }));
    return entries;
  }
  const raw = parseRawJsonBlock(text);
  if (raw) return [normalizeMemoryEntry({
    id: `${raw.uid}#v${raw.version}`, software: 'workbuddy', project, content: raw.memoryBlock,
    time: raw.updatedAt, confidence: 'high', tags: ['workbuddy', 'memory', `v${raw.version}`],
    source_path: sourcePath, owner: 'workbuddy',
  })];
  if (!external) return [];
  return [normalizeMemoryEntry({
    id: `md:${sourcePath}`, software: 'workbuddy', project, content: external,
    confidence: 'low', tags: ['workbuddy', 'markdown-fallback'], source_path: sourcePath, owner: 'workbuddy',
  })];
}

function renderMemoryEntry(entry: MemoryEntry): string {
  return `- [${entry.time.slice(0, 10)}] (${entry.project}) ${entry.content.replace(/\s+/g, ' ').trim()}\n  <!-- mohub:entry=${encodeURIComponent(entry.id)} -->`;
}

/** 同一 entry id 重复写回时更新原行，避免每次同步都追加一份。 */
function mergeMemoryEntries(prior: string, entries: MemoryEntry[]): string {
  const lines = prior.split(/\r?\n/);
  const preserved: string[] = [];
  const merged = new Map<string, string>();
  for (let index = 0; index < lines.length; index += 1) {
    const marker = /^\s*<!-- mohub:entry=(.+) -->\s*$/.exec(lines[index]);
    if (marker && index > 0 && lines[index - 1].trimStart().startsWith('- ')) {
      let id = marker[1];
      try { id = decodeURIComponent(id); } catch { /* 损坏 marker 按普通内容保留 */ }
      merged.set(id, lines[index - 1].trim());
      index += 1;
    } else preserved.push(lines[index]);
  }
  for (const entry of entries) merged.set(entry.id, renderMemoryEntry(entry));
  return [...preserved.join('\n').trim(), ...merged.values()].filter(Boolean).join('\n');
}

export class WorkBuddyAdapter implements FamilyAdapter {
  readonly id = 'workbuddy';
  private readonly paths: WorkbuddyPaths;
  /** 派发宿主（Electron API 注入；缺省无宿主——dispatch 返回明确错误，node:test 用 stub）。 */
  private readonly host: DispatchHost | null;
  private readonly resolveExe: () => Promise<string | null>;
  private readonly ownDataDir: string;

  constructor(paths: WorkbuddyPaths = workbuddyPaths(), host: DispatchHost | null = null, options: WorkbuddyAdapterOptions = {}) {
    this.paths = paths;
    this.host = host;
    this.resolveExe = options.resolveExe ?? resolveExeFromRegistry;
    this.ownDataDir = options.dataDir ?? dataDir();
  }

  async probe(): Promise<ProbeResult> {
    const stat = await fs.stat(this.paths.dbFile).then(s => s).catch(() => null);
    const exe = await this.resolveExe();
    const beats = await readHeartbeats(this.paths);
    const running = beats.some(b => b.fresh);
    return {
      installed: stat !== null || exe !== null,
      version: null, // 版本从 last-launch.json 读，M2 接入
      dataDir: stat !== null ? this.paths.home : null,
      // R2：深链 workbuddy:// 已注册（注册表确认）；剪贴板恒可用兜底。
      // argv **不过度承诺**——命令行携带指令能力未实测（R2），M3 实测通过后才加入。
      // 已安装（sessions.db 在）就至少给剪贴板通道：绿色版查不到 exe 且当前未运行时，
      // WorkBuddy 不该整个从派发目标里消失——通道 C（复制→手动打开→粘贴）就是为这场景设计的
      dispatchChannels: stat !== null ? (running || exe !== null ? ['deeplink', 'clipboard'] : ['clipboard']) : [],
      note: exe ? `exe: ${exe}` : undefined,
    } satisfies ProbeResult & { running?: boolean };
  }

  /** 状态聚合：最近会话 + 进行中判定（last_activity_at < 5 分钟）。 */
  async sessions(opts?: { limit?: number; signal?: AbortSignal }): Promise<SessionSummary[]> {
    const limit = opts?.limit ?? 20;
    opts?.signal?.throwIfAborted();
    const [rows, displayNames, beats] = await Promise.all([
      readRecentSessions(this.paths, limit),
      readDisplayNames(this.paths),
      readHeartbeats(this.paths),
    ]);
    // 多实例：可能有多个 WorkBuddy 进程（多个 fresh 心跳）——
    // 任一新鲜心跳的 cwd 匹配该会话即视为进行中（只看第一个会漏判多实例）。
    const freshCwds = beats.filter(b => b.fresh).map(b => b.cwd).filter((c): c is string => !!c);
    const now = Date.now();
    return rows.map(row => {
      const lastMs = row.last_activity_at ?? 0;
      const recent = now - lastMs < ACTIVE_THRESHOLD_MS && lastMs > 0;
      const active = recent && (freshCwds.length === 0 || freshCwds.some(cwd => pathsEqual(cwd, row.cwd)));
      return {
        id: row.id,
        project: projectOf(row.cwd, displayNames),
        title: row.custom_title || row.title || '(无标题会话)',
        time: lastMs > 0 ? new Date(lastMs).toISOString() : '',
        active,
      } satisfies SessionSummary;
    });
  }

  async status(): Promise<AgentStatus> {
    const beats = await readHeartbeats(this.paths);
    return {
      running: beats.some(b => b.fresh),
      // v1 余量为用户手动标记（存在墨枢的 quota.json），适配器不猜测
      quotaLevel: 'normal',
    };
  }

  // ── v1 未交付区域：显式报"未实现"，绝不静默 ────────────────────────

  async dispatch(command: DispatchCommand): Promise<DispatchOutcome> {
    // M3：组合通道（R2 实测结论——深链调起有效、指令携带格式未证实，剪贴板是唯一可靠投放）。
    if (!this.host) return { ok: false, channel: null, error: '派发宿主未注入（Electron main 才具备 shell/clipboard 能力）' };
    const probe = await this.probe();
    if (!probe.installed) return { ok: false, channel: null, error: 'WorkBuddy 未检测到安装' };
    try {
      const result = await dispatchToWorkbuddy({
        instruction: command.instruction,
        project: command.project,
        memoryPack: command.memoryPack,
        exePath: /exe: (.+)/.exec(probe.note ?? '')?.[1] ?? null,
        deeplinkAvailable: probe.dispatchChannels.includes('deeplink'),
      }, this.host);
      return { ok: true, channel: result.channel === 'exe' ? 'clipboard' : result.channel, state: 'delivered' };
    } catch (error) {
      return { ok: false, channel: null, error: `派发失败：${(error as Error).message}` };
    }
  }

  memory(): {
    read(): Promise<MemoryEntry[]>;
    write(entries: MemoryEntry[], opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  } {
    return {
      read: async () => {
        const entries: MemoryEntry[] = [];
        const names = await fs.readdir(this.paths.memoryDir).catch(() => [] as string[]);
        for (const name of names.sort()) {
          if (!/[_-]memory\.md$/.test(name) || name.endsWith('.bak')) continue;
          const file = path.join(this.paths.memoryDir, name);
          try {
            const stat = await fs.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            entries.push(...workbuddyMemoryEntries(await fs.readFile(file, 'utf8'), file, name.slice(0, 8)));
          } catch { /* 单个文件损坏跳过 */ }
        }
        try {
          const stat = await fs.lstat(this.paths.globalMemory);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            entries.push(...workbuddyMemoryEntries(await fs.readFile(this.paths.globalMemory, 'utf8'), this.paths.globalMemory, 'global'));
          }
        } catch { /* 无全局记忆 */ }
        return entries;
      },
      write: async (entries, opts) => {
        opts?.signal?.throwIfAborted();
        const groups = new Map<string, MemoryEntry[]>();
        for (const input of entries) {
          opts?.signal?.throwIfAborted();
          const entry = normalizeMemoryEntry(input);
          const file = path.resolve(entry.source_path || this.paths.globalMemory);
          const allowed = file === path.resolve(this.paths.globalMemory) || insideMemory(this.paths, file);
          if (!allowed || !entry.content.trim()) return { ok: false, written: 0, error: `记忆目标越界或内容为空：${file}` };
          const list = groups.get(file) ?? [];
          list.push(entry);
          groups.set(file, list);
        }
        let written = 0;
        let backupPath: string | undefined;
        for (const [file, list] of groups) {
          opts?.signal?.throwIfAborted();
          try {
            const current = await fs.readFile(file, 'utf8').catch(() => '');
            const prior = readOwnerBlocks(current, 'mohub').join('\n').trim();
            const body = mergeMemoryEntries(prior, list);
            const next = upsertOwnerBlock(current, 'mohub', body);
            if (next === current) continue;
            if (current) {
              const bak = `${file}.bak`;
              if (!await fs.stat(bak).then(() => true).catch(() => false)) {
                await fs.copyFile(file, bak);
                backupPath = bak;
              }
            }
            await atomicWrite(file, next);
            written += list.length;
          } catch (error) {
            return { ok: false, written, backupPath, error: `记忆写回失败：${(error as Error).message}` };
          }
        }
        return { ok: true, written, backupPath };
      },
    };
  }

  skills(): {
    list(): Promise<SkillPack[]>;
    install(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
    uninstall(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  } {
    const store = new ExternalSkills(this.paths.skillsDir, 'workbuddy', path.join(this.ownDataDir, 'skills-workbuddy.json'));
    return {
      list: () => store.list(),
      install: async (pack, target, opts) => {
        if (target !== 'global') throw new Error('WorkBuddy 仅支持 global 技能安装');
        opts?.signal?.throwIfAborted();
        return store.install(pack);
      },
      uninstall: async (pack, target, opts) => {
        if (target !== 'global') throw new Error('WorkBuddy 仅支持 global 技能卸载');
        opts?.signal?.throwIfAborted();
        return store.uninstall(pack);
      },
    };
  }
}

function insideMemory(paths: WorkbuddyPaths, file: string): boolean {
  const rel = path.relative(path.resolve(paths.memoryDir), file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && /[_-]memory\.md$/.test(rel) && !rel.includes('..');
}

function pathsEqual(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
  return norm(a) === norm(b);
}
