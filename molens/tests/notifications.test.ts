// 通知中心（墨桥踩坑手册 U-13）：关键事件要告知使用者，并且**留历史可回看**。
// 这里锁四件事：落盘往返、合并窗口不刷屏、已读计数、历史上限。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  loadNotifications, saveNotifications, upsertNotification, markRead, unreadCount,
  NOTIFICATION_LIMIT, notificationsFileOf, type AppNotification,
} from '../src/core/notifications.ts';

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'molens-notif-'));
}

test('落盘往返：写进去再读出来，字段不丢', async () => {
  const dir = await tmpDir();
  const list = upsertNotification([], { kind: 'ingest', level: 'success', title: '采集完成', detail: '新增 3 条' });
  await saveNotifications(dir, list);
  const loaded = await loadNotifications(dir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].title, '采集完成');
  assert.equal(loaded[0].detail, '新增 3 条');
  assert.equal(loaded[0].level, 'success');
  assert.equal(loaded[0].read, false);
  assert.equal(loaded[0].count, 1);
  assert.ok(await fs.stat(notificationsFileOf(dir)).then(() => true), '通知文件应落盘');
  await fs.rm(dir, { recursive: true, force: true });
});

test('文件不存在 / 是坏 JSON：读成空列表，不让启动卡住', async () => {
  const dir = await tmpDir();
  assert.deepEqual(await loadNotifications(dir), []);
  await fs.writeFile(notificationsFileOf(dir), '{ 这不是 json');
  assert.deepEqual(await loadNotifications(dir), []);
  await fs.rm(dir, { recursive: true, force: true });
});

test('合并窗口内同类同标题 → 合并成一条并累计次数（不刷屏）', () => {
  const t0 = '2026-12-27T10:00:00.000Z';
  const t1 = '2026-12-27T10:02:00.000Z';
  let list = upsertNotification([], { kind: 'ingest', level: 'success', title: '采集完成', detail: '新增 1 条', at: t0 });
  list = upsertNotification(list, { kind: 'ingest', level: 'success', title: '采集完成', detail: '新增 2 条', at: t1 });
  assert.equal(list.length, 1, '窗口内同事件应合并为一条');
  assert.equal(list[0].count, 2);
  assert.equal(list[0].detail, '新增 2 条');
  assert.equal(list[0].at, t1);
});

test('合并窗口外（或标题/类型不同）→ 各记一条，历史可回看', () => {
  const t0 = '2026-12-27T10:00:00.000Z';
  const later = new Date(Date.parse(t0) + 11 * 60 * 1000).toISOString();
  let list = upsertNotification([], { kind: 'ingest', level: 'success', title: '采集完成', detail: 'a', at: t0 });
  list = upsertNotification(list, { kind: 'ingest', level: 'success', title: '采集完成', detail: 'b', at: later });
  list = upsertNotification(list, { kind: 'pricing', level: 'success', title: '采集完成', detail: 'c', at: later });
  assert.equal(list.length, 3);
  // 最新的在最前
  assert.equal(list[0].kind, 'pricing');
});

test('已读：标一条 / 标全部，未读计数随之变化', () => {
  let list = upsertNotification([], { kind: 'ingest', level: 'error', title: '采集失败', detail: 'x' });
  list = upsertNotification(list, { kind: 'pricing', level: 'success', title: '费率表已保存', detail: 'y' });
  assert.equal(unreadCount(list), 2);
  const first = list[0];
  list = markRead(list, first.id);
  assert.equal(unreadCount(list), 1);
  assert.equal(list.find(n => n.id === first.id)?.read, true);
  list = markRead(list);
  assert.equal(unreadCount(list), 0);
  assert.ok(list.every(n => n.read));
});

test('已读之后再发生同一事件 → 记成新的一条（用户读过的结论不会被"复活"合并掉）', () => {
  const t0 = '2026-12-27T10:00:00.000Z';
  let list = upsertNotification([], { kind: 'ingest', level: 'success', title: '采集完成', detail: 'a', at: t0 });
  list = markRead(list, list[0].id);
  list = upsertNotification(list, { kind: 'ingest', level: 'success', title: '采集完成', detail: 'b', at: t0 });
  assert.equal(list.length, 2);
});

test('历史上限：超过 NOTIFICATION_LIMIT 只留最新的', async () => {
  const dir = await tmpDir();
  const many: AppNotification[] = Array.from({ length: NOTIFICATION_LIMIT + 25 }, (_, i) => ({
    id: `id-${i}`, kind: 'ingest' as const, level: 'info' as const, title: `t${i}`,
    detail: 'd', at: new Date().toISOString(), read: true, count: 1,
  }));
  const saved = await saveNotifications(dir, many);
  assert.equal(saved.length, NOTIFICATION_LIMIT);
  const loaded = await loadNotifications(dir);
  assert.equal(loaded.length, NOTIFICATION_LIMIT);
  await fs.rm(dir, { recursive: true, force: true });
});

test('旧文件没有 count 字段 → 读出来补成 1（向后兼容）', async () => {
  const dir = await tmpDir();
  await fs.writeFile(notificationsFileOf(dir), JSON.stringify([
    { id: 'x', kind: 'ingest', level: 'info', title: '旧通知', detail: 'd', at: '2026-12-27T10:00:00.000Z', read: false },
  ]));
  const loaded = await loadNotifications(dir);
  assert.equal(loaded[0].count, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
