// 主进程 · 积分独立账本 IPC（余额快照 / 积分变动登记 / 读取）。
// 从 main/index.ts 拆出：积分账本与调用账本分离（不污染 events 统计），这里只做入参净化后转交 Ledger。

import { ipcMain } from 'electron';
import type { Ledger } from '../core/ledger.ts';
import type { CreditSnapshotInput, CreditEventInput } from '../core/ledger.ts';

/** 注册积分账本 IPC 通道（余额快照 / 积分变动登记 / 读取）。 */
export function registerCreditsIpc(deps: { ledger: Ledger }): void {
  const { ledger } = deps;

  ipcMain.handle('molens:credits-get', async () => ({ snapshots: ledger.creditSnapshots(), events: ledger.creditEvents() }));
  ipcMain.handle('molens:credit-snapshot', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as Partial<CreditSnapshotInput>;
    return ledger.recordCreditSnapshot({
      software: String(payload.software ?? 'unknown'),
      provider: String(payload.provider ?? 'unknown'),
      balance: Number(payload.balance) || 0,
      unit: String(payload.unit ?? 'points'),
      source: payload.source === 'adapter' || payload.source === 'points-rule' ? payload.source : 'manual',
      note: typeof payload.note === 'string' ? payload.note : null,
      time: typeof payload.time === 'string' ? payload.time : undefined,
    });
  });
  ipcMain.handle('molens:credit-event', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as Partial<CreditEventInput>;
    return ledger.recordCreditEvent({
      software: String(payload.software ?? 'unknown'),
      provider: String(payload.provider ?? 'unknown'),
      delta: Number(payload.delta) || 0,
      reason: payload.reason === 'grant' || payload.reason === 'reset' ? payload.reason : 'consume',
      refEventId: typeof payload.refEventId === 'string' ? payload.refEventId : null,
      basis: payload.basis === 'reported' || payload.basis === 'priced' || payload.basis === 'estimated' ? payload.basis : null,
      time: typeof payload.time === 'string' ? payload.time : undefined,
    });
  });
}
