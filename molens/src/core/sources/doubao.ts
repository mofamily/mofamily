// 豆包（豆包 PC / Doubao）本地积分与会员信息读取器（2026-12-30 新增）
//
// 只读豆包自己写在磁盘上的**两份 Chromium 配置文件**（不联网、不解密、不改）：
//   ① %LOCALAPPDATA%\Doubao\User Data\Default\Preferences
//        saman.last_user.credit.total_credit_num —— 积分余额（字符串，例："0"）
//        saman.last_user.name / user_id           —— 当前登录用户
//   ② %LOCALAPPDATA%\Doubao\User Data\Local State
//        saman.<…>.enterprise —— **字符串化的 JSON**，里面
//        samantha-web-multi-user-profile-store.multiUserProfiles[0].membership_info
//        = { has_active_subscription, level, membership_display_name, … }
//
// 口径说明（重要）：豆包 PC 的**逐次模型调用 token 用量本机不落盘**
//   （agent 模式轨迹只有对话内容、IM/消息库加密、运行日志与缓存里没有 token 字段）；
//   豆包展示的**每日免费额度/剩余次数**来自云端接口 quota/summary ⇒ 墨镜不上云也取不到。
//   所以这里只能给出**积分余额 + 会员等级**这一条本地事实；记进账本的积分快照（credit_snapshots）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { localAppDataOf } from './env-paths.ts';

export interface DoubaoLocalInfo {
  /** 积分余额（点）；文件里是字符串，这里转成数字。 */
  balance: number;
  /** 会员等级（free / pro / …），本地没写时为 null。 */
  level: string | null;
  /** 是否有生效的订阅。 */
  hasSubscription: boolean | null;
  /** 当前登录用户名（本地缓存里），仅作说明用。 */
  userName: string | null;
  /** 读到的是哪几份文件（排障用）。 */
  sources: string[];
}

/** 豆包数据根（%LOCALAPPDATA%\Doubao）。 */
export function locateDoubaoRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(localAppDataOf(env), 'Doubao');
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const raw = await fs.readFile(file, 'utf8').catch(() => '');
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

/** 在任意深度的对象里找第一个「字符串里含 needle」的字符串值，返回解析后的对象。 */
function findEmbeddedJson(root: unknown, needle: string, depth = 0): Record<string, unknown> | null {
  if (depth > 8 || !root || typeof root !== 'object') return null;
  for (const value of Object.values(root as Record<string, unknown>)) {
    if (typeof value === 'string') {
      if (value.includes(needle)) {
        try {
          const parsed = JSON.parse(value) as unknown;
          if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
        } catch { /* 不是 JSON */ }
      }
      continue;
    }
    if (value && typeof value === 'object') {
      const found = findEmbeddedJson(value, needle, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 从 multiUserProfiles 里取第一个有 membership_info 的档案。 */
function membershipOf(profileStore: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!profileStore) return null;
  const profiles = profileStore.multiUserProfiles;
  if (!Array.isArray(profiles)) return null;
  for (const item of profiles) {
    if (item && typeof item === 'object') {
      const info = (item as Record<string, unknown>).membership_info;
      if (info && typeof info === 'object') return info as Record<string, unknown>;
    }
  }
  return null;
}

/**
 * 读豆包本地的积分与会员信息。
 * 读不到（没装豆包 / 未登录 / 结构变了）时返回 null —— **不猜、不造 0**。
 */
export async function readDoubaoLocalInfo(env: NodeJS.ProcessEnv = process.env): Promise<DoubaoLocalInfo | null> {
  const root = locateDoubaoRoot(env);
  const sources: string[] = [];

  // ① Preferences：积分余额
  const prefs = await readJson(path.join(root, 'User Data', 'Default', 'Preferences'));
  const saman = prefs && typeof prefs.saman === 'object' ? prefs.saman as Record<string, unknown> : null;
  const lastUser = saman && typeof saman.last_user === 'object' ? saman.last_user as Record<string, unknown> : null;
  const credit = lastUser && typeof lastUser.credit === 'object' ? lastUser.credit as Record<string, unknown> : null;
  const rawBalance = credit?.total_credit_num;
  const balance = typeof rawBalance === 'number' ? rawBalance
    : typeof rawBalance === 'string' && rawBalance.trim() !== '' && Number.isFinite(Number(rawBalance)) ? Number(rawBalance)
      : null;
  if (balance === null) return null;
  sources.push('Default/Preferences');

  // ② Local State：会员等级与订阅状态（藏在字符串化的 JSON 里）
  let level: string | null = null;
  let hasSubscription: boolean | null = null;
  const localState = await readJson(path.join(root, 'User Data', 'Local State'));
  const embedded = findEmbeddedJson(localState, 'membership_info');
  const membership = membershipOf(
    embedded && typeof embedded['samantha-web-multi-user-profile-store'] === 'object'
      ? embedded['samantha-web-multi-user-profile-store'] as Record<string, unknown>
      : null,
  );
  if (membership) {
    if (typeof membership.level === 'string') level = membership.level;
    if (typeof membership.has_active_subscription === 'boolean') hasSubscription = membership.has_active_subscription;
    sources.push('Local State');
  }

  return {
    balance,
    level,
    hasSubscription,
    userName: typeof lastUser?.name === 'string' ? lastUser.name : null,
    sources,
  };
}
