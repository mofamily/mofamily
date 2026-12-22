// 墨忆桥（T5.2）：联合检索的记忆门面——只读访问 momemo memory.db（跨产品只读，不写）。
// 形态取舍：墨忆端口（31310）未实装 HTTP 服务——v1 走数据层只读桥（同一数据真源，无网络依赖）；
// 墨忆 HTTP 服务交付后切 HTTP（保持本文件接口不变）。

import fs from 'node:fs/promises';
import path from 'node:path';
import initSqlJs from 'sql.js';
import type { Database } from 'sql.js';
import { productDir } from '@mofamily/kernel';

export interface MemoHit {
  id: string;
  software: string;
  project: string;
  content: string;
  time: string;
  confidence: string;
  source_path: string;
}

/** momemo memory.db 路径（家族统一数据目录）。 */
export function memoDbPath(): string {
  return path.join(productDir('momemo'), 'memory.db');
}

/** 关键词检索墨忆记忆（content/project LIKE；归档排除；时间新到旧）。
 * dbFile 可注入（测试 fixture）；默认 momemo memory.db。
 * 墨忆未安装/库不存在 → 返回空数组（不报错——联合检索是增强不是依赖）。 */
export async function memoSearch(keyword: string, limit = 10, dbFile?: string): Promise<MemoHit[]> {
  if (!keyword.trim()) return [];
  const file = dbFile ?? memoDbPath();
  const bytes = await fs.readFile(file).catch(() => null);
  if (!bytes) return [];
  const SQL = await initSqlJs();
  const db: Database = new SQL.Database(bytes);
  try {
    // 表结构防漂移：先探测 entries 表存在
    const probe = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='entries'");
    if (!probe.length) return [];
    // LIKE 转义必须先转义反斜杠本身，再转义通配符；否则搜索以 \ 结尾的
    // Windows 路径会让 SQLite 报 "LIKE pattern must not end with escape character"。
    const escaped = keyword.trim().replace(/[\\%_]/g, ch => `\\${ch}`);
    const results = db.exec(
      `SELECT id, software, project, content, time, confidence, source_path
       FROM entries WHERE archived = 0
         AND (content LIKE ? ESCAPE '\\' OR project LIKE ? ESCAPE '\\')
       ORDER BY time DESC LIMIT ?`,
      [`%${escaped}%`, `%${escaped}%`, Math.min(Math.max(limit, 1), 50)],
    );
    const hits: MemoHit[] = [];
    for (const result of results) {
      for (const row of result.values) {
        hits.push({
          id: String(row[0]), software: String(row[1]), project: String(row[2]),
          content: String(row[3]), time: String(row[4]), confidence: String(row[5] ?? 'medium'),
          source_path: String(row[6] ?? ''),
        });
      }
    }
    return hits;
  } finally {
    db.close();
  }
}
