// 墨镜 P3-4（2026-12-27）：给适配器加**源指纹**，主进程据此跳过「没变过的源」。
// 背景（实测）：稳态一轮采集 ~10.7s，其中大头是 workbuddy 每轮把 364 个会话文件**整读一遍**
// （只为了把游标定位到文件尾）＋ 五个无游标的 SQLite 适配器每轮全库重读重解析
// ⇒ 15s 的间隔里 75% 的时间在白读没变的数据。
// 指纹 = 源文件集合的 (路径|大小|mtime) 排序哈希：只要有一个文件变了，哈希就变 ⇒ 不会漏采。
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';

/**
 * 一组文件的指纹（mtime 毫秒 + 大小 + 路径）。
 * - 返回 null = 算不出来（文件读不到 / 列表为空）⇒ 调用方**不要跳过**（宁可多读一次，不能漏采）。
 * - 指纹对**内容变化敏感**：任一文件的 mtime 或大小变了 ⇒ 指纹必变。
 */
export async function fingerprintOfFiles(files: string[]): Promise<string | null> {
  if (!files.length) return null;
  const parts: string[] = [];
  for (const file of files) {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || !stat.isFile()) return null;      // 读不到 ⇒ 不给指纹（不跳过）
    parts.push(`${file}|${stat.size}|${stat.mtimeMs}`);
  }
  parts.sort();
  return createHash('sha1').update(parts.join('\n')).digest('hex');
}
