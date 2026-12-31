// 通知中心（墨桥踩坑手册 U-13：通知不能"4 秒消失看不到历史"）。
// 采集完成 / 采集失败 / 价目初始化结果这类关键事件都要告知使用者，并且**留历史**随时可回看。
// 存储：dataDir/notifications.json（原子写，和其它本地状态同一套通道；永不上云）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWrite } from '@mofamily/kernel';

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error';
export type NotificationKind = 'ingest' | 'pricing' | 'system';

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  level: NotificationLevel;
  title: string;
  detail: string;
  /** ISO 时间 */
  at: string;
  read: boolean;
  /** 合并次数：同一事件在合并窗口内累计发生了几次（1 = 只发生过一次）。 */
  count: number;
}

/** 历史上限：防止无限增长（本地文件，越界丢最旧的）。 */
export const NOTIFICATION_LIMIT = 200;
/** 同类事件合并窗口：自动采集 15s 一轮，重复事件不该刷屏——窗口内合并成一条并累计次数。 */
const MERGE_WINDOW_MS = 10 * 60 * 1000;

/** 通知中心落盘文件路径（dataDir/notifications.json）。 */
export function notificationsFileOf(dataDir: string): string {
  return path.join(dataDir, 'notifications.json');
}

/** 读通知历史；缺文件/坏 JSON/非数组 → 空列表，不阻塞启动。 */
export async function loadNotifications(dataDir: string): Promise<AppNotification[]> {
  const raw = await fs.readFile(notificationsFileOf(dataDir), 'utf8').catch(() => '');
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((n): n is AppNotification => Boolean(n) && typeof (n as AppNotification).id === 'string')
      .map(n => ({ ...n, count: typeof n.count === 'number' ? n.count : 1 }))
      .slice(0, NOTIFICATION_LIMIT);
  } catch {
    return [];   // 坏 JSON 不让启动卡住
  }
}

/** 写通知历史（最多保留 NOTIFICATION_LIMIT 条），返回实际写入的列表。 */
export async function saveNotifications(dataDir: string, list: AppNotification[]): Promise<AppNotification[]> {
  const trimmed = list.slice(0, NOTIFICATION_LIMIT);
  await atomicWrite(notificationsFileOf(dataDir), JSON.stringify(trimmed, null, 2));
  return trimmed;
}

/**
 * 追加/合并一条通知。
 * 同 kind + 同 title 且在合并窗口内 → 合并到那一条（累计次数、更新详情与时间），不刷屏 ✓；
 * 否则新插一条（最新的在最前）✓。
 */
export function upsertNotification(
  list: AppNotification[],
  input: Omit<AppNotification, 'id' | 'at' | 'read' | 'count'> & { at?: string; id?: string },
): AppNotification[] {
  const at = input.at ?? new Date().toISOString();
  const same = list.find(n =>
    n.kind === input.kind && n.title === input.title && !n.read
    && Date.parse(at) - Date.parse(n.at) < MERGE_WINDOW_MS);
  if (same) {
    const merged: AppNotification = { ...same, detail: input.detail, at, count: (same.count ?? 1) + 1 };
    // 合并后更新了时间 ⇒ 移到最前（列表按时间新到旧，不移动会出现「刚更新的条目埋在下面」）
    return [merged, ...list.filter(n => n.id !== same.id)];
  }
  const item: AppNotification = {
    id: input.id ?? `${Date.parse(at)}-${Math.random().toString(36).slice(2, 8)}`,
    kind: input.kind,
    level: input.level,
    title: input.title,
    detail: input.detail,
    at,
    read: false,
    count: 1,
  };
  return [item, ...list].slice(0, NOTIFICATION_LIMIT);
}

/** 标记已读（传 id 只标一条；不传 id 全标）。 */
export function markRead(list: AppNotification[], id?: string): AppNotification[] {
  if (!id) return list.map(n => ({ ...n, read: true }));
  return list.map(n => (n.id === id ? { ...n, read: true } : n));
}

/** 未读条数（铃铛角标）。 */
export function unreadCount(list: AppNotification[]): number {
  return list.filter(n => !n.read).length;
}
