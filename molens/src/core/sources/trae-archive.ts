// Trae（TRAE CN）临时缓存归档器（2026-12-30 新增）。
//
// 背景：`~/.trae-cn/hub_event_cache/<产品线>/<用户id>/<taskId>.jsonl` 是 Trae 任务进行中的临时缓存，
//   任务成功/退出后会被 Trae 删除（实测 3MB 文件几分钟内消失）⇒ 30s 一轮的采集会漏。
// 方案（用户拍板）：墨镜主进程常驻监听这个临时目录，把**完整的行**增量复制到自己的数据目录：
//   <dataDir>/trae-archive/<通道>/<产品线>/<用户id>/<taskId>.jsonl
//   临时文件被删后，历史仍在墨镜自己的目录里可回读（适配器优先读临时文件，消失后改读归档副本）。
//
// 跨机器可移植：
//   · 源目录按当前登录用户的 home 实时发现（homeOf：Windows 用 USERPROFILE/HOME，其他平台 HOME），
//     支持 MOLENS_TRAE_CACHE_DIR 覆盖；兼容国内版 ~/.trae-cn 与国际版 ~/.trae，绝不写死 C:\Users\xxx；
//   · 归档落在墨镜数据目录 dataDir 内（MOLENS_DATA_DIR 或 %APPDATA%\MoFamily\molens），随数据目录一起搬。
//
// 完整性口径：
//   · 字节级：只复制到最后一个 `\n` 为止 —— 正在写入的半行绝不进归档、不会被解析；
//   · 记录级：适配器只认 `token_usage` 行 —— 每次模型调用结束后写入的一条完整用量记录
//     （会话进行中也能安全采集，不会把流式中间值当成用量）；
//   · 任务级：临时文件从源目录消失 = 任务结束（Trae 清理缓存）⇒ 归档索引标记 finalizedAt，
//     归档内容保持不变作为该任务的最终快照；若同名文件再次出现则清除 finalizedAt 继续增量复制。
//
// 纪律：源目录只读；归档只追加完整行；索引原子写；绝不联网。

import fs from 'node:fs/promises';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { atomicWrite, productDir } from '@mofamily/kernel';
import { homeOf } from './env-paths.ts';

export interface TraeCacheRoot {
  /** 通道名（trae-cn / trae / custom），归档目录用它分桶，避免两个版本同名 task 冲突。 */
  channel: string;
  root: string;
}

export const TRAE_ARCHIVE_DIR_NAME = 'trae-archive';
const ARCHIVE_INDEX_FILE = 'index.json';
/** 单轮最多复制 8MB（大文件分多轮追加，避免一次 readFile 撑爆内存/卡住事件循环）。 */
const MAX_SCAN_CHUNK = 8 * 1024 * 1024;

export interface TraeArchiveIndexEntry {
  channel: string;
  relative: string;
  bytes: number;
  copiedAt: string | null;
  finalizedAt: string | null;
}

export interface TraeArchiveIndex {
  version: 1;
  tasks: Record<string, TraeArchiveIndexEntry>;
}

export interface TraeArchiveFile {
  file: string;
  channel: string;
  relative: string;
}

export interface TraeArchiveScanResult {
  roots: string[];
  liveFiles: number;
  copiedFiles: number;
  copiedBytes: number;
  finalized: number;
  archiveFiles: number;
}

export interface TraeArchiveWatcherOptions {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  /** 兜底轮询间隔（毫秒）；默认 700ms。 */
  intervalMs?: number;
  /** fs.watch 事件去抖（毫秒）；默认 60ms。 */
  debounceMs?: number;
  onScan?: (result: TraeArchiveScanResult) => void;
}

export interface TraeArchiveWatcher {
  scanOnce(): Promise<TraeArchiveScanResult>;
  stop(): void;
}

