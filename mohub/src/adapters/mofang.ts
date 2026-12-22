// MofangAdapter —— 墨坊适配器（M2）。
// 数据源（2026-11-19 实探）：~/.mofang/sessions.db（better-sqlite3 + WAL）
//   conversations 表：id/name/project_path/model/created_at/updated_at/workspace_dir/agent_id/agent_type
//   messages 表：266 行（id/conversation_id/role/content/tokens/created_at...）
// SQLite 读取用 sql.js（WASM 零 ABI，家族纪律）。
// 运行中探测（保守策略）：sessions.db-wal 近期写入 = 应用活跃（写入即活动，不猜数）。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import initSqlJs, { type SqlJsStatic } from 'sql.js';
import type {
  FamilyAdapter, ProbeResult, SessionSummary, AgentStatus,
  DispatchCommand, DispatchOutcome, WriteResult, SkillPack,
} from '@mofamily/kernel';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { dispatchToMofang, type DispatchHost } from '../service/dispatch-engine.ts';
import { dataDir } from '../service/storage.ts';
import { ExternalSkills } from '../service/skills-store.ts';

/** 墨坊数据路径（支持测试注入）。 */
export interface MofangPaths {
  home: string;        // ~/.mofang
  sessionsDb: string;  // sessions.db
  walFile: string;     // sessions.db-wal（活动信号）
}

export function mofangPaths(homeDir: string = path.join(os.homedir(), '.mofang')): MofangPaths {
  return {
    home: homeDir,
    sessionsDb: path.join(homeDir, 'sessions.db'),
    walFile: path.join(homeDir, 'sessions.db-wal'),
  };
}

/** WAL 文件 mtime 距今小于此值 = 墨坊应用活跃。 */
export const MOFANG_ACTIVE_MS = 5 * 60_000;

// sql.js WASM 模块级缓存（与 WorkBuddy 适配器同一模式）。
let sqlJsStatic: Promise<SqlJsStatic> | null = null;
function sqlJs(): Promise<SqlJsStatic> {
  sqlJsStatic ??= initSqlJs();
  return sqlJsStatic;
}

export interface MofangConversationRow {
  id: string;
  name: string | null;
  project_path: string;
  model: string | null;
  updated_at: string;
}

/** 只读查询墨坊最近会话（conversations 表）。 */
export async function readRecentConversations(paths: MofangPaths, limit = 20): Promise<MofangConversationRow[]> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(paths.sessionsDb);
  } catch {
    return [];
  }
  const SQL = await sqlJs();
  // 脏库隔离：上游升级 schema 变更/文件损坏时 prepare 会抛英文错——一个源脏不能拖死
  // 整条聚合链（此前 mohub:sessions-all 整体 reject，三个源全灭）。如实返回空 + console.warn 留痕。
  let db: import('sql.js').Database | null = null;
  try {
    db = new SQL.Database(bytes);
    const stmt = db.prepare(
      `SELECT id, name, project_path, model, updated_at
       FROM conversations
       ORDER BY updated_at DESC
       LIMIT ?`,
    );
    stmt.bind([limit]);
    const rows: MofangConversationRow[] = [];
    while (stmt.step()) {
      const r = stmt.getAsObject() as Record<string, unknown>;
      rows.push({
        id: String(r.id ?? ''),
        name: typeof r.name === 'string' ? r.name : null,
        project_path: String(r.project_path ?? ''),
        model: typeof r.model === 'string' ? r.model : null,
        updated_at: String(r.updated_at ?? ''),
      });
    }
    stmt.free();
    return rows;
  } catch (error) {
    console.warn('[mohub] paths.sessionsDb 读取失败（上游结构变更或文件损坏）：', (error as Error).message);
    return [];
  } finally {
    db?.close();
  }
}

/** 墨坊应用活跃判定：WAL 文件 mtime 距今 < MOFANG_ACTIVE_MS。 */
export async function isMofangActive(paths: MofangPaths, now: number = Date.now()): Promise<boolean> {
  const stat = await fs.stat(paths.walFile).catch(() => null);
  if (!stat) return false;
  return now - stat.mtimeMs < MOFANG_ACTIVE_MS;
}

export interface MofangMemoryRow { id: string; kind: string; text: string; session_id: string; created_at: string; last_seen_at: string }

/** 只读墨坊结构化记忆；旧库没有 user_profile 时返回空。 */
export async function readMofangMemory(paths: MofangPaths): Promise<MofangMemoryRow[]> {
  let bytes: Buffer;
  try { bytes = await fs.readFile(paths.sessionsDb); } catch { return []; }
  const SQL = await sqlJs();
  const db = new SQL.Database(bytes);
  try {
    const stmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_profile'");
    const exists = stmt.step();
    stmt.free();
    if (!exists) return [];
    const query = db.prepare('SELECT id, kind, text, session_id, created_at, last_seen_at FROM user_profile ORDER BY last_seen_at DESC LIMIT 1000');
    const rows: MofangMemoryRow[] = [];
    while (query.step()) {
      const r = query.getAsObject() as Record<string, unknown>;
      rows.push({
        id: String(r.id ?? ''), kind: String(r.kind ?? 'preference'), text: String(r.text ?? ''),
        session_id: String(r.session_id ?? ''), created_at: String(r.created_at ?? ''), last_seen_at: String(r.last_seen_at ?? ''),
      });
    }
    query.free();
    return rows;
  } finally { db.close(); }
}

