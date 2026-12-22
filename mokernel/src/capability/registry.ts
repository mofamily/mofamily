// 能力注册表：家族软件的启动登记、心跳与发现。
//
// 并发模型（v0.1 教训：单文件读-改-写在并发窗口内检测不到冲突，后写覆盖先写）：
// **无锁分片**——每个产品写自己的分片文件（registry\<id>.json，原子写，零竞争），
// list 读目录聚合 + TTL 过滤。心跳=重写自己的分片；摘除=删自己的分片。
// 降级约定：register/heartbeat 失败返回 { ok:false, error }，不抛错——
// 能力登记是锦上添花，绝不是产品可用性前提。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '../fs/atomicWrite.ts';
import { familyRoot } from '../fs/paths.ts';
import { SCHEMA_VERSION } from '../schema/constants.ts';
import type { CapabilityManifest } from './defineCapability.ts';

const DEFAULT_MAX_AGE_MS = 90_000;
const LOCK_STALE_MS = 30_000;

async function withEntryLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  // 等待预算必须大于 LOCK_STALE_MS（30s）：持锁进程异常挂起（活着但不释放）时，
  // 只能等 mtime 过期夺锁——等待上限 2s < 30s 会让这种场景永远注册失败（2026-12-08 实测）。
  for (let attempt = 0; attempt < 1400; attempt++) {
    try {
      await fs.writeFile(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await fs.rm(lock, { force: true }).catch(() => {});
        continue;
      }
      // 持锁进程已死 → 立即夺锁（2026-12-08 用户实测：强杀进程残留未过期锁 → 后续心跳等满 2s 超时，
      // 条目 lastSeen 停更 → familyApi 判「无活跃端点」。mtime 未过期不等于 owner 活着，按 pid 判活自愈。）
      const raw = await fs.readFile(lock, 'utf8').catch(() => '');
      try {
        const owner = JSON.parse(raw) as { pid?: unknown };
        if (typeof owner.pid === 'number' && Number.isInteger(owner.pid) && owner.pid > 0) {
          process.kill(owner.pid, 0); // 存活（含 EPERM=存在但无权限）→ 继续等
        } else {
          await fs.rm(lock, { force: true }).catch(() => {});
          continue;
        }
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException)?.code === 'EPERM') { /* 存在，继续等 */ }
        else {
          await fs.rm(lock, { force: true }).catch(() => {});
          continue;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      // 等待预算与循环上限一致（1400 次 × 25ms ≈ 35s > LOCK_STALE_MS=30s）：
      // 挂起进程持锁时等 mtime 过期夺锁，等满预算才报超时（2026-12-08 实测：80 次即抛会让
      // 35s 预算形同虚设——并发启动的兄弟实例等不到锁就注册失败）。
      if (attempt === 1399) throw new Error('registry 分片锁等待超时');
    }
  }
  try {
    return await action();
  } finally {
    await fs.rm(lock, { force: true }).catch(() => {});
  }
}

/** 注册表分片目录：familyRoot\registry\，每个产品一个 <id>.json。 */
export function registryEntriesDir(env: NodeJS.ProcessEnv = process.env, home: string = os_home(env)): string {
  return path.join(familyRoot(env, home), 'registry');
}

// 独立小函数避免 paths.ts 之外的 os 依赖（familyRoot 的 home 参数兜底）。
function os_home(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE || env.HOME || '';
}

function entryFile(id: string, opts: { entriesDir?: string; env?: NodeJS.ProcessEnv }): string {
  const dir = opts.entriesDir ?? registryEntriesDir(opts.env);
  return path.join(dir, `${encodeURIComponent(id)}.json`);
}

export interface RegistryResult {
  ok: boolean;
  manifest?: CapabilityManifest;
  error?: string;
}

/** 启动登记：写自己的分片（原子写，覆盖旧值）。 */
export async function register(
  manifest: CapabilityManifest,
  opts: { entriesDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RegistryResult> {
  const file = entryFile(manifest.id, opts);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    return await withEntryLock(file, async () => {
      const document = { schema_version: SCHEMA_VERSION.registry, ...manifest, lastSeen: new Date().toISOString() };
      await atomicWrite(file, JSON.stringify(document, null, 2));
      return { ok: true, manifest: { ...manifest, lastSeen: document.lastSeen } };
    });
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** 心跳：重写自己的分片刷新 lastSeen。未登记的 id 返回 ok:false（不猜数——
 * 自愈写一份 port=0 的假条目只会污染注册表；调用方应先 register）。 */
export async function heartbeat(
  id: string,
  opts: { entriesDir?: string; env?: NodeJS.ProcessEnv; instanceId?: string } = {},
): Promise<RegistryResult> {
  const file = entryFile(id, opts);
  if (!opts.instanceId) return { ok: false, error: '缺少 instanceId：拒绝无实例边界的心跳' };
  try {
    return await withEntryLock(file, async () => {
      const raw = await fs.readFile(file, 'utf8').catch(() => '');
      if (!raw.trim()) return { ok: false, error: 'not registered：请先 register 再心跳' };
      const manifest = JSON.parse(raw) as CapabilityManifest;
      if (manifest.instanceId !== opts.instanceId) return { ok: false, error: 'instance mismatch：当前分片属于其他实例' };
      manifest.lastSeen = new Date().toISOString();
      await atomicWrite(file, JSON.stringify({ schema_version: SCHEMA_VERSION.registry, ...manifest }, null, 2));
      return { ok: true, manifest };
    });
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** 优雅退出：摘除自己的分片（shutdown 时调用）。 */
export async function unregister(
  id: string,
  opts: { entriesDir?: string; env?: NodeJS.ProcessEnv; instanceId?: string } = {},
): Promise<RegistryResult> {
  const file = entryFile(id, opts);
  if (!opts.instanceId) return { ok: false, error: '缺少 instanceId：拒绝无实例边界的摘除' };
  try {
    return await withEntryLock(file, async () => {
      const raw = await fs.readFile(file, 'utf8').catch(() => '');
      if (!raw.trim()) return { ok: true };
      const manifest = JSON.parse(raw) as CapabilityManifest;
      if (manifest.instanceId !== opts.instanceId) return { ok: false, error: 'instance mismatch：不摘除其他实例的分片' };
      await fs.rm(file, { force: true });
      return { ok: true };
    });
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * 发现全家：读分片目录聚合，TTL 过滤（按 lastSeen，新到旧排）。
 * 过期条目不删除——下次该产品心跳自然刷新，避免误清慢启动的进程。
 * 单个分片损坏（JSON 坏/字段缺）跳过，不影响其余发现。
 */
export async function list(
  opts: { entriesDir?: string; env?: NodeJS.ProcessEnv; maxAgeMs?: number; now?: Date } = {},
): Promise<CapabilityManifest[]> {
  const dir = opts.entriesDir ?? registryEntriesDir(opts.env);
  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = (opts.now ?? new Date()).getTime();
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  const manifests: CapabilityManifest[] = [];
  await Promise.all(files.filter(f => f.endsWith('.json')).map(async name => {
    try {
      const raw = await fs.readFile(path.join(dir, name), 'utf8');
      const parsed = JSON.parse(raw) as CapabilityManifest;
      if (parsed && typeof parsed.id === 'string' && typeof parsed.lastSeen === 'string') {
        const lastSeen = new Date(parsed.lastSeen).getTime();
        if (Number.isFinite(lastSeen) && now - lastSeen <= maxAgeMs) manifests.push(parsed);
      }
    } catch { /* 损坏分片跳过 */ }
  }));
  return manifests.sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));
}
