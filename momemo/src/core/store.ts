// MemoryStore：墨忆记忆库的存储层（M1）。
// SQLite 真源（sql.js WASM，墨桥同款零 ABI）+ 全量原子持久化。
// 设计依据：momemo 设计文档第三节（entries 表 DDL）+ 双写顺序（M1 只落 SQLite，
// zvec 向量索引在 M2 接入——SQLite 有 entry 无向量 = 待索引态）。

import fs from 'node:fs/promises';
import initSqlJs from 'sql.js';
import type { Database, SqlValue } from 'sql.js';
import { acquireProcessLock, atomicWrite } from '@mofamily/kernel';
import { normalizeMemoryEntry, type MemoryEntry } from '@mofamily/kernel';

const DDL = `
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  software TEXT NOT NULL,
  project TEXT NOT NULL,
  content TEXT NOT NULL,
  time TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  confidence TEXT NOT NULL,
  tags TEXT NOT NULL,
  source_path TEXT NOT NULL,
  owner TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  pending_index INTEGER NOT NULL DEFAULT 0,
  project_label TEXT
);
CREATE INDEX IF NOT EXISTS idx_entries_project ON entries(project);
CREATE INDEX IF NOT EXISTS idx_entries_software ON entries(software);
CREATE INDEX IF NOT EXISTS idx_entries_pending ON entries(pending_index);
`;

/** M5 迁移（幂等）：遗忘策略需要的命中计数列 + 冲突仲裁队列表。
 * 旧库没有这两样——ALTER try/catch 忽略重复列错误，CREATE IF NOT EXISTS 天然幂等。 */
const M5_DDL = `
CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  keep_id TEXT NOT NULL,
  dup_id TEXT NOT NULL,
  score REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_conflicts_status ON conflicts(status);
`;

export interface MemoryQuery {
  project?: string;
  software?: string;
  includeArchived?: boolean;
  /** 时间范围（ISO 字符串，含边界；条目自身 time 字段）。 */
  timeFrom?: string;
  timeTo?: string;
  /** 正文/项目/来源路径子串（LIKE，%/_ 转义）。 */
  keyword?: string;
  limit?: number;
  offset?: number;
}

export interface MemoryStats {
  total: number;
  /** 已归档条目数（90 天未命中遗忘归档，仍可查）。 */
  archived: number;
  bySoftware: Record<string, number>;
  byProject: Record<string, number>;
}

/**
 * 记忆库：内存 SQLite + 按需全量原子持久化（数据量万级起步足够）。
 * 写模式：insert/update 幂等（id 主键 upsert）；读模式：标量过滤。
 */
export class MemoryStore {
  /** 打开时发现旧库损坏留档的路径（null = 没发生过）；UI 层据此提示一次。 */
  corruptBackup: string | null = null;
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;
  private readOnly = false;

  /** 只读模式：不持有进程锁、永不落盘（MCP/外部进程在桌面端运行时安全读取快照）。 */
  get isReadOnly(): boolean { return this.readOnly; }

  private constructor(file: string | null, readOnly = false) {
    this.file = file;
    this.readOnly = readOnly;
  }

  /** 打开（文件存在则加载恢复；不存在则新建空库）。
   *  readOnly：跳过进程独占锁、禁止一切落盘——给 MCP 这类"外部进程"在桌面端运行时读快照用；
   *  读到的是 atomicWrite rename 之后的完整文件，不会撞上写一半的内容。 */
  static async open(file?: string, opts: { readOnly?: boolean } = {}): Promise<MemoryStore> {
    const readOnly = opts.readOnly === true;
    const store = new MemoryStore(file ?? null, readOnly);
    if (file && !readOnly) store.processLock = await acquireProcessLock(file);
    try {
      const SQL = await initSqlJs();
      store.db = new SQL.Database();
      store.db.exec(DDL);
      if (file) {
        const bytes = await fs.readFile(file).catch(() => null);
        if (bytes) {
          let restored: Database | null = null;
          try {
            restored = new SQL.Database(bytes);
            restored.exec('SELECT id FROM entries LIMIT 1'); // 兼容性闸门
            store.db.close();
            store.db = restored;
            restored = null;
          } catch {
            restored?.close();
            restored = null;
            if (readOnly) throw new Error('memory.db 损坏或结构不兼容（只读模式不自动留档/重建）');
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
            const backup = `${file}.corrupt-${stamp}.bak`;
            await fs.rename(file, backup).catch(() => {});
            store.corruptBackup = backup;
            console.warn(`[momemo] memory.db 损坏或结构不兼容，已留档为 ${backup}，按空库起步`);
          }
        }
      }
      store.migrate();
      return store;
    } catch (error) {
      store.db?.close();
      store.processLock?.release();
      throw error;
    }
  }