/** 墨镜数据目录（与主进程 dataDir 同口径：MOLENS_DATA_DIR 优先，默认 %APPDATA%\MoFamily\molens）。 */
export function traeDataDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.MOLENS_DATA_DIR ? path.resolve(env.MOLENS_DATA_DIR) : productDir('molens', env);
}

/** 归档根目录：<dataDir>/trae-archive。 */
export function traeArchiveDir(dataDir: string): string {
  return path.join(dataDir, TRAE_ARCHIVE_DIR_NAME);
}

/** 候选源目录（不检查存在性）：当前用户 home 下的国内版/国际版缓存 + MOLENS_TRAE_CACHE_DIR 覆盖。 */
export function traeCacheCandidates(env: NodeJS.ProcessEnv = process.env): TraeCacheRoot[] {
  const out: TraeCacheRoot[] = [];
  const override = (env.MOLENS_TRAE_CACHE_DIR || '').trim();
  if (override) {
    for (const part of override.split(path.delimiter).map(s => s.trim()).filter(Boolean)) {
      out.push({ channel: 'custom', root: path.resolve(part) });
    }
  }
  const home = homeOf(env);
  out.push({ channel: 'trae-cn', root: path.join(home, '.trae-cn', 'hub_event_cache') });
  out.push({ channel: 'trae', root: path.join(home, '.trae', 'hub_event_cache') });
  return out;
}

/** 发现本机实际存在的 Trae hub_event_cache 目录（每次实时算 ⇒ 换机/改家目录自动跟随）。 */
export async function discoverTraeCacheRoots(env: NodeJS.ProcessEnv = process.env): Promise<TraeCacheRoot[]> {
  const out: TraeCacheRoot[] = [];
  const seenPaths = new Set<string>();
  for (const candidate of traeCacheCandidates(env)) {
    const resolved = path.resolve(candidate.root);
    if (seenPaths.has(resolved)) continue;
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isDirectory()) continue;
    seenPaths.add(resolved);
    out.push({ channel: candidate.channel, root: resolved });
  }
  return out;
}

/** 列出 Trae 目录下所有 task 缓存文件（`<产品线>/<用户id>/<taskId>.jsonl`）。 */
export async function listTraeJsonlFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth = 0): Promise<void> => {
    if (depth > 4) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  await walk(root);
  return out.sort();
}

/** 列出墨镜归档目录下的全部 task 副本（`<通道>/<产品线>/<用户id>/<taskId>.jsonl`）。 */
export async function listTraeArchiveFiles(dataDir: string): Promise<TraeArchiveFile[]> {
  const archiveDir = traeArchiveDir(dataDir);
  const out: TraeArchiveFile[] = [];
  const walk = async (dir: string, depth: number, channel: string | null, relParts: string[]): Promise<void> => {
    if (depth > 6) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1, channel ?? entry.name, channel ? [...relParts, entry.name] : relParts);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && channel) {
        out.push({ file: full, channel, relative: [...relParts, entry.name].join('/') });
      }
    }
  };
  await walk(archiveDir, 0, null, []);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

