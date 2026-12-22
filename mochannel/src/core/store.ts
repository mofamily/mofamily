// channel.db 存取（M1）：任务与结论真源（sql.js WASM，家族统一）。
// 表结构照设计文档 §三（tasks/points；credentials 留 M1.1 凭据流程）。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { Database, SqlValue } from 'sql.js';
import { acquireProcessLock, atomicWrite } from '@mofamily/kernel';
import type { AnalysisResult } from './llm.ts';
import type { AgentProfile, AgentStep, AgentTestResult } from './agents/types.ts';

const DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  site TEXT,
  source_url TEXT,
  title TEXT,
  verdict TEXT,
  user_decision TEXT DEFAULT 'pending',
  status TEXT NOT NULL,
  detail TEXT,
  model TEXT,
  elapsed_ms INTEGER,
  created_at TEXT NOT NULL,
  fail_step TEXT,               -- 最近一次失败停在哪一步（analyze=甄别；其余为空）
  fail_agent TEXT               -- 那一步当时交给谁做（外部 agent 的标识；墨坊或没有记录为空）
);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  total INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ops (
  time TEXT NOT NULL,
  kind TEXT NOT NULL,             -- task/gate/deliver/mokb/system/verify/agent
  text TEXT NOT NULL,
  task_id TEXT
);
CREATE TABLE IF NOT EXISTS points (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  content TEXT NOT NULL,
  anchor TEXT,
  verify_state TEXT DEFAULT 'unverified',
  verify_url TEXT,
  verify_note TEXT
);
CREATE TABLE IF NOT EXISTS "references" (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'references',
  anchor TEXT,
  verify_state TEXT DEFAULT 'unverified',
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliverables (
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (task_id, kind)
);
CREATE TABLE IF NOT EXISTS source_segments (
  task_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  anchor TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (task_id, position)
);
CREATE TABLE IF NOT EXISTS analyses (
  task_id TEXT PRIMARY KEY,
  official_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  time TEXT NOT NULL,
  stage TEXT NOT NULL,            -- analyze/verify/refine/mokb-sync
  target TEXT NOT NULL,           -- mofang/mokb（mobridge 仅为 2026-12-12 前的历史记录保留）
  path TEXT NOT NULL,
  model TEXT,
  request TEXT NOT NULL,
  response TEXT,
  ok INTEGER NOT NULL,
  error TEXT,
  elapsed_ms INTEGER NOT NULL,
  skill TEXT                      -- 技能编号@版本（形如 mochannel.screen@1.0.0）
);
CREATE TABLE IF NOT EXISTS session_bindings (
  source_key TEXT PRIMARY KEY,    -- 数据源键（url 或归档后的文件路径，规范化小写斜杠）
  session_id TEXT NOT NULL,       -- 墨坊会话 id
  session_title TEXT NOT NULL,
  workdir TEXT NOT NULL,          -- 墨坊工作目录（= 数据源子目录）
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS config_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  time TEXT NOT NULL,
  field TEXT NOT NULL,            -- 变更字段（mofangWorkdir/closeAction/outboxDir/…）
  old_value TEXT,
  new_value TEXT,
  origin TEXT NOT NULL DEFAULT '设置页'
);
CREATE TABLE IF NOT EXISTS agent_mcp_servers (
  id TEXT PRIMARY KEY,            -- agent 标识（如 workbuddy / qoder）
  name TEXT NOT NULL,            -- 显示名
  command TEXT NOT NULL,         -- MCP server 启动命令（如 node / npx）
  args TEXT NOT NULL DEFAULT '',  -- 命令参数（逗号分隔）
  enabled INTEGER NOT NULL DEFAULT 0  -- 是否启用
);
-- 外部 agent 档案（《外部Agent接入方案》第四节）。agent_mcp_servers 是 2026-12-12 的旧表：
-- 打开数据库时把它的行迁到这里（接入方式 = MCP），旧表保留不删。
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  method TEXT NOT NULL,          -- mcp / command / pull / hub
  config TEXT NOT NULL,          -- 接入参数（JSON）
  enabled INTEGER NOT NULL DEFAULT 0,
  steps TEXT NOT NULL,           -- 能做哪几步（JSON 字符串数组：analyze/verify/source）
  last_test TEXT,                -- 最近一次测试的结果（JSON）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export type CallStage = 'analyze' | 'verify' | 'refine' | 'mokb-sync' | 'source-agent';
/** 对方是谁：内置产品名，或某个外部 agent 的标识（与 call-log.ts 的 CallTarget 同形）。 */
export type CallTarget = 'mobridge' | 'mofang' | 'mokb' | (string & {});

export interface CallRow {
  id: number;
  task_id: string;
  time: string;
  stage: CallStage;
  target: CallTarget;
  path: string;
  model: string | null;
  request: string;
  response: string | null;
  ok: boolean;
  error: string | null;
  elapsed_ms: number;
  skill: string | null;
}

export type TaskStatus = 'queued' | 'extracting' | 'analyzing' | 'gating' | 'verifying' | 'refining' | 'generating' | 'done' | 'stopped' | 'failed';

export interface TaskRow {
  id: string;
  source_type: string;
  site: string | null;
  source_url: string | null;
  title: string | null;
  verdict: 'useful' | 'leisure' | null;
  user_decision: 'pending' | 'approved' | 'rejected' | 'modified';
  status: TaskStatus;
  detail: string | null;
  model: string | null;
  elapsed_ms: number | null;
  created_at: string;
  batch_id: string | null;
  /** 最近一次失败停在哪一步（目前只记 analyze=甄别）；不是这类失败为空。 */
  fail_step: string | null;
  /** 那一步当时交给哪个外部 agent 做（标识）；墨坊或没有记录为空。失败卡据此给出「重新调用它 / 换一个」。 */
  fail_agent: string | null;
}

export interface PointRow {
  id: string;
  task_id: string;
  content: string;
  anchor: string | null;
  verify_state: string;
  verify_url: string | null;
  verify_note: string | null;
}

export interface ReferenceRow {
  id: string;
  task_id: string;
  target: string;
  kind: 'references';
  anchor: string | null;
  verify_state: string;
  note: string | null;
  created_at: string;
}

export class ChannelStore {
  private db!: Database;
  private file: string | null;
  private processLock: { release(): void } | null = null;
  /** 打开时发现旧库损坏留档的路径（null = 没发生过）；UI 层据此提示一次。 */
  corruptBackup: string | null = null;

  private constructor(file: string | null) {
    this.file = file;
  }

  /** 打开（文件存在则整库接管恢复；损坏留档降级空库——家族统一修法）。 */
  static async open(file?: string): Promise<ChannelStore> {
    const store = new ChannelStore(file ?? null);
    if (file) store.processLock = await acquireProcessLock(file);
    try {
      const SQL = await initSqlJs();
      store.db = new SQL.Database();
      if (file) {
        const bytes = await fs.readFile(file).catch(() => null);
        if (bytes) {
          let restored: Database | null = null;
          try {
            restored = new SQL.Database(bytes);
            restored.exec('SELECT id FROM tasks LIMIT 1');
            store.db.close();
            store.db = restored;
            restored = null;
          } catch {
            restored?.close();
            restored = null;
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
            const backup = `${file}.corrupt-${stamp}.bak`;
            await fs.rename(file, backup).catch(() => {});
            store.corruptBackup = backup;
            console.warn(`[mochannel] channel.db 损坏，已留档为 ${backup}，按空库起步`);
          }
        }
      }
      store.db.exec(DDL);
      store.migrate();
      await store.recoverInterruptedTasks();
      return store;
    } catch (error) {
      store.db?.close();
      store.processLock?.release();
      throw error;
    }
  }

  /** 旧 channel.db 幂等补列；不重建表、不丢历史。 */
  private migrate(): void {
    const columns = this.db.exec('PRAGMA table_info(tasks)')[0]?.values.map(row => String(row[1])) ?? [];
    if (!columns.includes('batch_id')) this.db.exec('ALTER TABLE tasks ADD COLUMN batch_id TEXT');
    // call_log 的 skill 列是后加的：旧库补列，不重建表、不丢已有记录。
    const callColumns = this.db.exec('PRAGMA table_info(call_log)')[0]?.values.map(row => String(row[1])) ?? [];
    if (callColumns.length && !callColumns.includes('skill')) this.db.exec('ALTER TABLE call_log ADD COLUMN skill TEXT');
    // 失败发生在哪一步、交给谁做的（2026-12-20 外部 agent 接入）：旧库补列，已有任务的这两列为空。
    if (!columns.includes('fail_step')) this.db.exec('ALTER TABLE tasks ADD COLUMN fail_step TEXT');
    if (!columns.includes('fail_agent')) this.db.exec('ALTER TABLE tasks ADD COLUMN fail_agent TEXT');
    this.migrateLegacyAgentServers();
  }

  /** 旧表 agent_mcp_servers（只存了启动命令）的行迁进 agents 表：接入方式按 MCP、原来的启用状态照搬。
   *  旧表没记「能做哪几步」，迁过来的档案这一项为空——要用户在设置里选好后才能被安排使用。旧表保留不删。 */
  private migrateLegacyAgentServers(): void {
    const legacy = this.db.exec('SELECT id, name, command, args, enabled FROM agent_mcp_servers')[0]?.values ?? [];
    if (!legacy.length) return;
    const now = new Date().toISOString();
    let changed = false;
    for (const row of legacy) {
      const id = String(row[0] ?? '');
      if (!id) continue;
      const exists = this.db.exec('SELECT 1 FROM agents WHERE id = ?', [id])[0]?.values.length;
      if (exists) continue;
      const args = String(row[3] ?? '').split(',').map(item => item.trim()).filter(Boolean);
      this.db.run(
        `INSERT INTO agents (id, name, method, config, enabled, steps, last_test, created_at, updated_at) VALUES (?, ?, 'mcp', ?, ?, '[]', NULL, ?, ?)`,
        [id, String(row[1] ?? id), JSON.stringify({ command: String(row[2] ?? ''), args }), Number(row[4]) === 1 ? 1 : 0, now, now] as SqlValue[],
      );
      changed = true;
    }
    if (changed) void this.persist();
  }

  /** 非决策门的在途任务没有可恢复控制器，重启后明确停止，避免永久显示“处理中”。 */
  private async recoverInterruptedTasks(): Promise<void> {
    const statuses = ['queued', 'extracting', 'analyzing', 'verifying', 'refining', 'generating'];
    const placeholders = statuses.map(() => '?').join(',');
    const interrupted = this.db.exec(`SELECT id FROM tasks WHERE status IN (${placeholders})`, statuses);
    const ids = interrupted.flatMap(table => table.values.map(row => String(row[0])));
    if (!ids.length) return;
    const detail = '上次退出时任务尚未完成，已停止；请重新接入来源';
    this.db.run(`UPDATE tasks SET status = 'stopped', detail = ? WHERE status IN (${placeholders})`, [detail, ...statuses] as SqlValue[]);
    const now = new Date().toISOString();
    for (const id of ids) {
      this.db.run('INSERT INTO ops (time, kind, text, task_id) VALUES (?, ?, ?, ?)', [now, 'system', detail, id] as SqlValue[]);
    }
    await this.persist();
  }

  async createBatch(id: string, sourceType: string, total: number): Promise<void> {
    this.db.run('INSERT INTO batches (id, source_type, total, created_at) VALUES (?, ?, ?, ?)', [id, sourceType, total, new Date().toISOString()] as SqlValue[]);
    await this.persist();
  }

  /** 新任务（甄别开始前入队：决策门之前只有内部状态，零外部副作用）。 */
  async createTask(input: { id: string; sourceType: string; site: string; url: string; title: string; batchId?: string }): Promise<void> {
    this.db.run(
      `INSERT INTO tasks (id, source_type, site, source_url, title, user_decision, status, created_at, batch_id)
       VALUES (?, ?, ?, ?, ?, 'pending', 'queued', ?, ?)`,
      [input.id, input.sourceType, input.site, input.url, input.title, new Date().toISOString(), input.batchId ?? null] as SqlValue[],
    );
    await this.persist();
  }

  async setTaskStatus(id: string, status: TaskStatus, detail?: string, model?: string): Promise<void> {
    this.db.run(
      'UPDATE tasks SET status = ?, detail = COALESCE(?, detail), model = COALESCE(?, model) WHERE id = ?',
      [status, detail ?? null, model ?? null, id] as SqlValue[],
    );
    await this.persist();
  }

  /** 操作记录（家族 op_log 模式）：谁在什么时候做了什么，任务 id 可关联。 */
  async recordOp(kind: 'task' | 'gate' | 'deliver' | 'mokb' | 'system' | 'verify' | 'agent', text: string, taskId?: string): Promise<void> {
    this.db.run(
      'INSERT INTO ops (time, kind, text, task_id) VALUES (?, ?, ?, ?)',
      [new Date().toISOString(), kind, text, taskId ?? null] as SqlValue[],
    );
    await this.persist();
  }

  // ── 墨坊对接：会话绑定 + 配置变更记录（2026-12-08 用户定案）──

  /** 数据源键规范化：url 原样；文件路径统一斜杠小写——同源多次分析绑到同一会话。 */
  static sourceKey(sourceUrl: string | null | undefined): string {
    return String(sourceUrl ?? '').replace(/\\/g, '/').toLowerCase();
  }

  getSessionBinding(sourceUrl: string | null | undefined): { session_id: string; session_title: string; workdir: string } | null {
    const key = ChannelStore.sourceKey(sourceUrl);
    if (!key) return null;
    const result = this.db.exec('SELECT session_id, session_title, workdir FROM session_bindings WHERE source_key = ?', [key]);
    const row = result[0]?.values[0];
    return row ? { session_id: String(row[0]), session_title: String(row[1]), workdir: String(row[2]) } : null;
  }

  async saveSessionBinding(sourceUrl: string | null | undefined, session: { id: string; title: string; workdir: string }): Promise<void> {
    const key = ChannelStore.sourceKey(sourceUrl);
    if (!key) return;
    this.db.run(
      `INSERT INTO session_bindings (source_key, session_id, session_title, workdir, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_key) DO UPDATE SET session_id = excluded.session_id, session_title = excluded.session_title, workdir = excluded.workdir, updated_at = excluded.updated_at`,
      [key, session.id, session.title, session.workdir, new Date().toISOString()] as SqlValue[],
    );
    await this.persist();
  }

  /** 全部会话绑定（设置页「会话绑定」列表；最近更新的在前）。 */
  listSessionBindings(): Array<{ source_key: string; session_id: string; session_title: string; workdir: string; updated_at: string }> {
    const results = this.db.exec('SELECT source_key, session_id, session_title, workdir, updated_at FROM session_bindings ORDER BY updated_at DESC');
    return rowsOf(results, ['source_key', 'session_id', 'session_title', 'workdir', 'updated_at']);
  }

  /** 解除绑定（下次处理这个数据源时重新建会话）。 */
  async deleteSessionBinding(sourceUrl: string | null | undefined): Promise<void> {
    const key = ChannelStore.sourceKey(sourceUrl);
    if (!key) return;
    this.db.run('DELETE FROM session_bindings WHERE source_key = ?', [key]);
    await this.persist();
  }

  /** 配置变更流水（追加只写）：设置页/自动引导的每次实际变更一条，时间线可查。 */
  recordConfigChange(field: string, oldValue: string | null, newValue: string | null, origin = '设置页'): void {
    this.db.run(
      'INSERT INTO config_changes (time, field, old_value, new_value, origin) VALUES (?, ?, ?, ?, ?)',
      [new Date().toISOString(), field, oldValue, newValue, origin] as SqlValue[],
    );
    void this.persist();
  }

  listConfigChanges(limit = 50): Array<{ time: string; field: string; old_value: string | null; new_value: string | null; origin: string }> {
    const result = this.db.exec('SELECT time, field, old_value, new_value, origin FROM config_changes ORDER BY id DESC LIMIT ?', [limit]);
    const rows: Array<{ time: string; field: string; old_value: string | null; new_value: string | null; origin: string }> = [];
    for (const table of result) {
      for (const row of table.values) {
        rows.push({ time: String(row[0]), field: String(row[1]), old_value: row[2] === null ? null : String(row[2]), new_value: row[3] === null ? null : String(row[3]), origin: String(row[4]) });
      }
    }
    return rows;
  }

  /** 一次对外调用（墨桥 / 墨坊 / 墨库）的完整留痕：发出什么、收回什么、多久、成败。 */
  async recordCall(taskId: string, trace: {
    stage: CallStage; target: CallTarget; path: string; model: string | null;
    request: string; response: string | null; ok: boolean; error: string | null; elapsedMs: number; skill?: string | null;
  }): Promise<void> {
    this.db.run(
      `INSERT INTO call_log (task_id, time, stage, target, path, model, request, response, ok, error, elapsed_ms, skill)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [taskId, new Date().toISOString(), trace.stage, trace.target, trace.path, trace.model, trace.request, trace.response, trace.ok ? 1 : 0, trace.error, trace.elapsedMs, trace.skill ?? null] as SqlValue[],
    );
    await this.persist();
  }

  /** 某任务的调用记录（按发生先后）。 */
  callsOf(taskId: string): CallRow[] {
    const results = this.db.exec(
      'SELECT id, task_id, time, stage, target, path, model, request, response, ok, error, elapsed_ms, skill FROM call_log WHERE task_id = ? ORDER BY id',
      [taskId],
    );
    return rowsOf<CallRow>(results, ['id', 'task_id', 'time', 'stage', 'target', 'path', 'model', 'request', 'response', 'ok', 'error', 'elapsed_ms', 'skill'])
      .map(row => ({ ...row, ok: Number(row.ok) === 1, elapsed_ms: Number(row.elapsed_ms) }));
  }

  /** 最近的调用记录（跨任务，新到旧；2026-12-07 任务轨迹用——快照不再只带活跃任务的调用）。 */
  listCalls(limit = 120): CallRow[] {
    const results = this.db.exec(
      'SELECT id, task_id, time, stage, target, path, model, request, response, ok, error, elapsed_ms, skill FROM call_log ORDER BY id DESC LIMIT ?',
      [limit],
    );
    return rowsOf<CallRow>(results, ['id', 'task_id', 'time', 'stage', 'target', 'path', 'model', 'request', 'response', 'ok', 'error', 'elapsed_ms', 'skill'])
      .map(row => ({ ...row, ok: Number(row.ok) === 1, elapsed_ms: Number(row.elapsed_ms) }));
  }

  /** 操作记录（新到旧）。 */
  listOps(limit = 60): Array<{ time: string; kind: string; text: string; task_id: string | null }> {
    const results = this.db.exec(
      'SELECT time, kind, text, task_id FROM ops ORDER BY rowid DESC LIMIT ?',
      [limit],
    );
    const rows: Array<{ time: string; kind: string; text: string; task_id: string | null }> = [];
    for (const result of results) {
      for (const row of result.values) {
        rows.push({ time: String(row[0]), kind: String(row[1]), text: String(row[2]), task_id: row[3] === null || row[3] === undefined ? null : String(row[3]) });
      }
    }
    return rows;
  }

  async setTaskTitle(id: string, title: string): Promise<void> {
    this.db.run('UPDATE tasks SET title = ? WHERE id = ?', [title, id] as SqlValue[]);
    await this.persist();
  }

  async setElapsed(id: string, elapsedMs: number): Promise<void> {
    this.db.run('UPDATE tasks SET elapsed_ms = ? WHERE id = ?', [elapsedMs, id] as SqlValue[]);
  }

  /** 甄别结论落库（status → gating，等用户决策；产物不落盘——决策门前零副作用）。得出结论即清掉上一次的失败记录。 */
  async saveAnalysis(id: string, verdict: 'useful' | 'leisure', analysis: AnalysisResult, elapsedMs: number): Promise<void> {
    this.db.run(
      `UPDATE tasks SET verdict = ?, status = 'gating', detail = ?, model = ?, elapsed_ms = ?, fail_step = NULL, fail_agent = NULL WHERE id = ?`,
      [verdict, analysis.reason, analysis.model, elapsedMs, id] as SqlValue[],
    );
    this.db.run('DELETE FROM points WHERE task_id = ?', [id] as SqlValue[]);
    this.db.run('DELETE FROM "references" WHERE task_id = ?', [id] as SqlValue[]);
    this.db.run('INSERT OR REPLACE INTO analyses (task_id, official_json) VALUES (?, ?)', [id, JSON.stringify(analysis.official)] as SqlValue[]);
    const pointId = pointIdFactory(id);
    for (const point of analysis.points) {
      this.db.run(
        `INSERT OR REPLACE INTO points (id, task_id, content, anchor, verify_state)
         VALUES (?, ?, ?, ?, 'unverified')`,
        [pointId(point.content), id, point.content, point.anchor] as SqlValue[],
      );
    }
    await this.persist();
  }

  /** 用户决策：approved/modified → generating 出口；rejected → 归档消遣或不留。 */
  async decide(id: string, decision: 'approved' | 'rejected' | 'modified', verdict: 'useful' | 'leisure', editedPoints?: Array<{ content: string; anchor: string }>): Promise<void> {
    this.db.run(
      `UPDATE tasks SET user_decision = ?, verdict = ?, status = 'generating' WHERE id = ?`,
      [decision, verdict, id] as SqlValue[],
    );
    if (editedPoints) {
      this.db.run('DELETE FROM points WHERE task_id = ?', [id] as SqlValue[]);
      this.db.run('DELETE FROM "references" WHERE task_id = ?', [id] as SqlValue[]);
      const pointId = pointIdFactory(id);
      for (const point of editedPoints) {
        this.db.run(
          `INSERT OR REPLACE INTO points (id, task_id, content, anchor, verify_state)
           VALUES (?, ?, ?, ?, 'unverified')`,
          [pointId(point.content), id, point.content, point.anchor] as SqlValue[],
        );
      }
    }
    await this.persist();
  }

  async finishTask(id: string, status: TaskStatus, detail: string): Promise<void> {
    this.db.run('UPDATE tasks SET status = ?, detail = ? WHERE id = ?', [status, detail, id] as SqlValue[]);
    await this.persist();
  }

  /** 记下（或清掉）「最近一次失败停在哪一步、当时交给哪个外部 agent」；界面据此在失败卡上给出重试的选择。 */
  async setTaskFailure(id: string, step: AgentStep | null, agentId: string | null): Promise<void> {
    this.db.run('UPDATE tasks SET fail_step = ?, fail_agent = ? WHERE id = ?', [step, agentId, id] as SqlValue[]);
    await this.persist();
  }

  async saveSegments(taskId: string, segments: Array<{ anchor: string; text: string }>): Promise<void> {
    this.db.run('DELETE FROM source_segments WHERE task_id = ?', [taskId] as SqlValue[]);
    segments.forEach((segment, position) => {
      this.db.run('INSERT INTO source_segments (task_id, position, anchor, text) VALUES (?, ?, ?, ?)', [taskId, position, segment.anchor, segment.text] as SqlValue[]);
    });
    await this.persist();
  }

  segmentsOf(taskId: string): Array<{ anchor: string; text: string }> {
    const results = this.db.exec('SELECT anchor, text FROM source_segments WHERE task_id = ? ORDER BY position', [taskId]);
    return rowsOf<{ anchor: string; text: string }>(results, ['anchor', 'text']);
  }

  /** 文本化时留下的限制说明（例如「图片里的字由文字识别得到」）——重新甄别时要如实再告诉 agent 一次。 */
  textNoteOf(taskId: string): string | undefined {
    const prefix = '文本化说明：';
    const results = this.db.exec("SELECT text FROM ops WHERE task_id = ? AND kind = 'task' AND text LIKE ? ORDER BY rowid DESC LIMIT 1", [taskId, `${prefix}%`]);
    const text = results[0]?.values[0]?.[0];
    return typeof text === 'string' && text.length > prefix.length ? text.slice(prefix.length) : undefined;
  }

  officialOf(taskId: string): string[] {
    const result = this.db.exec('SELECT official_json FROM analyses WHERE task_id = ?', [taskId]);
    try { return JSON.parse(String(result[0]?.values[0]?.[0] ?? '[]')) as string[]; } catch { return []; }
  }

  async setVerification(id: string, state: string, url: string | null, note: string): Promise<void> {
    this.db.run('UPDATE points SET verify_state = ?, verify_url = ?, verify_note = ? WHERE id = ?', [state, url, note, id] as SqlValue[]);
    await this.persist();
  }

  /** M2 来源/验证引用边真源；同一 task+target+anchor 幂等替换。 */
  async replaceReferences(taskId: string, refs: Array<{ target: string; anchor?: string | null; state?: string; note?: string | null }>): Promise<void> {
    this.db.run('DELETE FROM "references" WHERE task_id = ?', [taskId] as SqlValue[]);
    refs.forEach((ref, index) => {
      this.db.run(
        'INSERT OR REPLACE INTO "references" (id, task_id, target, kind, anchor, verify_state, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [`${taskId}#ref${index}`, taskId, ref.target, 'references', ref.anchor ?? null, ref.state ?? 'unverified', ref.note ?? null, new Date().toISOString()] as SqlValue[],
      );
    });
    await this.persist();
  }

  referencesOf(taskId: string): ReferenceRow[] {
    const results = this.db.exec('SELECT id, task_id, target, kind, anchor, verify_state, note, created_at FROM "references" WHERE task_id = ? ORDER BY rowid', [taskId]);
    return rowsOf<ReferenceRow>(results, ['id', 'task_id', 'target', 'kind', 'anchor', 'verify_state', 'note', 'created_at']);
  }

  async saveDeliverables(taskId: string, files: Array<{ kind: 'markdown' | 'html' | 'references'; path: string }>): Promise<void> {
    this.db.run('DELETE FROM deliverables WHERE task_id = ?', [taskId] as SqlValue[]);
    for (const file of files) {
      this.db.run('INSERT OR REPLACE INTO deliverables (task_id, kind, path) VALUES (?, ?, ?)', [taskId, file.kind, file.path] as SqlValue[]);
    }
    await this.persist();
  }

  async clearDeliverables(taskId: string): Promise<void> {
    this.db.run('DELETE FROM deliverables WHERE task_id = ?', [taskId] as SqlValue[]);
    await this.persist();
  }

  deliverablesOf(taskId: string): Array<{ task_id: string; kind: string; path: string }> {
    const results = this.db.exec('SELECT task_id, kind, path FROM deliverables WHERE task_id = ? ORDER BY kind', [taskId]);
    return rowsOf<{ task_id: string; kind: string; path: string }>(results, ['task_id', 'kind', 'path']);
  }

  task(id: string): TaskRow | null {
    const results = this.db.exec(`SELECT ${TASK_FIELDS.join(', ')} FROM tasks WHERE id = ?`, [id]);
    return rowsOf<TaskRow>(results, [...TASK_FIELDS])[0] ?? null;
  }

  pointsOf(taskId: string): PointRow[] {
    const results = this.db.exec(
      'SELECT id, task_id, content, anchor, verify_state, verify_url, verify_note FROM points WHERE task_id = ? ORDER BY rowid',
      [taskId],
    );
    return rowsOf<PointRow>(results, ['id', 'task_id', 'content', 'anchor', 'verify_state', 'verify_url', 'verify_note']);
  }

  /** 任务历史（新到旧，取 50 条——UI 历史列表）。 */
  recentTasks(limit = 50): TaskRow[] {
    const results = this.db.exec(`${TASK_SELECT} ORDER BY created_at DESC LIMIT ?`, [limit]);
    return rowsOf<TaskRow>(results, [...TASK_FIELDS]);
  }

  /** 等在决策门的任务（全部，旧到新——不受「最近 N 条」限制）。
   *  后来接入的任务再多，也不能把等在决策门的任务挤出界面：挤出去后选不到它、没法决策，队列就永远停在它后面。 */
  gatingTasks(): TaskRow[] {
    return rowsOf<TaskRow>(this.db.exec(`${TASK_SELECT} WHERE status = 'gating' ORDER BY created_at ASC`), [...TASK_FIELDS]);
  }

  // ── 外部 agent 档案（《外部Agent接入方案》第四节）──
  agents(): AgentProfile[] {
    const results = this.db.exec('SELECT id, name, method, config, enabled, steps, last_test, created_at, updated_at FROM agents ORDER BY created_at, id');
    return results.flatMap(table => table.values.map(row => {
      let config: Record<string, unknown> = {};
      try { config = JSON.parse(String(row[3] ?? '{}')) as Record<string, unknown>; } catch { config = {}; }
      let steps: AgentStep[] = [];
      try { steps = JSON.parse(String(row[5] ?? '[]')) as AgentStep[]; } catch { steps = []; }
      let lastTest: AgentTestResult | null = null;
      try { lastTest = row[6] === null || row[6] === undefined ? null : JSON.parse(String(row[6])) as AgentTestResult; } catch { lastTest = null; }
      return {
        id: String(row[0]), name: String(row[1]), method: String(row[2]) as AgentProfile['method'], config,
        enabled: Number(row[4]) === 1, steps, lastTest, createdAt: String(row[7]), updatedAt: String(row[8]),
      };
    }));
  }

  /** 新增或整个替换一份档案。 */
  async saveAgent(profile: AgentProfile): Promise<void> {
    this.db.run(
      `INSERT INTO agents (id, name, method, config, enabled, steps, last_test, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, method=excluded.method, config=excluded.config, enabled=excluded.enabled,
         steps=excluded.steps, last_test=excluded.last_test, updated_at=excluded.updated_at`,
      [profile.id, profile.name, profile.method, JSON.stringify(profile.config), profile.enabled ? 1 : 0, JSON.stringify(profile.steps),
        profile.lastTest ? JSON.stringify(profile.lastTest) : null, profile.createdAt, profile.updatedAt] as SqlValue[],
    );
    await this.persist();
  }

  async deleteAgent(id: string): Promise<void> {
    this.db.run('DELETE FROM agents WHERE id = ?', [id]);
    await this.persist();
  }

  async persist(): Promise<void> {
    if (!this.file) return;
    await atomicWrite(this.file, Buffer.from(this.db.export()));
  }

  close(): void {
    this.db.close();
    this.processLock?.release();
    this.processLock = null;
  }
}