  /** M5 迁移：hits/last_hit_at 列（遗忘策略）+ conflicts 表（仲裁队列）——全部幂等。 */
  private migrate(): void {
    // 列迁移全部幂等：更早的库可能连 pending_index 都没有（补列后调度器会回填索引）。
    try { this.db.exec('ALTER TABLE entries ADD COLUMN pending_index INTEGER NOT NULL DEFAULT 0'); } catch { /* 已有该列 */ }
    try { this.db.exec('ALTER TABLE entries ADD COLUMN hits INTEGER NOT NULL DEFAULT 0'); } catch { /* 已有该列 */ }
    try { this.db.exec('ALTER TABLE entries ADD COLUMN last_hit_at TEXT'); } catch { /* 已有该列 */ }
    try { this.db.exec('ALTER TABLE entries ADD COLUMN project_label TEXT'); } catch { /* 已有该列 */ }
    this.db.exec(M5_DDL);
  }

  private rowToEntry(row: Record<string, unknown>): MemoryEntry & { archived: boolean } {
    return {
      ...normalizeMemoryEntry(row),
      archived: row.archived === 1 || row.archived === true,
    };
  }

  /** 写入/更新一条记忆（幂等：id upsert）。返回是否新增。
   * pendingIndex=true 标记"待向量索引"（双写顺序：SQLite 先落，zvec 后补）。
   * 注意：本方法每次全量持久化——批量写入请用 upsertMany（只落一次盘）。 */
  async upsert(entry: MemoryEntry, opts: { archived?: boolean; pendingIndex?: boolean } = {}): Promise<boolean> {
    const normalized = normalizeMemoryEntry(entry);
    const existed = this.db.exec('SELECT 1 FROM entries WHERE id = ?', [normalized.id]).length > 0;
    // 与 upsertMany 同纪律：ON CONFLICT 只更新内容字段，保留 archived/hits/last_hit_at/project_label。
    // （INSERT OR REPLACE 会把冲突仲裁已归档的条目复活，见 upsertMany 的 P1-1 注释。）
    this.db.run(
      `INSERT INTO entries (id, software, project, content, time, collected_at, confidence, tags, source_path, owner, archived, pending_index, hits, last_hit_at, project_label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET
         software = excluded.software,
         project = excluded.project,
         content = excluded.content,
         time = excluded.time,
         collected_at = excluded.collected_at,
         confidence = excluded.confidence,
         tags = excluded.tags,
         source_path = excluded.source_path,
         owner = excluded.owner,
         pending_index = excluded.pending_index,
         project_label = COALESCE(excluded.project_label, entries.project_label)`,
      [
        normalized.id, normalized.software, normalized.project, normalized.content,
        normalized.time, normalized.collected_at, normalized.confidence,
        JSON.stringify(normalized.tags), normalized.source_path, normalized.owner,
        opts.archived === true ? 1 : 0, opts.pendingIndex === true ? 1 : 0,
        normalized.project_label ?? null,
      ],
    );
    await this.persist();
    return !existed;
  }

