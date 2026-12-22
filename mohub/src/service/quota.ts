// 余量标记（quota）：墨枢积分感知调度的数据源（v1 用户手动三档标记，蓝图补充第 4 条）。
// 存储：%APPDATA%\MoFamily\mohub\quota.json。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';
import { productDir } from '@mofamily/kernel';

export type QuotaLevel = 'plenty' | 'normal' | 'tight';

export interface QuotaEntry {
  level: QuotaLevel;
  time: string;
}

export type QuotaDocument = Record<string, QuotaEntry>;

const LEVELS = new Set<QuotaLevel>(['plenty', 'normal', 'tight']);

/** 余量文件路径。 */
export function quotaFile(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(productDir('mohub', env, home), 'quota.json');
}

/** 读取全部余量标记（脏数据回落 normal）。 */
export async function readQuota(file: string = quotaFile()): Promise<QuotaDocument> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const doc = JSON.parse(raw) as Record<string, QuotaEntry>;
    const clean: QuotaDocument = {};
    for (const [software, entry] of Object.entries(doc)) {
      if (entry && LEVELS.has(entry.level)) clean[software] = { level: entry.level, time: entry.time };
    }
    return clean;
  } catch {
    return {};
  }
}

/** 设置某软件的余量档位（一键切换）。 */
export async function setQuota(software: string, level: QuotaLevel, file: string = quotaFile()): Promise<QuotaDocument> {
  if (!LEVELS.has(level)) throw new Error(`非法余量档位: ${level}`);
  const doc = await readQuota(file);
  doc[software] = { level, time: new Date().toISOString() };
  await atomicWrite(file, JSON.stringify(doc, null, 2));
  return doc;
}

/** 派发建议过滤：重活只派给充足/一般档（紧张档只接轻活）。 */
export function canTake(taskType: 'light' | 'heavy', level: QuotaLevel): boolean {
  if (taskType === 'light') return true;
  return level !== 'tight';
}
