// 进程探测（V17 离线误判修复）：心跳/缓存 mtime 都是"活动启发式"——写入间隔与阈值
// 接近时必然误判（WorkBuddy 心跳 29s vs 旧阈值 30s 实锤）。进程存在性是唯一硬信号：
// tasklist 一次全量拉取，按进程名（大小写不敏感）匹配。main 层 status-all 将其与
// 各适配器启发式 OR 合并——"进程在跑 = 运行中"符合用户预期。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** 可注入执行器（测试 stub 用）；生产直接 promisify(execFile)。 */
export type ExecFn = (cmd: string, args: string[]) => Promise<{ stdout: string }>;

/** 墨枢关注的三软件进程名（exe 全名，小写匹配）。墨坊桌面端进程名按 productName 候选。 */
export const WATCHED_PROCESSES = ['workbuddy.exe', 'mofang.exe', 'moforge.exe', 'qoder.exe'] as const;

/** tasklist 全量输出 → 在跑的关注进程名集合（小写）。失败返回空集（探测失败≠未运行，不误导判）。 */
export function parseTasklist(stdout: string, watched: readonly string[] = WATCHED_PROCESSES): Set<string> {
  const running = new Set<string>();
  for (const line of stdout.split('\n')) {
    const name = line.split(',')[0]?.trim().replace(/^"|"$/g, '').toLowerCase();
    if (name && watched.includes(name)) running.add(name);
  }
  return running;
}

/** 探测关注进程是否在跑。execFn 可注入（node:test 用假 stdout）。 */
export async function detectRunningProcesses(execFn: ExecFn = (cmd, args) => promisify(execFile)(cmd, args)): Promise<Set<string>> {
  try {
    const { stdout } = await execFn('tasklist', ['/FO', 'CSV', '/NH']);
    return parseTasklist(stdout);
  } catch {
    return new Set(); // tasklist 失败静默——启发式结果照常返回，不叠加误判
  }
}