function relativeOf(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

/** 归档相对路径是否安全：拒绝绝对路径 / `..` / 空段（index.json 可被手工编辑，防写到 dataDir 之外）。 */
function isSafeArchiveRelative(relative: string): boolean {
  if (!relative || path.isAbsolute(relative)) return false;
  const parts = relative.split('/').filter(Boolean);
  if (!parts.length) return false;
  return parts.every(part => part !== '.' && part !== '..' && !part.includes('\\') && !part.includes(':'));
}

/** 归档副本路径；relative/channel 不安全时返回 null（调用方跳过该条目）。 */
function archiveFileOf(dataDir: string, channel: string, relative: string): string | null {
  if (!isSafeArchiveRelative(relative)) return null;
  if (!channel || channel.includes('/') || channel.includes('\\') || channel.includes('..')) return null;
  return path.join(traeArchiveDir(dataDir), channel, ...relative.split('/'));
}

async function loadArchiveIndex(archiveDir: string): Promise<TraeArchiveIndex> {
  const raw = await fs.readFile(path.join(archiveDir, ARCHIVE_INDEX_FILE), 'utf8').catch(() => '');
  if (!raw.trim()) return { version: 1, tasks: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<TraeArchiveIndex>;
    if (parsed?.version !== 1 || !parsed.tasks || typeof parsed.tasks !== 'object') return { version: 1, tasks: {} };
    const tasks: Record<string, TraeArchiveIndexEntry> = {};
    for (const [key, value] of Object.entries(parsed.tasks)) {
      if (!value || typeof value !== 'object') continue;
      const e = value as Partial<TraeArchiveIndexEntry>;
      if (typeof e.channel !== 'string' || typeof e.relative !== 'string') continue;
      if (!isSafeArchiveRelative(e.relative)) continue;   // 拒绝路径穿越（index.json 可被手工编辑）
      if (!e.channel || e.channel.includes('/') || e.channel.includes('\\') || e.channel.includes('..')) continue;
      tasks[key] = {
        channel: e.channel,
        relative: e.relative,
        bytes: typeof e.bytes === 'number' && Number.isFinite(e.bytes) && e.bytes >= 0 ? e.bytes : 0,
        copiedAt: typeof e.copiedAt === 'string' ? e.copiedAt : null,
        finalizedAt: typeof e.finalizedAt === 'string' ? e.finalizedAt : null,
      };
    }
    return { version: 1, tasks };
  } catch {
    return { version: 1, tasks: {} };
  }
}

async function saveArchiveIndex(archiveDir: string, index: TraeArchiveIndex): Promise<void> {
  await fs.mkdir(archiveDir, { recursive: true });
  await atomicWrite(path.join(archiveDir, ARCHIVE_INDEX_FILE), JSON.stringify(index, null, 2));
}

/**
 * 把源文件里「尚未归档且已经换行结尾」的完整行追加到归档副本。
 * 归档文件当前大小就是已复制的字节偏移（归档里永远只有完整行，天然对齐行边界）。
 * 源文件在读取前被删除/占用时返回 0，下轮再试；绝不抛错打断整轮扫描。
 */
async function appendCompleteLines(source: string, target: string): Promise<{ copiedBytes: number; archiveBytes: number }> {
  const srcStat = await fs.stat(source).catch(() => null);
  if (!srcStat || !srcStat.isFile()) return { copiedBytes: 0, archiveBytes: 0 };
  const targetStat = await fs.stat(target).catch(() => null);
  let offset = targetStat?.isFile() ? targetStat.size : 0;
  if (offset > 0 && srcStat.size < offset) {
    // 源文件被重写/截断（同名任务缓存重新生成）：归档副本跟随从 0 重建；
    // 旧写法直接 return 0 ⇒ 归档永远停在旧内容，适配器回读归档也读不到新任务。
    try { await fs.rm(target, { force: true }); } catch { return { copiedBytes: 0, archiveBytes: offset }; }
    offset = 0;
  }
  if (srcStat.size <= offset) return { copiedBytes: 0, archiveBytes: offset };
  const length = Math.min(srcStat.size - offset, MAX_SCAN_CHUNK);
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(source, 'r');
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    if (bytesRead <= 0) return { copiedBytes: 0, archiveBytes: offset };
    const chunk = buf.subarray(0, bytesRead);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) return { copiedBytes: 0, archiveBytes: offset }; // 只有半行：等下一轮
    const payload = chunk.subarray(0, lastNewline + 1);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.appendFile(target, payload);
    return { copiedBytes: payload.length, archiveBytes: offset + payload.length };
  } catch {
    return { copiedBytes: 0, archiveBytes: offset };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function emptyScan(): TraeArchiveScanResult {
  return { roots: [], liveFiles: 0, copiedFiles: 0, copiedBytes: 0, finalized: 0, archiveFiles: 0 };
}

/** 扫描一轮：把当前所有存活临时缓存里的新完整行复制到归档，并检测已消失的任务（finalized）。 */
export async function scanTraeArchiveOnce(opts: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}): Promise<TraeArchiveScanResult> {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir;
  const archiveDir = traeArchiveDir(dataDir);
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();
  const roots = await discoverTraeCacheRoots(env);
  const index = await loadArchiveIndex(archiveDir);
  let changed = false;
  const seen = new Set<string>();
  let liveFiles = 0;
  let copiedFiles = 0;
  let copiedBytes = 0;
  let finalized = 0;

  for (const root of roots) {
    const files = await listTraeJsonlFiles(root.root);
    for (const file of files) {
      const relative = relativeOf(root.root, file);
      const target = archiveFileOf(dataDir, root.channel, relative);
      if (!target) continue; // 路径不安全（异常文件名）：跳过，绝不写到归档根之外
      liveFiles++;
      const key = `${root.channel}/${relative}`;
      seen.add(key);
      const copy = await appendCompleteLines(file, target);
      const prev = index.tasks[key];
      const entry = prev ?? {
        channel: root.channel, relative, bytes: 0, copiedAt: null, finalizedAt: null,
      };
      let touched = !prev;
      if (entry.finalizedAt) { entry.finalizedAt = null; touched = true; }
      if (copy.copiedBytes > 0) {
        entry.bytes = copy.archiveBytes;
        entry.copiedAt = nowIso;
        copiedFiles++;
        copiedBytes += copy.copiedBytes;
        touched = true;
      } else if (copy.archiveBytes > 0 && entry.bytes !== copy.archiveBytes) {
        entry.bytes = copy.archiveBytes;
        touched = true;
      }
      if (touched) {
        index.tasks[key] = entry;
        changed = true;
      }
    }
  }

  // 源文件已消失（Trae 清理临时缓存 = 任务结束）⇒ 归档是最终快照，标记 finalizedAt。
  // 即使源根目录此刻不存在也照此处理：归档内容不变；若同名文件又出现，上面会清掉 finalizedAt 继续复制。
  for (const [key, entry] of Object.entries(index.tasks)) {
    if (entry.finalizedAt || seen.has(key)) continue;
    const target = archiveFileOf(dataDir, entry.channel, entry.relative);
    if (!target) continue;
    const stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    entry.finalizedAt = nowIso;
    if (entry.bytes !== stat.size) entry.bytes = stat.size;
    changed = true;
    finalized++;
  }

  if (changed) await saveArchiveIndex(archiveDir, index).catch(() => {});
  const archiveFiles = (await listTraeArchiveFiles(dataDir)).length;
  return { roots: roots.map(r => r.root), liveFiles, copiedFiles, copiedBytes, finalized, archiveFiles };
}

