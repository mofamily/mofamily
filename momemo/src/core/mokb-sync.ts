// 墨忆→墨库双写同步：采集后把记忆条目写成 .md 文件，通过墨库 /api/deposit 接口入库分片。
// 设计：墨忆采集 → memory.db（自己的副本+操作日志）→ 写 .md 文件 → 墨库 deposit → 分片索引。
// 墨库的 /api/deposit 接收文件路径列表，自动复制+注册扫描源+增量扫描分片。

import fs from 'node:fs/promises';
import path from 'node:path';
import { productDir, list, type CapabilityManifest } from '@mofamily/kernel';
import type { MemoryEntry } from '@mofamily/kernel';

/** 检测墨库是否在线（registry 有活跃条目且端口 > 0）。 */
export async function isMokbOnline(): Promise<boolean> {
  try {
    const entries = await list({ maxAgeMs: 90_000 });
    return entries.some((e: CapabilityManifest) => e.id === 'mokb' && e.port > 0);
  } catch {
    return false;
  }
}

/** 获取墨库端口（registry 真源）。 */
export async function mokbPort(): Promise<number> {
  try {
    const entries = await list({ maxAgeMs: 90_000 });
    const mokb = entries.find((e: CapabilityManifest) => e.id === 'mokb');
    if (mokb && mokb.port > 0) return mokb.port;
  } catch { /* registry 读不到 */ }
  return 31320;
}

/** 获取墨库令牌（从数据目录读 token 文件）。 */
async function mokbToken(): Promise<string> {
  const tokenFile = path.join(productDir('mokb'), 'token');
  try {
    return (await fs.readFile(tokenFile, 'utf8')).trim();
  } catch {
    return '';
  }
}

/** 把记忆条目写成 .md 文件（frontmatter + 正文），返回文件路径列表。 */
async function writeEntryFiles(entries: MemoryEntry[], tempDir: string): Promise<string[]> {
  await fs.mkdir(tempDir, { recursive: true });
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const safeProject = entry.project.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const fileName = `${i + 1}-${safeProject}-${entry.id.slice(0, 8)}.md`;
    const filePath = path.join(tempDir, fileName);
    const frontmatter = [
      '---',
      `project: "${entry.project}"`,
      `software: "${entry.software}"`,
      `time: "${entry.time}"`,
      `confidence: "${entry.confidence}"`,
      `source_path: "${entry.source_path}"`,
      '---',
      '',
    ].join('\n');
    await fs.writeFile(filePath, frontmatter + entry.content + '\n', 'utf8');
    files.push(filePath);
  }
  return files;
}

/** 双写：把记忆条目同步到墨库（写文件 → deposit → 分片索引）。 */
export async function syncToMokb(
  entries: MemoryEntry[],
  opts: { token?: string; port?: number; fetchImpl?: typeof fetch; tempDir?: string } = {},
): Promise<{ ok: boolean; deposited: number; docs?: number; chunks?: number; error?: string }> {
  if (!entries.length) return { ok: true, deposited: 0 };
  const port = opts.port ?? await mokbPort();
  const token = opts.token ?? await mokbToken();
  if (!token) return { ok: false, deposited: 0, error: '墨库令牌未就绪——请先启动墨库' };

  const tempDir = opts.tempDir ?? path.join(productDir('momemo'), '.mokb-sync-temp');
  const fetchImpl = opts.fetchImpl ?? fetch;

  // 先清掉上一次同步可能留下的文件（例如上次墨库返回错误时中断），避免旧文件混进这一次的入库清单
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  // ① 写 .md 文件
  let files: string[];
  try {
    files = await writeEntryFiles(entries, tempDir);
  } catch (error) {
    return { ok: false, deposited: 0, error: `写文件失败：${(error as Error).message}` };
  }

  // ② 调墨库 /api/deposit
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/deposit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ product: 'momemo', files, title: '墨忆记忆同步' }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // 墨库返回错误时同样清理临时文件（设计约定：成功即删，失败也删）
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      return { ok: false, deposited: 0, error: `墨库 deposit 失败：HTTP ${res.status} ${text.slice(0, 200)}` };
    }
    const body = await res.json() as { data?: { deposit?: { deposited?: number }; scan?: { docs?: number; chunks?: number } } };
    // ③ 清理临时文件
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: true,
      deposited: body.data?.deposit?.deposited ?? 0,
      docs: body.data?.scan?.docs,
      chunks: body.data?.scan?.chunks,
    };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, deposited: 0, error: `墨库 deposit 请求失败：${(error as Error).message}` };
  }
}
