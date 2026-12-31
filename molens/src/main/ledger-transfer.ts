// 主进程 · 账本管理（导出 / 导入 / 原始负载占用 / 瘦身）IPC。
//
// 从 main/index.ts 拆出的独立模块：对外只暴露 registerLedgerTransferIpc(deps)，依赖由调用方注入
// （账本、数据目录、窗口、通知）——便于单测替换，也避免 main 继续膨胀。
// 纪律：导出只读不写；导入用 INSERT OR IGNORE + 主键校验，不覆盖既有数据；
//       raw_payload 默认不导出（可能含提示词/回复片段）；大文件分批流式处理 + 进度回报。

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import type { CallEvent } from '@mofamily/kernel';
import type { Ledger } from '../core/ledger.ts';
import type { NotificationKind, NotificationLevel } from '../core/notifications.ts';
import { logInfo, logError } from './log.ts';
import { explicitTransferFile } from '../core/transfer-file.ts';
import {
  EXPORT_SCHEMA, toExportEventRow, toExportCreditSnapshot, toExportCreditEvent,
  eventFromExportRow, exportedEventIsConsistent, parseExportRecord, parseExportManifest, snapshotFromExportRow,
  type ExportManifest,
} from '../core/ledger-portability.ts';

export interface LedgerTransferDeps {
  dataDir: string;
  ledger: Ledger;
  /** 当前主窗口（可能尚未创建/已销毁）—— 用于文件对话框与进度推送。 */
  getWindow(): BrowserWindow | null;
  /** 账本是否保留原始负载（设置页回显「明细原始负载占用」）。 */
  getKeepRawPayload(): boolean;
  /** 写一条通知中心记录（落盘 + 推送由 main 负责）。 */
  notify(input: { kind: NotificationKind; level: NotificationLevel; title: string; detail: string }): void;
}