  /** 批量写入（幂等）：全部写完只落一次盘（每条 upsert 都全量 dump 在批量场景是 O(n²)）。
   * pendingIndex=true：整批标记"待向量索引"（采集调度器的标准用法）。 */
  async upsertMany(entries: MemoryEntry[], opts: { pendingIndex?: boolean } = {}): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    const pending = opts.pendingIndex === true ? 1 : 0;
    for (const entry of entries) {
      const normalized = normalizeMemoryEntry(entry);
      const existed = this.db.exec('SELECT 1 FROM entries WHERE id = ?', [normalized.id]).length > 0;
      // P1-1（2026-11-28 审查实锤）：INSERT OR REPLACE 会把 archived 硬置 0——冲突仲裁
      // 「合并」归档的重复条目在下一轮采集里复活、90 天归档与采集互相拉锯；hits/last_hit_at
      // 也被清空（衰减排序失忆）。改 ON CONFLICT 只更新内容字段，保留 archived/hits/last_hit_at。
      this.db.run(
        `INSERT INTO entries (id, software, project, content, time, collected_at, confidence, tags, source_path, owner, archived, pending_index, hits, last_hit_at, project_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, ?)
         ON CONFLICT(id) DO UPDATE SET
           software = excluded.software,
           project = excluded.project,
           content = excluded.content,
           time = excluded.time,
           collected_at = excluded.collected_at,
           confidence = excluded.confidence,
           tags = excluded.tags,
           source_path = excluded.source_path,
           owner = excluded.owner,
           pending_index = excluded.pending_index,
           project_label = COALESCE(excluded.project_label, entries.project_label)`,
        [
          normalized.id, normalized.software, normalized.project, normalized.content,
          normalized.time, normalized.collected_at, normalized.confidence,
          JSON.stringify(normalized.tags), normalized.source_path, normalized.owner,
          pending, normalized.project_label ?? null,
        ],
      );
      if (existed) updated++; else added++;
    }
    await this.persist();
    return { added, updated };
  }

  /** 标记一批条目为"待向量索引"（索引失败重试的入队口）。 */
  async markPending(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db.run(`UPDATE entries SET pending_index = 1 WHERE id IN (${placeholders})`, ids as SqlValue[]);
    await this.persist();
  }

  /** 索引成功后摘除待索引标记；批量调用只全量持久化一次。 */
  async markIndexedBatch(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db.run(`UPDATE entries SET pending_index = 0 WHERE id IN (${placeholders})`, ids as SqlValue[]);
    await this.persist();
  }

  async markIndexed(id: string): Promise<void> {
    await this.markIndexedBatch([id]);
  }

  /** 取待索引条目（调度器重试队列的出队口，时间旧到新——先补最早的）。 */
  pendingEntries(limit = 100): MemoryEntry[] {
    const results = this.db.exec(
      `SELECT id, software, project, content, time, collected_at, confidence, tags, source_path, owner, archived, project_label
       FROM entries WHERE pending_index = 1 AND archived = 0 ORDER BY time ASC LIMIT ?`,
      [limit],
    );
    const rows: MemoryEntry[] = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push(normalizeMemoryEntry({
          id: row[0], software: row[1], project: row[2], content: row[3], time: row[4],
          collected_at: row[5], confidence: row[6], tags: JSON.parse(String(row[7] ?? '[]')) as string[],
          source_path: row[8], owner: row[9], project_label: row[11],
        }));
      }
    }
    return rows;
  }

  /** 待索引数量（总览页"索引待补 N 条"展示）。 */
  pendingCount(): number {
    const result = this.db.exec('SELECT COUNT(*) FROM entries WHERE pending_index = 1');
    return Number(result[0]?.values[0]?.[0] ?? 0);
  }

  // ── 遗忘策略（T5.3）：命中计数 + 归档 ──────────────────────────────

  /** 命中元数据（衰减重排输入）：id → { hits, lastHitAt }。未知 id 不出现。 */
  hitsOf(ids: string[]): Record<string, { hits: number; lastHitAt: string | null }> {
    const out: Record<string, { hits: number; lastHitAt: string | null }> = {};
    if (!ids.length) return out;
    const placeholders = ids.map(() => '?').join(', ');
    for (const result of this.db.exec(
      `SELECT id, hits, last_hit_at FROM entries WHERE id IN (${placeholders})`,
      ids as SqlValue[],
    )) {
      for (const row of result.values) {
        out[String(row[0])] = { hits: Number(row[1] ?? 0), lastHitAt: row[2] === null ? null : String(row[2]) };
      }
    }
    return out;
  }

  /** 检索命中：计数 +1、last_hit_at 刷新（衰减排序的 frequency 输入）。 */
  async incrementHits(ids: string[], now = new Date().toISOString()): Promise<void> {
    const live = ids.filter(id => this.hitsOf([id])[id] !== undefined);
    if (!live.length) return;
    const placeholders = live.map(() => '?').join(', ');
    this.db.run(
      `UPDATE entries SET hits = hits + 1, last_hit_at = ? WHERE id IN (${placeholders})`,
      [now, ...live] as SqlValue[],
    );
    await this.persist();
  }

  /** 归档过期条目（90 天未被命中）：以 last_hit_at（从未命中则 time）与现在比较。
   * 只归档不改删——归档区默认检索不包含，仍可查（设计文档第六节）。 */
  async archiveStale(days = 90, now = new Date().toISOString()): Promise<number> {
    const cutoff = new Date(new Date(now).getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    this.db.run(
      `UPDATE entries SET archived = 1
       WHERE archived = 0 AND COALESCE(last_hit_at, time) < ?`,
      [cutoff],
    );
    const removed = this.db.getRowsModified();
    if (removed) await this.persist();
    return removed;
  }

  /** 手动归档单条（冲突仲裁"合并"时归档重复方）。 */
  async archiveEntry(id: string): Promise<void> {
    this.db.run('UPDATE entries SET archived = 1 WHERE id = ?', [id]);
    await this.persist();
  }

  // ── 冲突仲裁队列（T5.2）────────────────────────────────────────────

  /** 记录冲突（幂等：同 (dup,keep) 对只保留一条，score 取历史最高）。 */
  async recordConflict(conflict: { project: string; keepId: string; dupId: string; score: number }, now = new Date().toISOString()): Promise<boolean> {
    const id = `${conflict.dupId}::${conflict.keepId}`;
    const existed = this.db.exec('SELECT score, status FROM conflicts WHERE id = ?', [id]);
    if (existed.length) {
      const prevStatus = String(existed[0].values[0]?.[1] ?? 'pending');
      // 已裁决（merged/discarded）= 用户的最终决策，只留痕不重开：
      // 否则下一轮采集分数略高就把用户处理过的冲突重新塞回队列，且会覆盖 resolved_at。
      if (prevStatus !== 'pending') return false;
      const prev = Number(existed[0].values[0]?.[0] ?? 0);
      if (conflict.score > prev) {
        this.db.run('UPDATE conflicts SET score = ?, status = ?, created_at = ?, resolved_at = NULL WHERE id = ?',
          [conflict.score, 'pending', now, id]);
        await this.persist();
      }
      return false;
    }
    this.db.run(
      `INSERT INTO conflicts (id, project, keep_id, dup_id, score, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      [id, conflict.project, conflict.keepId, conflict.dupId, conflict.score, now],
    );
    await this.persist();
    return true;
  }

  /** 仲裁队列（pending 优先 + 分数降序），带双方条目内容供人工确认。 */
  listConflicts(status: 'pending' | 'merged' | 'discarded' | 'all' = 'pending', limit = 100): Array<{
    id: string; project: string; score: number; status: string; createdAt: string;
    keep: (MemoryEntry & { archived: boolean }) | null;
    dup: (MemoryEntry & { archived: boolean }) | null;
  }> {
    const where = status === 'all' ? '' : `WHERE status = '${status}'`;
    const rows: Array<{ id: string; project: string; keepId: string; dupId: string; score: number; status: string; createdAt: string }> = [];
    for (const result of this.db.exec(
      `SELECT id, project, keep_id, dup_id, score, status, created_at FROM conflicts ${where} ORDER BY score DESC LIMIT ?`,
      [limit],
    )) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), project: String(row[1]), keepId: String(row[2]), dupId: String(row[3]),
          score: Number(row[4]), status: String(row[5]), createdAt: String(row[6]),
        });
      }
    }
    return rows.map(r => ({
      id: r.id, project: r.project, score: r.score, status: r.status, createdAt: r.createdAt,
      keep: this.getEntries([r.keepId])[0] ?? null,
      dup: this.getEntries([r.dupId])[0] ?? null,
    }));
  }

  /** 人工裁决：merged = 归档重复方（保留 keep）；discarded = 仅关闭队列项（两条都保留）。
   * 返回是否真的裁决了（重复裁决 pending 项返回 false）。 */
  async resolveConflict(id: string, action: 'merged' | 'discarded', now = new Date().toISOString()): Promise<boolean> {
    const found = this.db.exec('SELECT status, dup_id FROM conflicts WHERE id = ?', [id]);
    if (!found.length || String(found[0].values[0]?.[0]) !== 'pending') return false;
    this.db.run('UPDATE conflicts SET status = ?, resolved_at = ? WHERE id = ?', [action, now, id]);
    if (action === 'merged') {
      const dupId = String(found[0].values[0]?.[1] ?? '');
      if (dupId) this.db.run('UPDATE entries SET archived = 1 WHERE id = ?', [dupId]);
    }
    await this.persist();
    return true;
  }

  pendingConflictsCount(): number {
    const result = this.db.exec("SELECT COUNT(*) FROM conflicts WHERE status = 'pending'");
    return Number(result[0]?.values[0]?.[0] ?? 0);
  }

  /** 按 id 精确取条目（记忆包导出的勾选场景；返回顺序与传入 ids 一致，未知 id 跳过）。
   * 附带 archived 标记——语义检索需要按归档过滤。 */
  getEntries(ids: string[]): Array<MemoryEntry & { archived: boolean }> {
    const out: Array<MemoryEntry & { archived: boolean }> = [];
    for (const id of ids) {
      const results = this.db.exec(
        `SELECT id, software, project, content, time, collected_at, confidence, tags, source_path, owner, archived, project_label
         FROM entries WHERE id = ?`,
        [id],
      );
      for (const result of results) {
        for (const row of result.values) {
          out.push(this.rowToEntry({
            id: row[0], software: row[1], project: row[2], content: row[3], time: row[4],
            collected_at: row[5], confidence: row[6], tags: JSON.parse(String(row[7] ?? '[]')) as string[],
            source_path: row[8], owner: row[9], archived: row[10], project_label: row[11],
          }));
        }
      }
    }
    return out;
  }

  /** 标量过滤查询（软件/项目/归档/时间范围/关键词），时间新到旧。 */
  list(query: MemoryQuery = {}): Array<MemoryEntry & { archived: boolean }> {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (query.project) { conditions.push('project = ?'); params.push(query.project); }
    if (query.software) { conditions.push('software = ?'); params.push(query.software); }
    if (query.timeFrom) { conditions.push('time >= ?'); params.push(query.timeFrom); }
    if (query.timeTo) { conditions.push('time <= ?'); params.push(query.timeTo); }
    if (query.keyword?.trim()) {
      // LIKE 通配符转义 + ESCAPE 子句——用户输入含 %/_ 不会意外通配
      const escaped = query.keyword.trim().replace(/[\\%_]/g, ch => `\\${ch}`);
      conditions.push(`(content LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\' OR source_path LIKE ? ESCAPE '\\')`);
      params.push(`%${escaped}%`, `%${escaped}%`, `%${escaped}%`);
    }
    if (!query.includeArchived) conditions.push('archived = 0');
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = query.limit ?? 500;
    const offset = query.offset !== undefined && Number.isInteger(query.offset) && query.offset > 0 ? query.offset : 0;
    const results = this.db.exec(
      `SELECT id, software, project, content, time, collected_at, confidence, tags, source_path, owner, archived, project_label
       FROM entries ${where} ORDER BY time DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const rows: Array<MemoryEntry & { archived: boolean }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push(this.rowToEntry({
          id: row[0], software: row[1], project: row[2], content: row[3], time: row[4],
          collected_at: row[5], confidence: row[6], tags: JSON.parse(String(row[7] ?? '[]')) as string[],
          source_path: row[8], owner: row[9], archived: row[10], project_label: row[11],
        }));
      }
    }
    return rows;
  }

  /** 统计（总览页用）。 */
  stats(): MemoryStats {
    const bySoftware: Record<string, number> = {};
    const byProject: Record<string, number> = {};
    let total = 0;
    for (const result of this.db.exec('SELECT software, project, COUNT(*) FROM entries GROUP BY software, project')) {
      for (const row of result.values) {
        const count = Number(row[2] ?? 0);
        total += count;
        bySoftware[String(row[0])] = (bySoftware[String(row[0])] ?? 0) + count;
        byProject[String(row[1])] = (byProject[String(row[1])] ?? 0) + count;
      }
    }
    const archived = Number(this.db.exec('SELECT COUNT(*) FROM entries WHERE archived = 1')[0]?.values[0]?.[0] ?? 0);
    return { total, archived, bySoftware, byProject };
  }

  /** 各来源最近一次采集时间（条目 collected_at 最大值；总览源卡片展示用）。 */
  latestCollectedBySoftware(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const result of this.db.exec('SELECT software, MAX(collected_at) FROM entries GROUP BY software')) {
      for (const row of result.values) {
        const at = String(row[1] ?? '');
        if (at) out[String(row[0])] = at;
      }
    }
    return out;
  }

  /** 全量原子持久化（SQLite 字节 → atomicWrite）。 */
  async persist(): Promise<void> {
    if (this.readOnly) throw new Error('只读模式下禁止写入/持久化（MCP 侧一律只读）');
    if (!this.file) return;
    const data = this.db.export();
    await atomicWrite(this.file, Buffer.from(data));
  }

  close(): void {
    this.db.close();
    this.processLock?.release();
    this.processLock = null;
  }
}