function pointsIdSeq(content: string): string {
  // 知识点 id：内容 hash 截断（确定性、重放安全）
  let hash = 0;
  for (let i = 0; i < content.length; i++) hash = (hash * 31 + content.charCodeAt(i)) >>> 0;
  return hash.toString(16).slice(0, 12);
}

/** 一个任务内的知识点 id 生成器：内容 hash + 同内容的第几次出现。
 *  模型会对重复出现的句子给出两条同内容、不同锚点的知识点——id 只按内容算的话后一条会覆盖前一条
 *  （INSERT OR REPLACE），决策门上的条数和模型给的、产物里的对不上。第一条的 id 保持原样（老数据不变）。 */
function pointIdFactory(taskId: string): (content: string) => string {
  const seen = new Map<string, number>();
  return content => {
    const seq = pointsIdSeq(content);
    const nth = seen.get(seq) ?? 0;
    seen.set(seq, nth + 1);
    return nth === 0 ? `${taskId}#${seq}` : `${taskId}#${seq}-${nth}`;
  };
}

function rowsOf<T>(results: Array<{ columns: string[]; values: SqlValue[][] }>, fields: string[]): T[] {
  const rows: T[] = [];
  for (const result of results) {
    for (const row of result.values) {
      const obj: Record<string, unknown> = {};
      fields.forEach((name, i) => { obj[name] = row[i] ?? null; });
      rows.push(obj as T);
    }
  }
  return rows;
}

/** 任务清单读取共用的列（recentTasks / gatingTasks）。 */
const TASK_FIELDS = ['id', 'source_type', 'site', 'source_url', 'title', 'verdict', 'user_decision', 'status', 'detail', 'model', 'elapsed_ms', 'created_at', 'batch_id', 'fail_step', 'fail_agent'];
const TASK_SELECT = `SELECT ${TASK_FIELDS.join(', ')} FROM tasks`;
