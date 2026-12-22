// kb.db 存取层（T1.4）：SQLite（sql.js WASM，家族统一）+ 全量原子持久化。
// DDL 按设计文档第三节（chunks/nodes/edges/timeline 四表）——M1 只写 chunks，其余表建好待 M3/M4。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { Database, SqlValue } from 'sql.js';
import { acquireProcessLock, atomicWrite, OWNER, productDir } from '@mofamily/kernel';
import type { ChunkDraft } from './chunks.ts';
import { docTypeOf } from './chunks.ts';

const DDL = `
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  doc_path TEXT NOT NULL,
  section TEXT,
  content TEXT NOT NULL,
  line_start INTEGER,
  line_end INTEGER,
  project TEXT NOT NULL,
  updated_at TEXT,
  hash TEXT,
  owner TEXT,
  -- T2.3：文档类型（过滤维度；旧库由 ALTER 迁移补齐）
  doc_type TEXT
);
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT, path TEXT, time TEXT
);
CREATE TABLE IF NOT EXISTS edges (
  from_id TEXT, to_id TEXT,
  kind TEXT NOT NULL,
  time TEXT, evidence TEXT
);
CREATE TABLE IF NOT EXISTS timeline (
  chunk_id TEXT, event TEXT,
  time TEXT, source TEXT,
  summary TEXT,
  doc_path TEXT,
  batch_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_path);
CREATE INDEX IF NOT EXISTS idx_timeline_doc ON timeline(doc_path);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS op_log (
  id TEXT,
  time TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  detail TEXT
);
-- V20：内容实体与副本（跨目录同一内容的事实化建模）
CREATE TABLE IF NOT EXISTS content_entities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  hash TEXT NOT NULL,
  canonical_path TEXT,
  created_at TEXT,
  owner TEXT
);
CREATE TABLE IF NOT EXISTS content_copies (
  entity_id TEXT NOT NULL,
  doc_path TEXT NOT NULL,
  section TEXT,
  line_start INTEGER,
  line_end INTEGER,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_content_copies_entity ON content_copies(entity_id);
CREATE INDEX IF NOT EXISTS idx_content_copies_doc ON content_copies(doc_path);
-- V21：git 版本历史独立成轨（与 timeline 分表——git 的事不是墨库变更史）
CREATE TABLE IF NOT EXISTS git_commits (
  sha TEXT NOT NULL,
  short TEXT,
  time TEXT,
  author TEXT,
  subject TEXT,
  repo TEXT,
  doc_path TEXT NOT NULL,
  chunk_ids TEXT,
  ranges TEXT,
  PRIMARY KEY (sha, doc_path)
);
CREATE INDEX IF NOT EXISTS idx_git_commits_doc ON git_commits(doc_path);
-- V22：近似重复族（向量层面的"同一份东西"——精确指纹认不出的"差一行"由它认出）
CREATE TABLE IF NOT EXISTS near_groups (
  id TEXT PRIMARY KEY,
  members TEXT,
  docs TEXT,
  similarity REAL,
  created_at TEXT
);
-- 族↔文档成员关系（增量维护用：改动的文档要从旧族里摘掉再重算，
-- 未改动的文档的族必须保留——不能每次扫描全量重建清空）
CREATE TABLE IF NOT EXISTS near_group_docs (
  group_id TEXT NOT NULL,
  doc_path TEXT NOT NULL,
  PRIMARY KEY (group_id, doc_path)
);
CREATE INDEX IF NOT EXISTS idx_near_group_docs_doc ON near_group_docs(doc_path);
-- V23：家族沉淀账本（墨忆/墨镜/墨渠的产物落进墨库后的可追溯记录）
CREATE TABLE IF NOT EXISTS deposits (
  id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  source_path TEXT,
  stored_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  title TEXT,
  note TEXT,
  created_at TEXT,
  owner TEXT
);
CREATE INDEX IF NOT EXISTS idx_deposits_product ON deposits(product);
`;

export interface ChunkRow {
  id: string;
  doc_path: string;
  section: string | null;
  content: string;
  line_start: number;
  line_end: number;
  project: string;
  updated_at: string;
  hash: string;
  /** T2.3：文档类型（markdown/code/config/text/pdf/other）——过滤维度。 */
  doc_type: string;
}

/** 时间线事件（双模式归因）：source = git:<sha>（M3 git 模式，暂缓）| snapshot（快照模式）。 */
export interface TimelineEvent {
  chunk_id: string;
  event: 'created' | 'updated' | 'removed';
  time: string;
  source: string;
  summary: string;
}

/** 项目推导：相对路径第一级目录名；无目录（根级文件）= '(root)'。 */
export function projectOf(relativePath: string): string {
  const segments = relativePath.replace(/\\/g, '/').split('/');
  return segments.length > 1 ? segments[0] : '(root)';
}

/** JSON 数组字段解析（脏数据回落空数组，不抛错卡死用户）。 */
function parseJsonArray(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map(v => String(v)) : [];
  } catch {
    return [];
  }
}