/**
 * 启动常驻归档监听：fs.watch（递归，失败退回非递归）即时响应 + 定时轮询兜底（跨平台/新建目录）。
 * 扫描串行执行；多事件合并为最多一次补扫，不会堆积。返回 stop() 释放监听与定时器。
 */
export function startTraeArchiveWatcher(opts: TraeArchiveWatcherOptions): TraeArchiveWatcher {
  const { dataDir, env = process.env } = opts;
  const intervalMs = Math.max(100, opts.intervalMs ?? 700);
  const debounceMs = Math.max(10, opts.debounceMs ?? 60);
  const watchers = new Map<string, FSWatcher>();
  let stopped = false;
  let active: Promise<TraeArchiveScanResult> | null = null;
  let followUp = false;
  let debounceTimer: NodeJS.Timeout | null = null;

  const runScan = (): Promise<TraeArchiveScanResult> => {
    if (stopped) return Promise.resolve(emptyScan());
    if (active) {
      followUp = true;
      return active;
    }
    active = (async () => {
      const result = await scanTraeArchiveOnce({ dataDir, env }).catch(() => emptyScan());
      syncWatchers(result.roots);
      try { opts.onScan?.(result); } catch { /* 回调异常不影响归档 */ }
      return result;
    })();
    void active.finally(() => {
      active = null;
      if (followUp && !stopped) {
        followUp = false;
        void runScan();
      }
    });
    return active;
  };

  const schedule = (delay = debounceMs): void => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runScan();
    }, delay);
    debounceTimer.unref?.();
  };

  const attach = (root: string): FSWatcher | null => {
    try {
      const watcher = fsWatch(root, { recursive: true }, () => schedule());
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* 已关闭 */ }
        watchers.delete(root);
      });
      watcher.unref?.();
      return watcher;
    } catch {
      try {
        const watcher = fsWatch(root, () => schedule());
        watcher.on('error', () => {
          try { watcher.close(); } catch { /* 已关闭 */ }
          watchers.delete(root);
        });
        watcher.unref?.();
        return watcher;
      } catch {
        return null; // 监听不可用：还有定时轮询兜底
      }
    }
  };

  const syncWatchers = (roots: string[]): void => {
    if (stopped) return;
    const desired = new Set(roots);
    for (const [root, watcher] of watchers) {
      if (desired.has(root)) continue;
      try { watcher.close(); } catch { /* 已关闭 */ }
      watchers.delete(root);
    }
    for (const root of desired) {
      if (watchers.has(root)) continue;
      const watcher = attach(root);
      if (watcher) watchers.set(root, watcher);
    }
  };

  const timer = setInterval(() => { void runScan(); }, intervalMs);
  timer.unref?.();
  void runScan();

  return {
    scanOnce: () => runScan(),
    stop() {
      if (stopped) return;
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      clearInterval(timer);
      for (const watcher of watchers.values()) {
        try { watcher.close(); } catch { /* 已关闭 */ }
      }
      watchers.clear();
    },
  };
}

