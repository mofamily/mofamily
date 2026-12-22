// QoderAdapter —— Qoder 只读适配器（v1）。
// 数据源（调研 R3）：~/.qoder（CLI 系）+ %APPDATA%\Qoder（VSCode 系，globalStorage\aicoding.aicoding-agent）。
// **多变体**：.qoder/.qoder-cli/.qoder-cn/.qoderwork/.qoderworkcn 并存——probe 扫描全部。
// 会话来源：Qoder/QoderWork CLI 的 <config>/projects/<projectKey>/<uuid>.jsonl。
// 该布局与字段由已安装 @qoder-ai/qoder-agent-sdk 的 SessionStore 读写实现确认；
// IDE globalStorage 格式尚未确认，不猜测、不伪造。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  FamilyAdapter, ProbeResult, SessionSummary, AgentStatus,
  DispatchCommand, DispatchOutcome, WriteResult, MemoryEntry, SkillPack,
} from '@mofamily/kernel';

/** Qoder 变体根目录（按发现顺序）。 */
export const QODER_VARIANTS = ['.qoder', '.qoder-cli', '.qoder-cn', '.qoderwork', '.qoderworkcn'] as const;

/** 扫描本机存在的 Qoder 变体目录。 */
export async function discoverVariants(homeDir: string = os.homedir()): Promise<string[]> {
  const found: string[] = [];
  for (const variant of QODER_VARIANTS) {
    const dir = path.join(homeDir, variant);
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) found.push(dir);
    } catch { /* 变体不存在 */ }
  }
  return found;
}

/** AppData\Roaming\Qoder（VSCode 系主存储）是否存在。 */
export async function appDataQoder(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const dir = env.APPDATA ? path.join(env.APPDATA, 'Qoder') : null;
  if (!dir) return null;
  try {
    const stat = await fs.stat(dir);
    return stat.isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

export interface QoderSessionRecord {
  sessionId: string;
  projectKey: string;
  project: string;
  title: string;
  time: string;
  mtime: number;
  file: string;
}

function textOf(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(part => {
    if (!part || typeof part !== 'object') return [];
    const doc = part as Record<string, unknown>;
    return doc.type === 'text' && typeof doc.text === 'string' ? [doc.text] : [];
  }).join('\n');
}

/** 读取一个已验证的 CLI JSONL 会话；无法识别的记录跳过。 */
export async function readQoderSession(file: string, projectKey: string, sessionId: string): Promise<QoderSessionRecord | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) return null;
    const raw = await fs.readFile(file, 'utf8');
    let title = '';
    let cwd = '';
    let latest = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      if (typeof row.timestamp === 'string') latest = Math.max(latest, Date.parse(row.timestamp) || 0);
      if (!cwd && typeof row.cwd === 'string') cwd = row.cwd;
      if (row.type === 'relocated' && typeof row.relocatedCwd === 'string') cwd = row.relocatedCwd;
      if (row.type === 'custom-title' || row.type === 'ai-title') {
        title = String(row.customTitle ?? row.aiTitle ?? '');
      }
      if (!title && typeof row.lastPrompt === 'string') title = row.lastPrompt;
      if (!title && typeof row.summary === 'string') title = row.summary;
      if (!title && row.type === 'user' && row.isMeta !== true && row.isSidechain !== true) {
        const text = textOf(row.message).replace(/\s+/g, ' ').trim();
        if (text && !/^\s*</.test(text)) title = text.slice(0, 200);
      }
    }
    if (!title) return null;
    const tail = cwd.split(/[\\/]/).filter(Boolean).pop();
    return {
      sessionId, projectKey, project: tail || cwd || projectKey, title,
      time: latest ? new Date(latest).toISOString() : new Date(stat.mtimeMs).toISOString(), mtime: stat.mtimeMs, file,
    };
  } catch { return null; }
}