/** JSON 行区间数组解析（脏数据回落空数组）。 */
function parseJsonRanges(value: unknown): Array<{ start: number; end: number }> {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(String(value));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(v => v && typeof v.start === 'number' && typeof v.end === 'number')
      .map(v => ({ start: Number(v.start), end: Number(v.end) }));
  } catch {
    return [];
  }
}

/** JSON 对象数组解析（脏数据回落空数组）。 */
function parseJsonObjects(value: unknown): Array<Record<string, unknown>> {
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.filter(v => v && typeof v === 'object') as Array<Record<string, unknown>> : [];
  } catch {
    return [];
  }
}

export interface KbStoreOpenOptions {
  /** 只读快照：不抢进程锁、不落盘、跳过破坏性迁移（MCP 在服务未运行时用）。 */
  readOnly?: boolean;
}

export class KbStore {
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;
  private readonly readOnly: boolean;
  /** 打开时发现旧库损坏留档的路径（null = 没发生过）；UI 层据此提示一次。 */
  corruptBackup: string | null = null;

  get isReadOnly(): boolean { return this.readOnly; }

  private constructor(file: string | null, readOnly = false) {
    this.file = file;
    this.readOnly = readOnly;
  }

  /** 打开（文件存在则整库接管恢复；损坏留档降级空库）。 */
  static async open(file?: string, opts: KbStoreOpenOptions = {}): Promise<KbStore> {
    const readOnly = opts.readOnly === true;
    const store = new KbStore(file ?? null, readOnly);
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
            restored.exec('SELECT id FROM chunks LIMIT 1');
            store.db.close();
            store.db = restored;
            restored = null;
          } catch {
            restored?.close();
            restored = null;
            if (readOnly) throw new Error('kb.db 损坏或结构不兼容（只读模式不自动留档/重建）');
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
            const backup = `${file}.corrupt-${stamp}.bak`;
            await fs.rename(file, backup).catch(() => {});
            store.corruptBackup = backup;
            console.warn(`[mokb] kb.db 损坏或结构不兼容，已留档为 ${path.basename(backup)}，按空库起步`);
          }
        }
      }
      store.db.exec(DDL);
      try { store.db.exec('ALTER TABLE timeline ADD COLUMN doc_path TEXT'); } catch { /* 已有该列 */ }
      // 2026-12-08 批次标识（用户定案：子事件显式关联父操作 id，不做时间推断）：
      // op_log.id = 一次操作的唯一 id（同次扫描的多条流水共享）；timeline.batch_id = 产生该事件的操作 id。
      try { store.db.exec('ALTER TABLE timeline ADD COLUMN batch_id TEXT'); } catch { /* 已有该列 */ }
      try { store.db.exec('ALTER TABLE op_log ADD COLUMN id TEXT'); } catch { /* 已有该列 */ }
      try { store.db.exec('CREATE INDEX IF NOT EXISTS idx_timeline_batch ON timeline(batch_id)'); } catch { /* 索引建不上不影响功能 */ }
      // V21 口径纠正（2026-12-08 用户指出）：git 版本历史是独立轨道，不能混进墨库变更史——
      // 清掉早期版本写入的 git 事件（source=git:*）。git 历史改为只读实时查询（core/git-history.ts）。
      // T2.3：旧库补 doc_type 列（过滤维度；幂等迁移）
      try { store.db.exec('ALTER TABLE chunks ADD COLUMN doc_type TEXT'); } catch { /* 已有该列 */ }
      // 只读快照不做任何清理性写入（破坏性迁移只能由持写锁的主进程执行）。
      if (!readOnly) {
        try { store.db.exec("DELETE FROM timeline WHERE source LIKE 'git:%'"); } catch { /* 旧库结构差异忽略 */ }
      }
      return store;
    } catch (error) {
      store.db?.close();
      store.processLock?.release();
      throw error;
    }
  }

  /** 写入一批分片（幂等 upsert；一个文档的分片整批替换——旧分片清除防残留）。
   * hash = 文件内容 hash（快照归因用）；updated_at = ISO 时间。
   * 幂等跳过：fileHash 与库内一致（内容未变）→ 不重写、不刷新 updated_at——docsList 的
   * 「最近变更」排序才有真实语义（否则每次全量扫描都把所有文档刷成"刚更新"）。 */
  async replaceDocChunks(docPath: string, drafts: ChunkDraft[], fileHash: string, persist = true): Promise<number> {
    this.assertWritable();
    const existing = this.chunksOfDoc(docPath);
    // 内容未变且分片标识算法未变 → 跳过。hash 相同但旧分片 id 与新草稿一个都对不上，
    // 说明是分片标识升级（如序号规则变更）——照常重建，否则旧 id 会一直留到文件下次修改。
    if (existing.length && existing[0].hash === fileHash && existing.some(row => drafts.some(d => d.id === row.id))) {
      return drafts.length;
    }
    const now = new Date().toISOString();
    this.db.run('DELETE FROM chunks WHERE doc_path = ?', [docPath]);
    for (const d of drafts) {
      this.db.run(
        `INSERT OR REPLACE INTO chunks (id, doc_path, section, content, line_start, line_end, project, updated_at, hash, owner, doc_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [d.id, d.doc_path, d.section, d.content, d.line_start, d.line_end, projectOf(d.doc_path), now, fileHash, OWNER.mokb, docTypeOf(d.doc_path)],
      );
    }
    if (persist) await this.persist();
    return drafts.length;
  }

  /** 删除文档的全部分片（文件被删/重命名时）。 */
  async removeDocChunks(docPath: string): Promise<void> {
    this.assertWritable();
    this.db.run('DELETE FROM chunks WHERE doc_path = ?', [docPath]);
    await this.persist();
  }

  /** 按文档取分片（时间线/边抽取的输入）。 */
  chunksOfDoc(docPath: string): ChunkRow[] {
    const results = this.db.exec(
      `SELECT id, doc_path, section, content, line_start, line_end, project, updated_at, hash, doc_type
       FROM chunks WHERE doc_path = ? ORDER BY line_start`,
      [docPath],
    );
    const rows: ChunkRow[] = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), doc_path: String(row[1]), section: row[2] === null ? null : String(row[2]),
          content: String(row[3]), line_start: Number(row[4]), line_end: Number(row[5]),
          project: String(row[6]), updated_at: String(row[7]), hash: String(row[8]),
          doc_type: row[9] === null || row[9] === undefined ? 'other' : String(row[9]),
        });
      }
    }
    return rows;
  }

  /** 全库统计（chunks/文档数/项目分布）。 */
  stats(): { chunks: number; docs: number; byProject: Record<string, number> } {
    const byProject: Record<string, number> = {};
    let chunks = 0;
    const docs = new Set<string>();
    for (const result of this.db.exec('SELECT doc_path, project FROM chunks')) {
      for (const row of result.values) {
        chunks++;
        docs.add(String(row[0]));
        const p = String(row[1]);
        byProject[p] = (byProject[p] ?? 0) + 1;
      }
    }
    return { chunks, docs: docs.size, byProject };
  }

  /** 文档清单（时间线页选择器；新到旧按 updated_at）。含过滤维度：doc_type + last_change。 */
  docsList(): Array<{ doc_path: string; project: string; chunks: number; updated_at: string; doc_type: string; last_change: string }> {
    const results = this.db.exec(
      `SELECT c.doc_path, c.project, COUNT(*) AS chunks, MAX(c.updated_at) AS updated_at, MAX(c.doc_type) AS doc_type,
              (SELECT MAX(t.time) FROM timeline t WHERE t.doc_path = c.doc_path AND t.event IN ('created','updated')) AS last_change
       FROM chunks c GROUP BY c.doc_path, c.project ORDER BY updated_at DESC`,
    );
    const rows: Array<{ doc_path: string; project: string; chunks: number; updated_at: string; doc_type: string; last_change: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          doc_path: String(row[0]), project: String(row[1]), chunks: Number(row[2]),
          updated_at: String(row[3]),
          doc_type: row[4] === null || row[4] === undefined ? 'other' : String(row[4]),
          last_change: row[5] === null || row[5] === undefined ? '' : String(row[5]),
        });
      }
    }
    return rows;
  }

  /** 过滤维度（T2.3）：文档类型分布 + 内容变更时间范围——给界面填下拉与时间选择器。 */
  filterFacets(): { types: Array<{ type: string; docs: number }>; timeRange: { min: string; max: string } } {
    const types: Array<{ type: string; docs: number }> = [];
    for (const result of this.db.exec('SELECT doc_type, COUNT(DISTINCT doc_path) FROM chunks GROUP BY doc_type ORDER BY doc_type')) {
      for (const row of result.values) {
        types.push({ type: row[0] === null || row[0] === undefined ? 'other' : String(row[0]), docs: Number(row[1]) });
      }
    }
    let min = '';
    let max = '';
    for (const result of this.db.exec("SELECT MIN(time), MAX(time) FROM timeline WHERE event IN ('created','updated')")) {
      for (const row of result.values) {
        min = row[0] === null || row[0] === undefined ? '' : String(row[0]);
        max = row[1] === null || row[1] === undefined ? '' : String(row[1]);
      }
    }
    return { types, timeRange: { min, max } };
  }

  /** 写时间线事件（快照/git 归因的统一入口；批量一次落盘；事件挂 doc_path——removed 分片不在 chunks 表）。
   * batchId（2026-12-08）：产生这批事件的操作 id——与 recordOp 的 id 同值，前端按它精确分组（不做时间推断）。 */
  async recordTimeline(docPath: string, events: TimelineEvent[], persist = true, batchId?: string): Promise<void> {
    this.assertWritable();
    for (const e of events) {
      this.db.run(
        'INSERT INTO timeline (chunk_id, event, time, source, summary, doc_path, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [e.chunk_id, e.event, e.time, e.source, e.summary, docPath, batchId ?? null],
      );
    }
    if (events.length && persist) await this.persist();
  }

  /** 某文档的时间线事件（新到旧）。 */
  timelineOfDoc(docPath: string, limit = 100): TimelineEvent[] {
    const results = this.db.exec(
      `SELECT chunk_id, event, time, source, summary
       FROM timeline WHERE doc_path = ?
       ORDER BY time DESC LIMIT ?`,
      [docPath, limit],
    );
    const rows: TimelineEvent[] = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          chunk_id: String(row[0]), event: String(row[1]) as TimelineEvent['event'],
          time: String(row[2]), source: String(row[3]), summary: String(row[4] ?? ''),
        });
      }
    }
    return rows;
  }

  /** 全库时间线（V18：跨文档全局变更流，新到旧；旧库 doc_path 列可能为 null → ''；batch_id 可能 null）。 */
  timelineAll(limit = 200): Array<TimelineEvent & { doc_path: string; batch_id: string | null }> {
    const results = this.db.exec(
      `SELECT chunk_id, event, time, source, summary, doc_path, batch_id
       FROM timeline ORDER BY time DESC LIMIT ?`,
      [limit],
    );
    const rows: Array<TimelineEvent & { doc_path: string; batch_id: string | null }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          chunk_id: String(row[0]), event: String(row[1]) as TimelineEvent['event'],
          time: String(row[2]), source: String(row[3]), summary: String(row[4] ?? ''),
          doc_path: row[5] === null || row[5] === undefined ? '' : String(row[5]),
          batch_id: row[6] === null || row[6] === undefined ? null : String(row[6]),
        });
      }
    }
    return rows;
  }

  /** 时间线分页（V19 全局变更流滚动加载）：offset 起始 + limit 条 + 可选文档过滤，带总数。 */
  timelinePage(offset = 0, limit = 50, docPath?: string): { events: Array<TimelineEvent & { doc_path: string; batch_id: string | null }>; total: number } {
    const where = docPath ? `WHERE doc_path = ?` : '';
    const args = docPath ? [docPath] : [];
    const totalRows = this.db.exec(`SELECT COUNT(*) FROM timeline ${where}`, args);
    const total = Number(totalRows[0]?.values[0]?.[0] ?? 0);
    const results = this.db.exec(
      `SELECT chunk_id, event, time, source, summary, doc_path, batch_id
       FROM timeline ${where} ORDER BY time DESC LIMIT ? OFFSET ?`,
      [...args, limit, offset],
    );
    const events: Array<TimelineEvent & { doc_path: string; batch_id: string | null }> = [];
    for (const result of results) {
      for (const row of result.values) {
        events.push({
          chunk_id: String(row[0]), event: String(row[1]) as TimelineEvent['event'],
          time: String(row[2]), source: String(row[3]), summary: String(row[4] ?? ''),
          doc_path: row[5] === null || row[5] === undefined ? '' : String(row[5]),
          batch_id: row[6] === null || row[6] === undefined ? null : String(row[6]),
        });
      }
    }
    return { events, total };
  }

  // ── V19：settings 入库（kb.db 单文件随库备份；json 只作一次性导入兜底）──

  getSetting(key: string): string | null {
    const results = this.db.exec('SELECT value FROM settings WHERE key = ?', [key]);
    const v = results[0]?.values[0]?.[0];
    return v === undefined || v === null ? null : String(v);
  }

  async setSetting(key: string, value: string, persist = true): Promise<void> {
    this.assertWritable();
    this.db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, value]);
    if (persist) await this.persist();
  }

  // ── V21：受管目录清单（墨库自己管的落库目录——只有这些目录才 git init + 版本提交）──

  /** 受管目录列表（绝对路径）。设置项缺失 → 空数组（没有任何目录受管，外部目录一律只读）。 */
  managedDirs(): string[] {
    const raw = this.getSetting('managed_dirs');
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
    } catch {
      return []; // 脏数据回落默认值（不抛错卡死用户）
    }
  }

  /** 设置受管目录列表（原子写 + 幂等）。 */
  async setManagedDirs(dirs: string[], persist = true): Promise<void> {
    this.assertWritable();
    const clean = [...new Set(dirs.map(d => d.trim()).filter(Boolean))];
    await this.setSetting('managed_dirs', JSON.stringify(clean), persist);
  }

  // ── V20：内容实体与副本（同一份内容出现在多个目录 → 一个实体 + 多条副本）──

  /** 全库分片（内容实体计算输入；按 doc_path + 行号稳定排序）。 */
  allChunks(): ChunkRow[] {
    const results = this.db.exec(
      `SELECT id, doc_path, section, content, line_start, line_end, project, updated_at, hash, doc_type
       FROM chunks ORDER BY doc_path, line_start`,
    );
    const rows: ChunkRow[] = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), doc_path: String(row[1]), section: row[2] === null ? null : String(row[2]),
          content: String(row[3]), line_start: Number(row[4]), line_end: Number(row[5]),
          project: String(row[6]), updated_at: String(row[7]), hash: String(row[8]),
          doc_type: row[9] === null || row[9] === undefined ? 'other' : String(row[9]),
        });
      }
    }
    return rows;
  }

  /** 幂等重建内容实体与副本（每次扫描后全量重算——指纹是纯函数，结果可复现）。 */
  async replaceContentEntities(
    entities: Array<{ id: string; kind: string; hash: string; canonical_path: string; created_at: string; owner: string }>,
    copies: Array<{ entity_id: string; doc_path: string; section: string | null; line_start: number; line_end: number; updated_at: string }>,
    persist = true,
  ): Promise<void> {
    this.assertWritable();
    this.db.exec('DELETE FROM content_entities');
    this.db.exec('DELETE FROM content_copies');
    for (const e of entities) {
      this.db.run(
        'INSERT INTO content_entities (id, kind, hash, canonical_path, created_at, owner) VALUES (?, ?, ?, ?, ?, ?)',
        [e.id, e.kind, e.hash, e.canonical_path, e.created_at, e.owner],
      );
    }
    for (const c of copies) {
      this.db.run(
        'INSERT INTO content_copies (entity_id, doc_path, section, line_start, line_end, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        [c.entity_id, c.doc_path, c.section, c.line_start, c.line_end, c.updated_at],
      );
    }
    if (persist) await this.persist();
  }

  /** 全部内容实体。 */
  contentEntities(): Array<{ id: string; kind: string; hash: string; canonical_path: string; created_at: string; owner: string }> {
    const results = this.db.exec('SELECT id, kind, hash, canonical_path, created_at, owner FROM content_entities');
    const rows: Array<{ id: string; kind: string; hash: string; canonical_path: string; created_at: string; owner: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), kind: String(row[1]), hash: String(row[2]),
          canonical_path: row[3] === null || row[3] === undefined ? '' : String(row[3]),
          created_at: row[4] === null || row[4] === undefined ? '' : String(row[4]),
          owner: row[5] === null || row[5] === undefined ? '' : String(row[5]),
        });
      }
    }
    return rows;
  }

  /** 某文档参与的副本（同一内容实体的其它文档 + 所在分片位置）。
   * docs = 该内容实体的全部文档路径（本副本 + 其它目录的副本）——UI 的"这份内容还在哪"靠它。 */
  copiesOfDoc(docPath: string): Array<{ entity_id: string; kind: string; hash: string; canonical_path: string; doc_path: string; section: string | null; line_start: number; line_end: number; docs: string[] }> {
    const results = this.db.exec(
      `SELECT c.entity_id, e.kind, e.hash, e.canonical_path, c.doc_path, c.section, c.line_start, c.line_end
       FROM content_copies c JOIN content_entities e ON e.id = c.entity_id
       WHERE c.doc_path = ?
       ORDER BY e.kind, c.entity_id, c.line_start`,
      [docPath],
    );
    const rows: Array<{ entity_id: string; kind: string; hash: string; canonical_path: string; doc_path: string; section: string | null; line_start: number; line_end: number; docs: string[] }> = [];
    for (const result of results) {
      for (const row of result.values) {
        const entityId = String(row[0]);
        const siblings = this.db.exec(
          'SELECT DISTINCT doc_path FROM content_copies WHERE entity_id = ? ORDER BY doc_path',
          [entityId],
        );
        const docs: string[] = [];
        for (const s of siblings) for (const sv of s.values) docs.push(String(sv[0]));
        rows.push({
          entity_id: entityId, kind: String(row[1]), hash: String(row[2]),
          canonical_path: String(row[3]), doc_path: String(row[4]),
          section: row[5] === null || row[5] === undefined ? null : String(row[5]),
          line_start: Number(row[6]), line_end: Number(row[7]),
          docs,
        });
      }
    }
    return rows;
  }

  /** 重复内容分组（同一实体出现在 ≥2 个文档）；按文档数降序。 */
  duplicateGroups(limit = 50): Array<{ entity_id: string; kind: string; hash: string; canonical_path: string; docs: string[] }> {
    const results = this.db.exec(
      `SELECT c.entity_id, e.kind, e.hash, e.canonical_path, COUNT(DISTINCT c.doc_path) AS docs
       FROM content_copies c JOIN content_entities e ON e.id = c.entity_id
       GROUP BY c.entity_id HAVING docs >= 2
       ORDER BY docs DESC, c.entity_id LIMIT ?`,
      [limit],
    );
    const groups: Array<{ entity_id: string; kind: string; hash: string; canonical_path: string; docs: string[] }> = [];
    for (const result of results) {
      for (const row of result.values) {
        const entityId = String(row[0]);
        const docs = this.db.exec(
          'SELECT DISTINCT doc_path FROM content_copies WHERE entity_id = ? ORDER BY doc_path',
          [entityId],
        );
        const docPaths: string[] = [];
        for (const d of docs) for (const dv of d.values) docPaths.push(String(dv[0]));
        groups.push({
          entity_id: entityId, kind: String(row[1]), hash: String(row[2]),
          canonical_path: String(row[3]), docs: docPaths,
        });
      }
    }
    return groups;
  }

  /** 文档 → 内容实体 id（检索去重用；一个文档可参与多个实体，取文件级优先）。 */
  contentEntityOfDoc(docPath: string): string | null {
    const results = this.db.exec(
      `SELECT c.entity_id FROM content_copies c
       JOIN content_entities e ON e.id = c.entity_id
       WHERE c.doc_path = ? ORDER BY CASE e.kind WHEN 'file' THEN 0 ELSE 1 END, c.entity_id LIMIT 1`,
      [docPath],
    );
    const value = results[0]?.values[0]?.[0];
    return value === undefined || value === null ? null : String(value);
  }

  // ── V21：git 版本历史（独立轨道，独立表；不与 timeline 混流）──

  /** 写一批 git 版本记录（幂等 upsert；同 sha+doc 覆盖）。 */
  async recordGitCommits(rows: Array<{ sha: string; short: string; time: string; author: string; subject: string; repo: string; doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }> }>, persist = true): Promise<number> {
    this.assertWritable();
    for (const r of rows) {
      this.db.run(
        `INSERT OR REPLACE INTO git_commits (sha, short, time, author, subject, repo, doc_path, chunk_ids, ranges)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.sha, r.short, r.time, r.author, r.subject, r.repo, r.doc_path,
         JSON.stringify(r.chunk_ids), JSON.stringify(r.ranges)],
      );
    }
    if (rows.length && persist) await this.persist();
    return rows.length;
  }

  /** 某文档的 git 版本历史（新到旧）。 */
  gitCommitsOfDoc(docPath: string, limit = 50): Array<{ sha: string; short: string; time: string; author: string; subject: string; repo: string; doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }> }> {
    const results = this.db.exec(
      `SELECT sha, short, time, author, subject, repo, doc_path, chunk_ids, ranges
       FROM git_commits WHERE doc_path = ? ORDER BY time DESC LIMIT ?`,
      [docPath, limit],
    );
    const rows: Array<{ sha: string; short: string; time: string; author: string; subject: string; repo: string; doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }> }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          sha: String(row[0]), short: String(row[1] ?? ''), time: String(row[2] ?? ''),
          author: String(row[3] ?? ''), subject: String(row[4] ?? ''), repo: String(row[5] ?? ''),
          doc_path: String(row[6]), chunk_ids: parseJsonArray(row[7]), ranges: parseJsonRanges(row[8]),
        });
      }
    }
    return rows;
  }

  // ── V22：按分片 id 回查真源（向量命中 → doc_path/行号）+ 近似重复族 ──

  /** 按分片 id 取分片行（向量检索命中的是 chunk id，需回查真源位置）。 */
  chunksByIds(ids: string[]): ChunkRow[] {
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(',');
    const results = this.db.exec(
      `SELECT id, doc_path, section, content, line_start, line_end, project, updated_at, hash, doc_type
       FROM chunks WHERE id IN (${placeholders}) ORDER BY doc_path, line_start`,
      ids,
    );
    const rows: ChunkRow[] = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), doc_path: String(row[1]), section: row[2] === null ? null : String(row[2]),
          content: String(row[3]), line_start: Number(row[4]), line_end: Number(row[5]),
          project: String(row[6]), updated_at: String(row[7]), hash: String(row[8]),
          doc_type: row[9] === null || row[9] === undefined ? 'other' : String(row[9]),
        });
      }
    }
    return rows;
  }

  // ── V23：家族沉淀账本（沉淀幂等 + 可追溯）──

  /** 写一条沉淀记录（幂等 upsert）。 */
  async recordDeposit(row: { id: string; product: string; source_path: string | null; stored_path: string; content_hash: string; title: string | null; note: string | null; created_at: string; owner: string }, persist = true): Promise<void> {
    this.assertWritable();
    this.db.run(
      'INSERT OR REPLACE INTO deposits (id, product, source_path, stored_path, content_hash, title, note, created_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [row.id, row.product, row.source_path, row.stored_path, row.content_hash, row.title, row.note, row.created_at, row.owner],
    );
    if (persist) await this.persist();
  }

  /** 按沉淀 id 查（幂等判定用）。 */
  depositOf(id: string): { id: string; product: string; stored_path: string; content_hash: string; created_at: string } | null {
    const results = this.db.exec('SELECT id, product, stored_path, content_hash, created_at FROM deposits WHERE id = ?', [id]);
    const row = results[0]?.values[0];
    if (!row) return null;
    return {
      id: String(row[0]), product: String(row[1]), stored_path: String(row[2]),
      content_hash: String(row[3]), created_at: String(row[4]),
    };
  }

  /** 沉淀账本（可按产品过滤；新到旧）。 */
  listDeposits(limit = 100, product?: string): Array<{ id: string; product: string; source_path: string | null; stored_path: string; content_hash: string; title: string | null; note: string | null; created_at: string }> {
    const where = product ? 'WHERE product = ?' : '';
    const args = product ? [product, limit] : [limit];
    const results = this.db.exec(
      `SELECT id, product, source_path, stored_path, content_hash, title, note, created_at
       FROM deposits ${where} ORDER BY created_at DESC LIMIT ?`,
      args,
    );
    const rows: Array<{ id: string; product: string; source_path: string | null; stored_path: string; content_hash: string; title: string | null; note: string | null; created_at: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]), product: String(row[1]),
          source_path: row[2] === null || row[2] === undefined ? null : String(row[2]),
          stored_path: String(row[3]), content_hash: String(row[4]),
          title: row[5] === null || row[5] === undefined ? null : String(row[5]),
          note: row[6] === null || row[6] === undefined ? null : String(row[6]),
          created_at: String(row[7] ?? ''),
        });
      }
    }
    return rows;
  }

  /** 沉淀统计（按产品）。 */
  depositStats(): Array<{ product: string; files: number; latest: string }> {
    const results = this.db.exec('SELECT product, COUNT(*), MAX(created_at) FROM deposits GROUP BY product ORDER BY product');
    const rows: Array<{ product: string; files: number; latest: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ product: String(row[0]), files: Number(row[1]), latest: String(row[2] ?? '') });
      }
    }
    return rows;
  }

  /** 幂等重建近似重复族（向量聚类结果）。
   *  ⚠ 语义：**增量合并**，不是全量重建——族的 id 由成员内容决定（稳定），
   *  同 id 覆盖、未出现的族保留。改动文档的旧族由 purgeNearGroupsForDocs 摘掉后重算。
   *  （早期版本这里 DELETE+INSERT，每次扫描把历史族清空——增量扫描下必错，V22 回归实锤。） */
  async mergeNearGroups(
    groups: Array<{ id: string; members: Array<{ chunk_id: string; doc_path: string }>; docs: string[]; similarity: number; created_at: string }>,
    persist = true,
  ): Promise<void> {
    for (const g of groups) {
      this.db.run(
        'INSERT OR REPLACE INTO near_groups (id, members, docs, similarity, created_at) VALUES (?, ?, ?, ?, ?)',
        [g.id, JSON.stringify(g.members), JSON.stringify(g.docs), g.similarity, g.created_at],
      );
      this.db.run('DELETE FROM near_group_docs WHERE group_id = ?', [g.id]);
      for (const doc of g.docs) {
        this.db.run('INSERT OR REPLACE INTO near_group_docs (group_id, doc_path) VALUES (?, ?)', [g.id, doc]);
      }
    }
    if (groups.length && persist) await this.persist();
  }

  /** 摘掉包含这些文档的族（文档变了 → 旧族结论可能已不成立，重算前先摘）。 */
  async purgeNearGroupsForDocs(docPaths: string[], persist = true): Promise<number> {
    if (!docPaths.length) return 0;
    let removed = 0;
    for (const doc of docPaths) {
      const ids = this.db.exec('SELECT group_id FROM near_group_docs WHERE doc_path = ?', [doc]);
      const groupIds: string[] = [];
      for (const result of ids) for (const row of result.values) groupIds.push(String(row[0]));
      for (const gid of groupIds) {
        this.db.run('DELETE FROM near_groups WHERE id = ?', [gid]);
        this.db.run('DELETE FROM near_group_docs WHERE group_id = ?', [gid]);
        removed++;
      }
    }
    if (removed && persist) await this.persist();
    return removed;
  }

  /** 近似重复族（相似度降序）。 */
  nearGroups(limit = 50): Array<{ id: string; members: Array<{ chunk_id: string; doc_path: string }>; docs: string[]; similarity: number; created_at: string }> {
    const results = this.db.exec('SELECT id, members, docs, similarity, created_at FROM near_groups ORDER BY similarity DESC LIMIT ?', [limit]);
    const rows: Array<{ id: string; members: Array<{ chunk_id: string; doc_path: string }>; docs: string[]; similarity: number; created_at: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          id: String(row[0]),
          members: parseJsonObjects(row[1]) as Array<{ chunk_id: string; doc_path: string }>,
          docs: parseJsonArray(row[2]),
          similarity: Number(row[3] ?? 0),
          created_at: String(row[4] ?? ''),
        });
      }
    }
    return rows;
  }

  /** 全库 git 版本历史（新到旧；给 evidence 边与概览用）。 */  gitCommitsAll(limit = 1000): Array<{ sha: string; short: string; time: string; author: string; subject: string; repo: string; doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }> }> {
    const results = this.db.exec(
      `SELECT sha, short, time, author, subject, repo, doc_path, chunk_ids, ranges
       FROM git_commits ORDER BY time DESC LIMIT ?`,
      [limit],
    );
    const rows: Array<{ sha: string; short: string; time: string; author: string; subject: string; repo: string; doc_path: string; chunk_ids: string[]; ranges: Array<{ start: number; end: number }> }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({
          sha: String(row[0]), short: String(row[1] ?? ''), time: String(row[2] ?? ''),
          author: String(row[3] ?? ''), subject: String(row[4] ?? ''), repo: String(row[5] ?? ''),
          doc_path: String(row[6]), chunk_ids: parseJsonArray(row[7]), ranges: parseJsonRanges(row[8]),
        });
      }
    }
    return rows;
  }

  // ── V19：操作历史（每个用户操作一条流水；detail 存 JSON 明细）──

  async recordOp(kind: 'scan' | 'search' | 'source' | 'config' | 'graph', text: string, detail?: Record<string, unknown>, persist = true, id?: string): Promise<void> {
    this.assertWritable();
    // id：操作唯一标识——同一次操作的每条流水共享（scan 的多条流水由调用方传同一 id）；
    // 未传时自动生成（search/source/config 等单条流水操作），保证 op_log.id 恒非空。
    this.db.run(
      'INSERT INTO op_log (id, time, kind, text, detail) VALUES (?, ?, ?, ?, ?)',
      [id ?? globalThis.crypto.randomUUID(), new Date().toISOString(), kind, text, detail ? JSON.stringify(detail) : null],
    );
    if (persist) await this.persist();
  }

  /** 操作流水（新到旧）；id = 操作唯一标识（旧库行可能为 null）。 */
  listOps(limit = 50): Array<{ id: string | null; time: string; kind: string; text: string; detail: string | null }> {
    const results = this.db.exec(
      'SELECT id, time, kind, text, detail FROM op_log ORDER BY rowid DESC LIMIT ?',
      [limit],
    );
    const rows: Array<{ id: string | null; time: string; kind: string; text: string; detail: string | null }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ id: row[0] === null || row[0] === undefined ? null : String(row[0]), time: String(row[1]), kind: String(row[2]), text: String(row[3]), detail: row[4] === null || row[4] === undefined ? null : String(row[4]) });
      }
    }
    return rows;
  }

  /** 清除一批文档的已入库数据（删除源「清数据」选项）：chunks + timeline 同删。
   * timeline:false 供分片标识升级的全量重建使用——只换 id，不抹掉历史时间线。 */
  async purgeDocs(docPaths: string[], persist = true, opts: { timeline?: boolean } = {}): Promise<number> {
    this.assertWritable();
    const removeTimeline = opts.timeline !== false;
    let n = 0;
    for (const p of docPaths) {
      this.db.run('DELETE FROM chunks WHERE doc_path = ?', [p]);
      if (removeTimeline) this.db.run('DELETE FROM timeline WHERE doc_path = ?', [p]);
      n++;
    }
    if (n && persist) await this.persist();
    return n;
  }

  /** 同项目文档（答案组装器的"关联"段 v1：目录即项目）。 */
  relatedDocs(docPath: string, project: string, limit = 8): Array<{ doc_path: string; project: string; chunks: number }> {
    const results = this.db.exec(
      `SELECT doc_path, project, COUNT(*) FROM chunks
       WHERE project = ? AND doc_path != ? GROUP BY doc_path, project LIMIT ?`,
      [project, docPath, limit],
    );
    const rows: Array<{ doc_path: string; project: string; chunks: number }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ doc_path: String(row[0]), project: String(row[1]), chunks: Number(row[2]) });
      }
    }
    return rows;
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error('只读模式下禁止写入/持久化（MCP 侧一律只读）');
  }

  /** 全量原子持久化。 */
  async persist(): Promise<void> {
    this.assertWritable();
    if (!this.file) return;
    await atomicWrite(this.file, Buffer.from(this.db.export()));
  }

  /** 数据目录（kb.db 所在目录）——向量索引等派生数据放这里（不在源码树里）。 */
  dataDir(): string {
    return this.file ? path.dirname(this.file) : productDir('mokb');
  }

  /** 是否持久化库（有文件）。内存库没有数据目录——**派生数据（向量索引/沉淀库）不得写进生产目录**。 */
  hasFile(): boolean {
    return this.file !== null;
  }

  /** 幂等重建图数据（nodes/edges 表；M4 边抽取的落库口）。 */
  async replaceGraph(nodes: Array<{ id: string; kind: string; title: string; path: string }>, edges: Array<{ from_id: string; to_id: string; kind: string; evidence: string }>, persist = true): Promise<void> {
    this.assertWritable();
    this.db.exec('DELETE FROM nodes');
    this.db.exec('DELETE FROM edges');
    for (const n of nodes) {
      this.db.run('INSERT INTO nodes (id, kind, title, path) VALUES (?, ?, ?, ?)', [n.id, n.kind, n.title, n.path]);
    }
    for (const e of edges) {
      this.db.run('INSERT INTO edges (from_id, to_id, kind, evidence) VALUES (?, ?, ?, ?)', [e.from_id, e.to_id, e.kind, e.evidence]);
    }
    if (persist) await this.persist();
  }

  /** 全部节点（图谱查询输入）。 */
  graphNodes(): Array<{ id: string; kind: string; title: string; path: string }> {
    const results = this.db.exec('SELECT id, kind, title, path FROM nodes');
    const rows: Array<{ id: string; kind: string; title: string; path: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ id: String(row[0]), kind: String(row[1]), title: String(row[2] ?? ''), path: String(row[3] ?? '') });
      }
    }
    return rows;
  }

  /** 全部边（图谱查询输入）。 */
  graphEdges(): Array<{ from_id: string; to_id: string; kind: string; evidence: string }> {
    const results = this.db.exec('SELECT from_id, to_id, kind, evidence FROM edges');
    const rows: Array<{ from_id: string; to_id: string; kind: string; evidence: string }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ from_id: String(row[0]), to_id: String(row[1]), kind: String(row[2]), evidence: String(row[3] ?? '') });
      }
    }
    return rows;
  }

  /** 图统计（图谱页头部）。 */
  graphStats(): { nodes: number; edges: number; byKind: Record<string, number> } {
    const byKind: Record<string, number> = {};
    let edges = 0;
    for (const result of this.db.exec('SELECT kind, COUNT(*) FROM edges GROUP BY kind')) {
      for (const row of result.values) {
        edges += Number(row[1]);
        byKind[String(row[0])] = Number(row[1]);
      }
    }
    const nodeCount = this.db.exec('SELECT COUNT(*) FROM nodes');
    return { nodes: Number(nodeCount[0]?.values[0]?.[0] ?? 0), edges, byKind };
  }

  close(): void {
    this.db.close();
    this.processLock?.release();
    this.processLock = null;
  }
}
