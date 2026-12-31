// MiniMax Code 适配器（2026-12-28 从通用 session-spec 独立出来）。
//
// ⚠️ 2026-12-30 实测校正：MiniMax 的 `usage.cacheRead` 是**每次调用的真实缓存读**（per-call），
// 不是会话内累计值。证据（本机 messages.jsonl 实测）：
//   · 行内恒等式 `totalTokens == input + output + cacheRead` 1689/1689 行成立；
//   · `cacheRead(i) ≈ input(i-1) + cacheRead(i-1)`（上一轮完整上下文）1663/1674（99%）；
//   · `cacheRead > totalTokens` 的行 0/1689（单次值不可能超过 total）；
//   · 692 行会话 raw_sum(cacheRead)=292M vs 最后一行上下文 791K ⇒ 比值 369.6（每轮都在重读整个上下文）。
//   ⇒ 必须**原始求和**。之前的 delta 换算把 499M 压成 4.2M（错 117 倍）。
//   · 与 AutoClaw 不同：AutoClaw 的 cacheRead 才是 run 内累计值（cacheRead > contextTokens 111/125 行）。
//
// 与 AutoClaw 共用 cumulative-cache.ts 的工厂（usage 结构同构），但通过 cacheReadMode 区分换算方式。
import path from 'node:path';
import { makeCumulativeCacheAdapter } from './cumulative-cache.ts';
import { homeOf } from '../env-paths.ts';

export function locateMiniMaxSessions(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeOf(env), '.minimax', 'v2', 'sessions');
}

export const minimaxAdapter = makeCumulativeCacheAdapter({
  id: 'minimax', label: 'MiniMax Code', capabilities: ['cacheTokens', 'backfill'],
  cacheReadMode: 'per-call',
  roots: (env = process.env) => [locateMiniMaxSessions(env)],
  match: f => f.endsWith('messages.jsonl'),
  modelOf: row => {
    const message = row.message && typeof row.message === 'object' ? row.message as Record<string, unknown> : null;
    return String(message?.model ?? 'unknown');
  },
  sessionOf: row => (typeof row.turn_id === 'string' ? row.turn_id : null),
  idOf: (row, fallback) => {
    const message = row.message && typeof row.message === 'object' ? row.message as Record<string, unknown> : null;
    return String(message?.responseId ?? row.message_id ?? fallback);
  },
});