/** 注册账本导出/导入 IPC 通道（只读导出、INSERT OR IGNORE 导入、分批进度回报）。 */
export function registerLedgerTransferIpc(deps: LedgerTransferDeps): void {
  const { dataDir, ledger } = deps;

  // ── 账本导出 / 导入（P3-3）──────────────────────────────────────────
  // 纪律：导出只读不写；导入用 INSERT OR IGNORE + 主键校验，不覆盖既有数据；
  // raw_payload 默认不导出（可能含提示词/回复片段）；大文件分批流式处理 + 进度回报。

  function portabilityProgress(phase: 'export' | 'import', done: number, total: number): void {
    try { deps.getWindow()?.webContents.send('molens:ledger-portability-progress', { phase, done, total }); } catch { /* 窗口还没起来 */ }
  }

  ipcMain.handle('molens:ledger-export', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as { days?: number; includeRawPayload?: boolean; file?: string };
    const days = typeof payload.days === 'number' && Number.isFinite(payload.days) ? Math.max(0, Math.floor(payload.days)) : 30;
    const includeRawPayload = payload.includeRawPayload === true;
    const stamp = new Date().toISOString().slice(0, 10);
    // P2-11：生产环境忽略 renderer 传入的 file，只走系统对话框；仅自检脚本（显式环境变量）可直接指定路径。
    const allowFilePath = process.env.MOLENS_TEST_ALLOW_FILE_PATH === '1';
    let target = explicitTransferFile(payload, allowFilePath);
    if (!target) {
      const options: Electron.SaveDialogOptions = {
        title: '导出墨镜账本',
        defaultPath: path.join(app.getPath('documents'), `molens-ledger-${stamp}.jsonl`),
        filters: [{ name: 'JSONL（墨镜账本导出）', extensions: ['jsonl'] }],
      };
      const win = deps.getWindow();
      const save = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
      if (save.canceled || !save.filePath) return { ok: false, canceled: true };
      target = save.filePath;
    }
    const filter = { days };
    const snapshots = ledger.allCreditSnapshots();
    const creditEvents = ledger.creditEvents(0);
    const manifest: ExportManifest = {
      schema: EXPORT_SCHEMA,
      exportedAt: new Date().toISOString(),
      app: 'molens',
      appVersion: app.getVersion(),
      counts: { events: ledger.countEvents(filter), creditSnapshots: snapshots.length, creditEvents: creditEvents.length },
      options: { includeRawPayload, days },
      // 如实声明「本文件可能含算不出主键的老行」：导入方据此对这些行信任导出的 id，
      // 而不是把它们当坏行丢掉（否则换机/重装会静默丢整段历史）。2026-12-28 修。
      ...(ledger.countRowsWithoutKeys() > 0 ? { mayContainLegacyIds: true } : {}),
    };
    const out = fsSync.createWriteStream(target, { encoding: 'utf8' });
    const writeLine = (value: unknown): Promise<void> => new Promise((resolve, reject) => {
      out.write(`${JSON.stringify(value)}\n`, (err?: Error | null) => (err ? reject(err) : resolve()));
    });
    try {
      await writeLine(manifest);
      let done = 0;
      await ledger.eventsForExport(filter, async rows => {
        for (const row of rows) await writeLine(toExportEventRow(row, includeRawPayload));
        done += rows.length;
        portabilityProgress('export', done, manifest.counts.events);
      });
      for (const snapshot of snapshots) await writeLine(toExportCreditSnapshot(snapshot));
      for (const event of creditEvents) await writeLine(toExportCreditEvent(event));
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      deps.notify({
        kind: 'system', level: 'success', title: '账本导出完成',
        detail: `${manifest.counts.events} 条事件 + ${snapshots.length} 条积分快照 + ${creditEvents.length} 条积分变动`,
      });
      logInfo('transfer', `导出完成 · ${manifest.counts.events} 条事件 + ${snapshots.length} 条积分快照 + ${creditEvents.length} 条积分变动 → ${target}（范围 days=${days}，含原始负载=${includeRawPayload}）`);
      return { ok: true, file: target, count: manifest.counts.events, credits: snapshots.length + creditEvents.length, includeRawPayload };
    } catch (error) {
      out.destroy();
      const message = (error as Error).message;
      deps.notify({ kind: 'system', level: 'error', title: '账本导出失败', detail: message });
      logError('transfer', `导出失败：${message}`);
      return { ok: false, error: message };
    }
  });

  ipcMain.handle('molens:ledger-import', async (_event, input: unknown) => {
    const payload = (input && typeof input === 'object' ? input : {}) as { file?: string };
    // P2-11：同导出——生产环境忽略 file，必须走系统打开对话框。
    const allowFilePath = process.env.MOLENS_TEST_ALLOW_FILE_PATH === '1';
    let file = explicitTransferFile(payload, allowFilePath);
    if (!file) {
      const options: Electron.OpenDialogOptions = {
        title: '导入墨镜账本',
        properties: ['openFile'],
        filters: [{ name: 'JSONL（墨镜账本导出）', extensions: ['jsonl'] }],
      };
      const win = deps.getWindow();
      const opened = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
      if (opened.canceled || !opened.filePaths[0]) return { ok: false, canceled: true };
      file = opened.filePaths[0];
    }
    const rl = readline.createInterface({ input: fsSync.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    let first = true;
    let manifest: ExportManifest | null = null;
    let added = 0;
    let duplicates = 0;
    let badLines = 0;
    let credits = 0;
    let seen = 0;
    const batch: Array<{ id: string; event: CallEvent; snapshot: ReturnType<typeof snapshotFromExportRow> }> = [];
    // 导入期间延迟落盘：积分记录逐条 persist 会把整库重写 N 次，结束时统一写一次
    // 引用计数配对（P2-13）：只释放自己这一层，绝不强制归零影响并发的采集轮。
    ledger.setPersistDeferred(true);
    let deferReleased = false;
    const releaseDefer = async (): Promise<void> => {
      if (deferReleased) return;
      deferReleased = true;
      await ledger.releasePersistDeferred();
    };
    const flush = async (): Promise<void> => {
      if (!batch.length) return;
      const written = await ledger.insertExportedEvents(batch);
      added += written.inserted;
      duplicates += written.duplicates;
      batch.length = 0;
    };
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (first) {
          first = false;
          manifest = parseExportManifest(trimmed);
          if (!manifest) return { ok: false, error: '不是墨镜账本导出文件（首行 manifest 缺失或版本不符）' };
          continue;
        }
        const record = parseExportRecord(trimmed);
        if (!record) { badLines++; continue; }
        if (record.type === 'event') {
          // 主键自洽校验：导出 id 与按列还原后算出的 id 不一致 ⇒ 这行不可信，按坏行跳过。
          // 老库行（key 列是 NULL、主键含当时的 dedupeKey）算不出原 id ⇒ 依 manifest 的声明信任导出 id。
          if (!exportedEventIsConsistent(record, { trustLegacyIds: manifest?.mayContainLegacyIds === true })) { badLines++; continue; }
          const event = eventFromExportRow(record);
          if (!event) { badLines++; continue; }
          batch.push({ id: record.id, event, snapshot: snapshotFromExportRow(record) });
          if (batch.length >= 2000) await flush();
        } else if (record.type === 'creditSnapshot') {
          const source = record.source;
          if (source !== 'manual' && source !== 'adapter' && source !== 'points-rule') { badLines++; continue; }
          await ledger.recordCreditSnapshot({
            software: record.software, provider: record.provider, balance: record.balance,
            unit: record.unit, source, note: record.note ?? null, time: record.time,
          });
          credits++;
        } else if (record.type === 'creditEvent') {
          const reason = record.reason;
          if (reason !== 'grant' && reason !== 'consume' && reason !== 'reset') { badLines++; continue; }
          const basis = record.basis === 'reported' || record.basis === 'priced' || record.basis === 'estimated' ? record.basis : null;
          await ledger.recordCreditEvent({
            software: record.software, provider: record.provider, delta: record.delta,
            reason, refEventId: record.ref_event_id ?? null, basis, time: record.time,
          });
          credits++;
        }
        seen++;
        if (seen % 2000 === 0) portabilityProgress('import', seen, manifest?.counts.events ?? 0);
      }
      await flush();
      await releaseDefer();
      deps.notify({
        kind: 'system', level: added > 0 ? 'success' : 'info', title: '账本导入完成',
        detail: `新增 ${added} 条，重复 ${duplicates} 条，坏行 ${badLines} 条，积分 ${credits} 条`,
      });
      logInfo('transfer', `导入完成 · 新增 ${added} 条，重复 ${duplicates} 条，坏行 ${badLines} 条，积分 ${credits} 条 ← ${file}`);
      return { ok: true, added, duplicates, badLines, credits, file };
    } catch (error) {
      await releaseDefer().catch(() => {});
      const message = (error as Error).message;
      deps.notify({ kind: 'system', level: 'error', title: '账本导入失败', detail: message });
      logError('transfer', `导入失败：${message}`);
      return { ok: false, error: message };
    } finally {
      // 兜底：首行不是 manifest 时的**提前 return** 也会走到这里。
      // releaseDefer 幂等：正常/异常路径已释放过则不再重复减计数，提前 return 也能可靠归还本层延迟。
      await releaseDefer().catch(() => {});
    }
  });

  /** 账本里原始负载的占用（设置页回显 + 瘦身预览）。 */
  ipcMain.handle('molens:ledger-raw-usage', async () => ({ bytes: ledger.rawPayloadBytes(), keepRawPayload: deps.getKeepRawPayload() }));

  /**
   * 瘦身：清除账本里已存的**原始负载**（原始行原文）。
   * 不可撤销 ⇒ 先整份备份 ledger.db 再清；原始行的权威在源文件（还在本机，按「来源+会话+时间」可回源现查）。
   */
  ipcMain.handle('molens:ledger-slim', async () => {
    try {
      const bytes = ledger.rawPayloadBytes();
      if (!bytes) return { ok: true, freed: 0, backup: null };
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '').slice(0, 14);
      const backup = path.join(dataDir, `ledger.db.bak-slim-${stamp}`);
      await fs.copyFile(path.join(dataDir, 'ledger.db'), backup).catch(error => {
        throw new Error(`备份账本失败，未执行瘦身：${(error as Error).message}`);
      });
      const changed = await ledger.stripRawPayload();
      deps.notify({
        kind: 'system', level: 'success', title: '账本瘦身完成',
        detail: `清除 ${changed} 条原始负载（约 ${(bytes / 1024 / 1024).toFixed(0)}MB），备份 ${path.basename(backup)}`,
      });
      return { ok: true, freed: bytes, changed, backup };
    } catch (error) {
      const message = (error as Error).message;
      deps.notify({ kind: 'system', level: 'error', title: '账本瘦身失败', detail: message });
      return { ok: false, error: message };
    }
  });
}