export async function resolveMofangExe(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const bases = [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']].filter((v): v is string => !!v);
  const candidates = bases.flatMap(base => [
    path.join(base, 'Programs', '墨坊', '墨坊.exe'),
    path.join(base, 'Programs', 'mofang', '墨坊.exe'),
    path.join(base, 'Programs', 'mofang', 'mofang.exe'),
    path.join(base, '墨坊', '墨坊.exe'),
  ]);
  for (const file of candidates) {
    if (await fs.stat(file).then(s => s.isFile()).catch(() => false)) return file;
  }
  return null;
}

export class MofangAdapter implements FamilyAdapter {
  readonly id = 'mofang';
  private readonly paths: MofangPaths;
  private readonly host: DispatchHost | null;
  private readonly resolveExe: () => Promise<string | null>;
  private readonly ownDataDir: string;

  constructor(paths: MofangPaths = mofangPaths(), host: DispatchHost | null = null, options: { resolveExe?: () => Promise<string | null>; dataDir?: string } = {}) {
    this.paths = paths;
    this.host = host;
    this.resolveExe = options.resolveExe ?? resolveMofangExe;
    this.ownDataDir = options.dataDir ?? dataDir();
  }

  async probe(): Promise<ProbeResult> {
    const stat = await fs.stat(this.paths.sessionsDb).then(s => s).catch(() => null);
    const exe = await this.resolveExe();
    return {
      installed: stat !== null || exe !== null,
      version: null,
      dataDir: stat !== null ? this.paths.home : null,
      dispatchChannels: stat !== null || exe !== null ? ['clipboard'] : [],
      note: [stat ? `sessions.db 就位（${Math.round(stat.size / 1024)}KB）` : '', exe ? `exe: ${exe}` : ''].filter(Boolean).join('；') || undefined,
    };
  }

  /** 状态聚合：最近会话（project_path 尾段 = 项目名）。 */
  async sessions(opts?: { limit?: number; signal?: AbortSignal }): Promise<SessionSummary[]> {
    const limit = opts?.limit ?? 20;
    opts?.signal?.throwIfAborted();
    const rows = await readRecentConversations(this.paths, limit);
    const active = await isMofangActive(this.paths);
    const now = Date.now();
    return rows.map(row => {
      const updated = new Date(row.updated_at).getTime();
      const recent = Number.isFinite(updated) && now - updated < MOFANG_ACTIVE_MS && active;
      const tail = row.project_path.split(/[\\/]/).filter(Boolean).pop();
      return {
        id: row.id,
        project: tail ?? row.project_path,
        title: row.name ?? '(无标题会话)',
        time: row.updated_at,
        active: recent,
      } satisfies SessionSummary;
    });
  }

  async status(): Promise<AgentStatus> {
    const active = await isMofangActive(this.paths);
    return { running: active, quotaLevel: 'normal' };
  }

  async dispatch(command: DispatchCommand): Promise<DispatchOutcome> {
    if (!this.host) return { ok: false, channel: null, error: '派发宿主未注入（Electron main 才具备 shell/clipboard 能力）' };
    const probe = await this.probe();
    if (!probe.installed) return { ok: false, channel: null, error: '墨坊未检测到安装或数据' };
    try {
      await dispatchToMofang({
        instruction: command.instruction, project: command.project, memoryPack: command.memoryPack,
        exePath: /exe: (.+)/.exec(probe.note ?? '')?.[1] ?? null,
      }, this.host);
      return { ok: true, channel: 'clipboard', state: 'delivered' };
    } catch (error) {
      return { ok: false, channel: null, error: `派发失败：${(error as Error).message}` };
    }
  }

  memory(): {
    read(): Promise<MemoryEntry[]>;
    write(entries: MemoryEntry[], opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  } {
    return {
      read: async () => (await readMofangMemory(this.paths)).map(row => normalizeMemoryEntry({
        id: row.id, software: 'mofang', project: row.session_id || 'global', content: row.text,
        time: row.last_seen_at || row.created_at, confidence: 'high', tags: ['mofang', row.kind],
        source_path: this.paths.sessionsDb, owner: 'mofang',
      })),
      write: async () => ({ ok: false, written: 0, error: '墨坊 user_profile 写回未开放：没有安全的并发 SQLite 原子写契约，拒绝用 sql.js 重写整个数据库' }),
    };
  }

  skills(): {
    list(): Promise<SkillPack[]>;
    install(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
    uninstall(pack: SkillPack, target: string, opts?: { signal?: AbortSignal }): Promise<WriteResult>;
  } {
    const store = new ExternalSkills(path.join(this.paths.home, 'skills'), 'mofang', path.join(this.ownDataDir, 'skills-mofang.json'));
    return {
      list: () => store.list(),
      install: async (pack, target, opts) => {
        if (target !== 'global') throw new Error('墨坊仅支持 global 技能安装');
        opts?.signal?.throwIfAborted();
        return store.install(pack);
      },
      uninstall: async (pack, target, opts) => {
        if (target !== 'global') throw new Error('墨坊仅支持 global 技能卸载');
        opts?.signal?.throwIfAborted();
        return store.uninstall(pack);
      },
    };
  }
}
