// 墨坊记忆源适配器（V17 多源，调研 R2/R3 实探定案）：
//   数据源：~/.mofang/sessions.db（better-sqlite3 WAL；旧装回退 ~/.ai-coding-tool）。
//   sql.js 读主文件字节快照——读到的数据滞后至墨坊 WAL checkpoint（活跃分钟级/退出全落盘），
//   与墨镜 mofang 源同一模式（molens/src/core/sources/mofang.ts）。
//   采集两张表（调研实测列）：
//     conversations(id, name, project_path, model, created_at, updated_at, …)
//       → 每会话一条摘要条目（墨坊侧海量对话不是逐条"记忆"，摘要才是可检索单元）；
//     good_thoughts(id, content, category, pinned, created_at, …)
//       → 墨坊的"精华思考"表，每条一条记忆（pinned → high 置信度）。
//   幂等键 id = mofang:conv:<会话id> / mofang:gt:<思考id>（源内主键稳定）。
//   铁律：只读，绝不写墨坊数据库；坏库静默返回空（没装墨坊是常态）。

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import initSqlJs from 'sql.js';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';
import { sourceRoot, throwIfAborted, type MomemoCollector } from './collector.ts';

/** 墨坊数据目录解析（与墨坊 core/config + 墨镜 mofang 源同一规则：新目录真持数据才优先，旧目录存在即回退）。 */
export function locateMofangDataDir(home: string = os.homedir()): string {
  const env = process.env.MOMEMO_SRC_MOFANG;
  if (env && env.trim()) return path.resolve(env.trim());
  const next = path.join(home, '.mofang');
  const legacy = path.join(home, '.ai-coding-tool');
  const holdsData = (dir: string): boolean =>
    existsSync(path.join(dir, 'config.json')) || existsSync(path.join(dir, 'sessions.db'));
  try {
    if (holdsData(next)) return next;
    if (holdsData(legacy)) return legacy;
  } catch { /* 权限异常 → 新目录兜底 */ }
  return next;
}

/** 时间字符串 → ISO；非法返回 null（由调用方决定回落值）。 */
function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = new Date(value.trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** 路径 → 项目标识（取末段目录名；空路径归 global）。 */
function projectOfPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'global';
  const base = path.basename(value.trim().replace(/[\\/]+$/, ''));
  return base || 'global';
}

interface MofangConversation {
  id: string;
  name: string;
  projectPath: string;
  model: string;
  createdAt: string | null;
  updatedAt: string | null;
  messageCount: number;
}

interface MofangGoodThought {
  id: string;
  content: string;
  category: string;
  pinned: boolean;
  /** 用户已隐藏的思考（hidden=1）——不采集（宁可少读不读脏）。 */
  hidden: boolean;
  createdAt: string | null;
}

/** 乱码判定：正文含 U+FFFD（replacement char）= 写入时已发生不可逆编码损坏，跳过不采。
 * 2026-07 墨坊历史测试数据存在 GBK→UTF-8 强转损坏行；现行墨坊 saveThought 写入路径（better-sqlite3
 * 直传 JS string）编码健康——本防护只拦存量脏行，新数据不受影响。 */
export function isGarbledText(text: string): boolean {
  return text.includes('\uFFFD');
}

/** 读墨坊 conversations + good_thoughts（sql.js 字节快照；缺表返回空数组不抛错）。 */
export async function readMofangMemory(dbFile: string): Promise<{ conversations: MofangConversation[]; goodThoughts: MofangGoodThought[] }> {
  const bytes = await fs.readFile(dbFile).catch(() => null);
  if (!bytes) return { conversations: [], goodThoughts: [] };
  const SQL = await initSqlJs();
  const db = new SQL.Database(bytes);
  try {
    const conversations: MofangConversation[] = [];
    const goodThoughts: MofangGoodThought[] = [];
    // 会话 + 消息数（子查询聚合；messages 表缺失时整查询失败——墨坊建库时必有 messages，兜底 try/catch）
    try {
      const result = db.exec(
        'SELECT c.id, c.name, c.project_path, c.model, c.created_at, c.updated_at, '
        + '(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) FROM conversations c',
      );
      for (const table of result) {
        for (const row of table.values) {
          conversations.push({
            id: String(row[0] ?? ''),
            name: String(row[1] ?? ''),
            projectPath: String(row[2] ?? ''),
            model: String(row[3] ?? 'unknown'),
            createdAt: isoOrNull(row[4]),
            updatedAt: isoOrNull(row[5]),
            messageCount: Number(row[6]) || 0,
          });
        }
      }
    } catch { /* 无 conversations/messages 表——旧库，跳过 */ }
    try {
      const result = db.exec('SELECT id, content, category, pinned, hidden, created_at FROM good_thoughts');
      for (const table of result) {
        for (const row of table.values) {
          goodThoughts.push({
            id: String(row[0] ?? ''),
            content: String(row[1] ?? ''),
            category: String(row[2] ?? ''),
            pinned: Number(row[3]) === 1,
            hidden: Number(row[4]) === 1,
            createdAt: isoOrNull(row[5]),
          });
        }
      }
    } catch { /* 无 good_thoughts 表——跳过 */ }
    return { conversations, goodThoughts };
  } finally {
    db.close();
  }
}

