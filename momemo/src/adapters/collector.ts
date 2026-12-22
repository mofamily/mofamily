// 采集源 SPI（V17 多源整改）：每家软件一个 MomemoCollector，调度器只认这个接口。
// 铁律（统一规范 + 数据纪律 5）：collect 只读源文件，绝不修改——各家软件是运行时正在写数据的活进程。
// 幂等纪律：entry.id 用 source_path + 源内稳定键（message_id / rowid / 文件名）构造，
// 源文件重采全靠 id upsert 去重；宁可少读不读脏（坏行/坏库静默跳过）。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { MemoryEntry } from '@mofamily/kernel';

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('采集已停止', 'AbortError');
}

export interface MomemoCollector {
  /** 源标识 = MemoryEntry.software 值 + settings.collectSources 开关键。 */
  readonly id: string;
  /** 轻量探测：源目录/文件存在才参与采集（没装的软件静默跳过，不报错刷屏）。 */
  probe(): Promise<boolean>;
  /** 采集一轮，返回记忆条目。实现内单文件/单行失败自行跳过，不整体抛错。 */
  collect(signal?: AbortSignal): Promise<MemoryEntry[]>;
}

/**
 * 源根目录解析：默认 <homeDir>/…defaultSegments，环境变量 MOMEMO_SRC_<ID 大写> 覆盖
 * （迁机/数据盘场景；fixture 测试直接传参注入不走这里）。
 */
export function sourceRoot(id: string, defaultSegments: string[], homeDir: string = os.homedir()): string {
  const env = process.env[`MOMEMO_SRC_${id.toUpperCase()}`];
  return env && env.trim() ? path.resolve(env.trim()) : path.join(homeDir, ...defaultSegments);
}

/** 文件 mtime → ISO（读不到返回 null，由调用方决定回落值）。 */
export async function mtimeIso(file: string): Promise<string | null> {
  try {
    return (await fs.stat(file)).mtime.toISOString();
  } catch {
    return null;
  }
}

/** 短内容指纹（无源内稳定键时的幂等兜底：同一行重采=同一条，内容变=新条目）。 */
export function shortHash(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);
}