export class QoderAdapter implements FamilyAdapter {
  readonly id = 'qoder';
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env) {
    this.homeDir = homeDir;
    this.env = env;
  }

  async probe(): Promise<ProbeResult> {
    const variants = await discoverVariants(this.homeDir);
    const appData = await appDataQoder(this.env);
    const installed = variants.length > 0 || appData !== null;
    return {
      installed,
      version: null,
      dataDir: variants[0] ?? appData,
      dispatchChannels: [], // v1 只读适配器：无派发通道
      note: installed
        ? `变体: ${variants.map(v => path.basename(v)).join(', ') || '无'}；AppData: ${appData ? '存在' : '无'}；已读取 CLI JSONL，IDE 会话格式未识别`
        : undefined,
    };
  }

  async sessions(opts?: { limit?: number; signal?: AbortSignal }): Promise<SessionSummary[]> {
    const limit = opts?.limit === 0 ? Number.MAX_SAFE_INTEGER : Math.max(1, Math.min(500, opts?.limit ?? 50));
    const variants = await discoverVariants(this.homeDir);
    const records: QoderSessionRecord[] = [];
    for (const root of variants) {
      opts?.signal?.throwIfAborted();
      const projects = path.join(root, 'projects');
      const keys = await fs.readdir(projects).catch(() => [] as string[]);
      for (const key of keys) {
        const dir = path.join(projects, key);
        const stat = await fs.lstat(dir).catch(() => null);
        if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
        const files = await fs.readdir(dir).catch(() => [] as string[]);
        for (const name of files) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i.test(name)) continue;
          opts?.signal?.throwIfAborted();
          const record = await readQoderSession(path.join(dir, name), key, name.slice(0, -6));
          if (record) records.push(record);
        }
      }
    }
    const now = Date.now();
    const unique = [...new Map(records.map(record => [record.sessionId, record])).values()];
    return unique.sort((a, b) => b.mtime - a.mtime || b.sessionId.localeCompare(a.sessionId)).slice(0, limit).map(record => ({
      id: record.sessionId, project: record.project, title: record.title, time: record.time,
      active: now - record.mtime < 5 * 60_000 && now >= record.mtime,
    }));
  }

  async status(): Promise<AgentStatus> {
    // Qoder 进程名探测（tasklist 由 main 层注入太重——v1 用进程探测的轻量替代：
    // AppData\Roaming\Qoder 的 Cache 目录 mtime 近期 = 可能活跃（VSCode 系持续写缓存）。
    const appData = await appDataQoder(this.env);
    if (!appData) return { running: false, quotaLevel: 'normal' };
    try {
      const cacheDir = path.join(appData, 'Cache');
      const stat = await fs.stat(cacheDir).catch(() => null);
      return { running: stat ? Date.now() - stat.mtimeMs < 5 * 60_000 : false, quotaLevel: 'normal' };
    } catch {
      return { running: false, quotaLevel: 'normal' };
    }
  }

  async dispatch(command: DispatchCommand): Promise<DispatchOutcome> {
    return { ok: false, channel: null, error: 'Qoder 派发未支持（v1 只读适配器）' };
  }

  memory(): {
    read(): Promise<MemoryEntry[]>;
    write(entries: MemoryEntry[]): Promise<WriteResult>;
  } {
    return {
      read: async () => { throw new Error('Qoder 记忆读取待 M2 细探（格式未明，不猜数）'); },
      write: async () => { throw new Error('Qoder 记忆写回未支持（v1 只读）'); },
    };
  }

  skills(): {
    list(): Promise<SkillPack[]>;
    install(pack: SkillPack): Promise<WriteResult>;
    uninstall(pack: SkillPack): Promise<WriteResult>;
  } {
    return {
      list: async () => { throw new Error('Qoder 技能列表待 M2 细探'); },
      install: async () => { throw new Error('Qoder 技能安装未支持（v1 只读）'); },
      uninstall: async () => { throw new Error('Qoder 技能卸载未支持'); },
    };
  }
}
