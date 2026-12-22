// 墨渠统一工作目录（2026-12-08 用户定案：数据源的「家」）：
// - 默认 %APPDATA%\MoFamily\mochannel\workspace，可在设置页改（绝对路径才收）；
// - 文件数据源在接入时复制归档到 <workdir>\<数据源名>\（重名自动加序号），原始位置不再被引用；
// - 目录数据源本身就是工作空间，不复制；
// - <workdir>\<数据源名> 即墨坊会话的 workdir（一个数据源一个会话）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { productDir } from '@mofamily/kernel';

export function defaultWorkspaceDir(): string {
  return path.join(productDir('mochannel'), 'workspace');
}

/** 设置页收的目录：绝对路径、去尾斜杠；非法返回 null（不猜）。 */
export function normalizeWorkspaceDir(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\\/]+$/, '');
  return trimmed && path.isAbsolute(trimmed) ? trimmed : null;
}

/** 数据源子目录名（= 墨坊会话标题）：URL 用站点+ slug，文件用去掉扩展名的文件名。非法字符收敛。 */
export function dataSourceDirName(sourceUrl: string): string {
  const isUrl = /^https?:\/\//i.test(sourceUrl);
  const raw = isUrl
    ? (() => {
      try {
        const parsed = new URL(sourceUrl);
        return `${parsed.hostname}${parsed.pathname.replace(/\.[a-z0-9]+$/i, '')}`;
      } catch {
        return sourceUrl;
      }
    })()
    : path.basename(sourceUrl).replace(/\.[^.]+$/, '');
  const cleaned = raw.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return cleaned || '未命名数据源';
}

/** 确保工作目录与数据源子目录存在，返回数据源工作目录（墨坊会话 workdir）。 */
export async function ensureDataSourceDir(workdir: string, sourceUrl: string): Promise<string> {
  const dir = path.join(workdir, dataSourceDirName(sourceUrl));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/** 文件数据源归档：复制到数据源目录（重名自动加序号），返回归档后的路径。目录数据源不复制（返回 null）。 */
export async function archiveFileIntoWorkspace(workdir: string, sourceUrl: string): Promise<string | null> {
  if (!/^([a-zA-Z]:[\\/]|\/)/.test(sourceUrl) || !/\.[a-z0-9]+$/i.test(sourceUrl)) return null;
  const dir = await ensureDataSourceDir(workdir, sourceUrl);
  const base = path.basename(sourceUrl);
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let target = path.join(dir, base);
  for (let n = 2; await fs.access(target).then(() => true, () => false); n++) {
    target = path.join(dir, `${stem}(${n})${ext}`);
  }
  await fs.copyFile(sourceUrl, target);
  return target;
}
