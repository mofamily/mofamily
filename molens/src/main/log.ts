// 主进程运行日志（2026-12-28）：关键事件同时写进 <dataDir>/logs/molens-YYYY-MM-DD.log。
//
// 为什么要有：以前主进程只 console.log/console.error —— 开发时在终端里，打包后（或换个窗口）用户
// 什么都看不到，排查「为什么这个源没采到」只能靠猜。现在：
//   · 每行：`本地时间 [级别] [标签] 内容`；按天一个文件；保留 7 天（启动时清更早的）；
//   · 写盘串行排队（appendFile 按顺序执行，不互相抢写）；写失败静默（日志不能影响主流程）；
//   · 控制台照旧打一份（开发时仍能在终端看到）。
import fs from 'node:fs/promises';
import path from 'node:path';

const KEEP_DAYS = 7;

let logsDir = '';
let currentFile = '';
let queue: Promise<void> = Promise.resolve();

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

/** 本地日期 YYYY-MM-DD（日志按本地天分文件）。 */
function localDay(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地时间戳 YYYY-MM-DD HH:mm:ss.SSS。 */
function stamp(d: Date = new Date()): string {
  return `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 初始化日志（在 dataDir 确定后、其它模块跑起来之前调用）：建目录、清过期文件、定位今天的文件。 */
export async function initLog(dataDir: string): Promise<void> {
  logsDir = path.join(dataDir, 'logs');
  await fs.mkdir(logsDir, { recursive: true }).catch(() => {});
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  const entries = await fs.readdir(logsDir).catch(() => []);
  for (const name of entries) {
    if (!/^molens-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
    const full = path.join(logsDir, name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fs.rm(full, { force: true }).catch(() => {});
  }
  currentFile = path.join(logsDir, `molens-${localDay()}.log`);
}

export type LogLevel = 'INFO' | 'WARN' | 'ERROR';

/** 写一行日志（不阻塞调用方；写盘失败静默）。quiet=true 时只落文件、不打控制台（逐源明细这类高频行用）。 */
export function logLine(level: LogLevel, tag: string, message: string, quiet = false): void {
  const line = `${stamp()} [${level}] [${tag}] ${message}`;
  // 控制台照旧打一份（保留 [molens] 前缀，开发时终端里照常能看）
  if (!quiet) {
    if (level === 'ERROR') console.error(`[molens] ${tag}: ${message}`);
    else console.log(`[molens] ${tag}: ${message}`);
  }
  if (!logsDir) return;
  // 跨天：换到今天的文件
  const dayFile = path.join(logsDir, `molens-${localDay()}.log`);
  if (dayFile !== currentFile) currentFile = dayFile;
  const target = currentFile;
  queue = queue.then(() => fs.appendFile(target, line + '\n', 'utf8')).catch(() => {});
}

export const logInfo = (tag: string, message: string, quiet = false): void => logLine('INFO', tag, message, quiet);
export const logWarn = (tag: string, message: string): void => logLine('WARN', tag, message);
export const logError = (tag: string, message: string): void => logLine('ERROR', tag, message);

/** 日志目录（没初始化时为空串）。 */
export function logsDirOf(): string {
  return logsDir;
}

/** 今天的日志文件路径。 */
export function currentLogFile(): string {
  return currentFile;
}

/** 等所有已排队的日志写完（退出前调用，避免最后几行丢）。 */
export async function flushLog(): Promise<void> {
  await queue.catch(() => {});
}

/** 读最近 N 行（今天的文件；不够则接上昨天的），给「设置 → 关于 → 运行日志」展示用。 */
export async function readRecentLog(maxLines = 200): Promise<string> {
  if (!logsDir) return '';
  const limit = Math.min(Math.max(Math.floor(maxLines) || 200, 1), 2000);
  const files = await fs.readdir(logsDir).catch(() => []);
  const today = `molens-${localDay()}.log`;
  const names = files.filter(n => /^molens-\d{4}-\d{2}-\d{2}\.log$/.test(n)).sort().reverse();
  // 今天排最前（按日期倒序本来就是今天在前）
  const ordered = names.includes(today) ? [today, ...names.filter(n => n !== today)] : names;
  let lines: string[] = [];
  for (const name of ordered.slice(0, 2)) {
    const text = await fs.readFile(path.join(logsDir, name), 'utf8').catch(() => '');
    if (!text) continue;
    lines = text.split('\n').filter(Boolean).concat(lines);
    if (lines.length >= limit) break;
  }
  return lines.slice(-limit).join('\n');
}
