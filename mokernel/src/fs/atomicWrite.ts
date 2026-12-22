// 原子写：临时文件 + rename，任何配置/账本落盘的唯一通道。
// Windows 上 rename 覆盖已存在文件可行（libuv MoveFileEx REPLACE_EXISTING），
// 但目标被其他进程占用（文件锁/杀毒扫描）会 EBUSY/EPERM——重试并指数退避。

import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES']);
const RETRIES = 8;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 同进程内对同一目标的并发写串行化：Windows rename 覆盖在大量并发写同一目标时，
// EPERM 重试会被持续踩爆（fs.test.ts 的 20 并发压测实锤）——队列化后同目标写
// 一个接一个落地，谁也不会撞谁；跨进程（多产品心跳 registry.json）仍靠重试兜底。
const writeQueues = new Map<string, Promise<unknown>>();
function enqueueWrite<T>(file: string, task: () => Promise<T>): Promise<T> {
  const key = file.toLowerCase();
  const prev = writeQueues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task); // 前一个写失败不拦后一个：每个调用方拿到自己的结果/错误
  // 链上存"吞掉拒绝"的版本，避免 unhandled rejection
  const stored = next.catch(() => {});
  writeQueues.set(key, stored);
  // 内存泄漏修复：写完成后清理队列条目，避免 Map 无限增长
  stored.finally(() => {
    if (writeQueues.get(key) === stored) writeQueues.delete(key);
  }).catch(() => {});
  return next;
}

/**
 * 原子写单个文件：同目录写临时文件 → rename 替换。
 * 同一目标的并发写安全（同进程经队列串行化 + rename 原子替换 + 重试兜底 EPERM/EBUSY）；
 * 目标目录不存在则自动创建（recursive）；mode 在临时文件创建时生效，避免 rename 后才 chmod 的权限窗口。
 * Windows 并发覆盖同一目标时 rename 会短暂 EPERM——重试并每次重写临时文件
 * （失败后 tmp 状态未知），指数退避兜底；最终失败清理临时文件再抛。
 *
 * ⚠️ Windows 语义（读者须知）：MoveFileEx REPLACE_EXISTING 的替换有极短的
 * "目标不存在"窗口——并发读者可能瞬间 ENOENT（上层容错即可），但只要读到内容
 * 就必然是某一次完整的写入（绝不半截）。这是 Windows rename 的真实语义。
 */
export async function atomicWrite(file: string, data: string | Buffer, options: { mode?: number } = {}): Promise<void> {
  return enqueueWrite(file, async () => {
    const dir = path.dirname(file);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.writeFile(tmp, data, { mode: options.mode });
        await fs.rename(tmp, file);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        await fs.rm(tmp, { force: true }).catch(() => {});
        if (attempt >= RETRIES || !RETRYABLE.has(code)) throw error;
        await delay(Math.min(25 * 2 ** attempt, 400));
      }
    }
  });
}

/** 为整库快照持有跨进程排他锁；锁文件随进程消亡，下次启动可识别并清理陈旧锁。 */
export async function acquireProcessLock(file: string): Promise<{ release(): void }> {
  const lock = `${file}.lock`;
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() });
  await fs.mkdir(path.dirname(lock), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.writeFile(lock, payload, { flag: 'wx', mode: 0o600 });
      let released = false;
      return {
        release(): void {
          if (released) return;
          released = true;
          try {
            const current = JSON.parse(readFileSync(lock, 'utf8')) as { token?: unknown };
            if (current.token === token) unlinkSync(lock);
          } catch { /* 锁已被移除或替换 */ }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const raw = await fs.readFile(lock, 'utf8').catch(() => '');
      let owner: { pid?: unknown } = {};
      try { owner = JSON.parse(raw) as { pid?: unknown }; } catch { /* 创建中的锁稍后重试 */ }
      if (typeof owner.pid === 'number' && Number.isInteger(owner.pid) && owner.pid > 0) {
        try {
          process.kill(owner.pid, 0);
          throw new Error(`数据库正被进程 ${owner.pid} 使用，已阻止第二个写入进程：${file}`);
        } catch (probe) {
          const code = (probe as NodeJS.ErrnoException).code;
          if (code === 'EPERM') {
            // Windows 对高权限/受保护进程 kill(pid,0) 返回 EPERM——进程存在但探测受限。
            // 但也可能是旧进程已死、PID 已被复用或权限不足无法探测——检查锁文件年龄：
            // 超过 30 秒的陈旧锁视为过期（上一个进程崩溃/被杀后残留），直接夺锁。
            const lockStat = await fs.stat(lock).catch(() => null);
            if (lockStat && Date.now() - lockStat.mtimeMs > 30_000) {
              await fs.rm(lock, { force: true }).catch(() => {});
              continue;
            }
            throw new Error(`数据库正被进程 ${owner.pid} 使用（探测受权限限制），已阻止第二个写入进程：${file}`);
          }
          if (code !== 'ESRCH') throw probe;
          await fs.rm(lock, { force: true }).catch(() => {});
          continue;
        }
      }
      const stat = await fs.stat(lock).catch(() => null);
      if (!stat || Date.now() - stat.mtimeMs > 30_000) {
        await fs.rm(lock, { force: true }).catch(() => {});
        continue;
      }
      if (attempt >= 79) throw new Error(`数据库进程锁等待超时：${file}`);
      await delay(25);
    }
  }
}
