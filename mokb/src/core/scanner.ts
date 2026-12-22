// 扫描器（T1.2）：目录清单 + 忽略规则 + mtime/hash 增量——产出变更文件清单（增/改/删）。
// 扫描只读（家族红线）；hash 用内容 sha1（mtime 不可靠：复制/同步工具会改 mtime 不改内容）。

import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export interface ScanSource {
  /** 扫描根目录（绝对路径）。 */
  root: string;
  /** 忽略规则：目录名或相对路径前缀（如 '.zvec-grep'、'node_modules'）。 */
  ignores: string[];
}

// 忽略规则：默认排除版本/构建/依赖目录，以及**墨库自己的向量索引目录**
// （zvec 集合目录里有被集合句柄占着的 LOCK 文件，扫描进去会 EBUSY 崩掉——V22 实测踩到）。
export const DEFAULT_IGNORES = ['.git', '.zvec-grep', 'node_modules', 'out', 'dist', 'release', 'vectors'];

export interface FileMeta {
  path: string;       // 相对 root 的路径（正斜杠）
  mtimeMs: number;
  hash: string;       // sha1(内容)
}

export interface ScanResult {
  files: FileMeta[];          // 全量当前清单
  added: FileMeta[];
  modified: FileMeta[];
  removed: FileMeta[];        // 上次有、这次没有
  unchangedCount: number;
}

export function contentHash(content: Buffer | string): string {
  return createHash('sha1').update(content).digest('hex');
}

function isIgnored(relativePath: string, ignores: string[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return ignores.some(rule => {
    const segment = rule.replace(/\\/g, '/').replace(/\/$/, '');
    return normalized === segment || normalized.startsWith(`${segment}/`) || normalized.split('/').includes(segment);
  });
}

/** 递归列举目录下所有文件（应用忽略规则；只读）。V19：root 也可以是单个文件（单文件源）。 */
export async function listFiles(root: string, ignores: string[] = DEFAULT_IGNORES): Promise<FileMeta[]> {
  const requested = path.resolve(root);
  const rootReal = await fs.realpath(requested).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!rootReal) return [];
  const rootStat = await fs.stat(rootReal);
  const readFile = async (file: string): Promise<{ content: Buffer; mtimeMs: number } | null> => {
    let handle;
    try {
      handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 文件没了 → 跳过；被别的进程锁住 / 无权限 → 也跳过（典型是 zvec 集合的 LOCK 文件
      // 或正在写入的临时文件——它们不是文档，不该让整次扫描崩掉）。
      if (code === 'ENOENT' || code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return null;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      return { content: await handle.readFile(), mtimeMs: stat.mtimeMs };
    } finally {
      await handle.close();
    }
  };
  // 单文件源：清单只含该文件本身（忽略规则不适用）
  if (rootStat.isFile()) {
    const file = await readFile(rootReal);
    if (!file) return [];
    return [{ path: path.basename(requested), mtimeMs: file.mtimeMs, hash: contentHash(file.content) }];
  }
  if (!rootStat.isDirectory()) return [];

  const out: FileMeta[] = [];
  const insideRoot = (dir: string): boolean => {
    const relative = path.relative(rootReal, dir);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  async function walk(dir: string): Promise<void> {
    const realDir = await fs.realpath(dir);
    if (!insideRoot(realDir)) throw new Error(`扫描目录越界：${dir}`);
    let entries;
    try { entries = await fs.readdir(realDir, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(requested, abs);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!isIgnored(rel, ignores)) await walk(abs);
        continue;
      }
      if (!entry.isFile() || isIgnored(rel, ignores)) continue;
      const file = await readFile(abs);
      if (!file) continue;
      out.push({ path: rel.replace(/\\/g, '/'), mtimeMs: file.mtimeMs, hash: contentHash(file.content) });
    }
  }
  await walk(requested);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 增量扫描：与上次清单（path → hash）比对，产出四类变更。二次扫描 unchanged 不重算（测试断言 0 重算）。 */
export function diffScan(current: FileMeta[], previous: Map<string, string>): ScanResult {
  const currentMap = new Map(current.map(f => [f.path, f]));
  const added: FileMeta[] = [];
  const modified: FileMeta[] = [];
  let unchanged = 0;
  for (const file of current) {
    const prevHash = previous.get(file.path);
    if (prevHash === undefined) added.push(file);
    else if (prevHash !== file.hash) modified.push(file);
    else unchanged++;
  }
  const removed: FileMeta[] = [];
  for (const [p] of previous) {
    if (!currentMap.has(p)) removed.push({ path: p, mtimeMs: 0, hash: '' });
  }
  return { files: current, added, modified, removed, unchangedCount: unchanged };
}