// ── 归档清理（2026-12-30）────────────────────────────────────────────────
// 归档目录 <dataDir>/trae-archive 里的 task 副本会随保留期增长 ⇒ 纳入 cleanupOnce 的清理，
// 与 events 明细/inbound 缓冲共用同一个 retentionDays（用户设置）。
// 只删**超过保留期**的归档文件（按 mtime 判断）；index.json 里的对应条目一并删除。
// 注意：不删临时文件仍在的（Trae 可能还在写）——只清已经 finalized 且过期的。

/** 归档文件清理候选（按 mtime 超过 retentionDays）。 */
export async function planTraeArchiveCleanup(dataDir: string, retentionDays: number, now = Date.now()): Promise<string[]> {
  const files = await listTraeArchiveFiles(dataDir);
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const out: string[] = [];
  for (const f of files) {
    const stat = await fs.stat(f.file).catch(() => null);
    if (!stat?.isFile()) continue;
    if (stat.mtimeMs < cutoff) out.push(f.file);
  }
  return out;
}

/** 删除过期的归档文件，并同步清理 index.json 里对应条目。 */
export async function pruneTraeArchiveFiles(dataDir: string, retentionDays: number): Promise<{ removed: string[] }> {
  const files = await planTraeArchiveCleanup(dataDir, retentionDays);
  const removed: string[] = [];
  for (const file of files) {
    try {
      await fs.rm(file);
      removed.push(file);
    } catch { /* 删不掉：下轮重试 */ }
  }
  if (removed.length) {
    const archiveDir = traeArchiveDir(dataDir);
    const index = await loadArchiveIndex(archiveDir);
    const removedSet = new Set(removed.map(f => path.resolve(f)));
    for (const [key, entry] of Object.entries(index.tasks)) {
      const target = archiveFileOf(dataDir, entry.channel, entry.relative);
      if (target && removedSet.has(path.resolve(target))) delete index.tasks[key];
    }
    await saveArchiveIndex(archiveDir, index).catch(() => {});
  }
  return { removed };
}
