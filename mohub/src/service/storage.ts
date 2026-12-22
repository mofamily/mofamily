import os from 'node:os';
import path from 'node:path';
import { lstat as fsLstat } from 'node:fs/promises';
import { productDir } from '@mofamily/kernel';

/** 墨枢私有数据目录；测试可用 MOHUB_DATA_DIR 完全隔离。 */
export function dataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.MOHUB_DATA_DIR || productDir('mohub', env, home);
}

/** 外部源根；设置后适配器只能读取该根目录下的模拟数据。 */
export function sourceRoot(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | null {
  return env.MOHUB_SOURCE_ROOT ? path.resolve(env.MOHUB_SOURCE_ROOT) : home;
}

export function agentHome(name: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const root = sourceRoot(env, home);
  return root ? path.join(root, name) : path.join(home, name);
}

export function familyDataDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.MOHUB_DATA_DIR ? path.dirname(dataDir(env, home)) : path.dirname(productDir('mohub', env, home));
}

export function inside(root: string, file: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export async function regularFile(file: string): Promise<boolean> {
  try {
    const stat = await fsLstat(file);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}