/** conversations → 摘要条目（project=项目路径末段）。 */
export function conversationToEntry(conv: MofangConversation, dbFile: string): MemoryEntry | null {
  if (!conv.id) return null;
  const lines = [`墨坊会话「${conv.name || '未命名'}」`];
  if (conv.projectPath && conv.projectPath !== 'global') lines.push(`项目: ${conv.projectPath}`);
  lines.push(`模型: ${conv.model} · 消息 ${conv.messageCount} 条`);
  const time = conv.updatedAt ?? conv.createdAt;
  const content = lines.join('\n');
  if (isGarbledText(content)) return null; // 会话名等源字段损坏——宁可少读不读脏
  return normalizeMemoryEntry({
    id: `mofang:conv:${conv.id}`,
    software: 'mofang',
    project: projectOfPath(conv.projectPath),
    content,
    time: time ?? new Date().toISOString(),
    collected_at: new Date().toISOString(),
    confidence: 'low', // 会话摘要是派生信息，非刻意记忆
    tags: ['mofang', 'session', conv.model],
    source_path: dbFile,
    owner: 'momemo',
  });
}

/** good_thoughts → 记忆条目（pinned → high 置信度；hidden=1 或正文损坏跳过）。 */
export function goodThoughtToEntry(gt: MofangGoodThought, dbFile: string): MemoryEntry | null {
  if (!gt.id || !gt.content.trim()) return null;
  if (gt.hidden) return null; // 用户已隐藏——不采
  if (isGarbledText(gt.content)) return null; // 存量编码损坏行——宁可少读不读脏
  return normalizeMemoryEntry({
    id: `mofang:gt:${gt.id}`,
    software: 'mofang',
    project: 'global',
    content: gt.content,
    time: gt.createdAt ?? new Date().toISOString(),
    collected_at: new Date().toISOString(),
    confidence: gt.pinned ? 'high' : 'medium',
    tags: ['mofang', 'good-thought', ...(gt.category ? [gt.category] : [])],
    source_path: dbFile,
    owner: 'momemo',
  });
}

/** 采集墨坊全部记忆（sessions.db 快照读）。坏库/缺库返回空数组（静默旁观）。 */
export async function collectMofangMemory(dbFile: string = path.join(locateMofangDataDir(), 'sessions.db'), signal?: AbortSignal): Promise<MemoryEntry[]> {
  let data: Awaited<ReturnType<typeof readMofangMemory>>;
  try {
    data = await readMofangMemory(dbFile);
  } catch {
    return []; // 坏库不抛错——宁可少读不读脏
  }
  const entries: MemoryEntry[] = [];
  for (const conv of data.conversations) {
    throwIfAborted(signal);
    const entry = conversationToEntry(conv, dbFile);
    if (entry) entries.push(entry);
  }
  for (const gt of data.goodThoughts) {
    throwIfAborted(signal);
    const entry = goodThoughtToEntry(gt, dbFile);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** 墨坊采集器（SPI）：sessions.db 存在即启用；数据目录可被 MOMEMO_SRC_MOFANG 覆盖。 */
export function createMofangCollector(dbFile?: string): MomemoCollector {
  const resolved = dbFile ?? path.join(locateMofangDataDir(), 'sessions.db');
  return {
    id: 'mofang',
    probe: async () => {
      try {
        return (await fs.stat(resolved)).isFile();
      } catch {
        return false;
      }
    },
    collect: signal => collectMofangMemory(resolved, signal),
  };
}
