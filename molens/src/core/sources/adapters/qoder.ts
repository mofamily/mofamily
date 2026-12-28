// Qoder 只读诊断适配器（P2 实测后接入）：本机实测**未发现 token 用量字段**。
// - qodercli.log 中的 "token" 为 machine token 获取失败告警，非用量；
// - ai_tracker/*.jsonl 记录 AI 代码增删行，非 token；
// - equity-notice-state.json 为通知状态，nes_rate_limit.json 为按日限流计数。
// 纪律：只读探测、不造 token 事件、不猜数；来源能力卡如实标注「已接入只读诊断，无 token 用量」。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SourceAdapter, AdapterReadResult } from './types.ts';

/** 定位 Qoder 权益状态文件（%APPDATA%/Qoder/User/aicoding-usage-equity-notice-state.json）。 */
export function locateQoderState(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Qoder', 'User', 'aicoding-usage-equity-notice-state.json');
}

export const qoderAdapter: SourceAdapter = {
  id: 'qoder',
  label: 'Qoder',
  granularity: 'single',
  capabilities: [],
  async locate(env = process.env) {
    const file = locateQoderState(env);
    return (await fs.stat(file).catch(() => null))?.isFile() ? file : null;
  },
  async read({ env = process.env }): Promise<AdapterReadResult> {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidates = [
      locateQoderState(env),
      path.join(os.homedir(), '.qoder', 'state', 'nes_rate_limit.json'),
      path.join(appData, 'Qoder', 'SharedClientCache', 'cache', 'ai_tracker'),
    ];
    let found = 0;
    for (const c of candidates) {
      if ((await fs.stat(c).catch(() => null))) found++;
    }
    // 只读诊断：不产生 CallEvent，不把代码行或限流计数伪装成 token。
    return { ok: true, emitted: 0, rows: found, events: [], state: null };
  },
};
