// AutoClaw 适配器（2026-12-28 从通用 session-spec 独立出来）。
//
// 与 MiniMax Code 同构：usage 里的 `cacheRead` 是**会话内累计值**（单调递增），
// `input` 是每次调用的新鲜输入。通用 spec 按行直存 ⇒ 缓存读被重复计几十倍
// （实测本机：total = input + output + cacheRead，62/62 条吻合 ⇒ input 不含缓存）。
//
// 2026-12-28 晚补充：AutoClaw **官方版**（%APPDATA%\AutoClaw-official）落盘位置与格式都换了 ——
//   · 位置：`%APPDATA%\AutoClaw-official\accounts\<accountId>\runtime\traces\<sessionId>\transcript-<runId>.jsonl`
//     （同目录还有 `trace-*.jsonl`，是 trace 事件流，**不读**——里面也带 usage 字样，读了会重复计）；
//   · 格式：`neutral-session-entry-v2`，用量在 `entryType:"assistant"` 行的 `payload.data.usage`
//     （input 与 cacheRead 都是**本 run 内累计值**，output 当次；`entryType:"answer"` 是整轮汇总，不取）；
//   · 旧版 `~/.openclaw-autoclaw/agents/*/sessions/*.jsonl` 的 `message.usage` 仍照读（向后兼容）。
// 两种格式的字段差异都在 cumulative-cache.ts 里摊平成同一个 UsageRow。
//
// 为什么不再写死路径：官方版把目录从 `~/.openclaw-autoclaw/agents` 换到了
// `%APPDATA%\AutoClaw-official\accounts\*\runtime\traces`，写死路径的适配器就「静默采不到」。
// 现在改成**发现式**：先在 AppData(漫游/本地) 与用户目录里找名字含 autoclaw / openclaw 的数据根，
// 再在这些根下（跳过 Chromium 缓存 / 工作区等无关目录）找 `traces` 与 `sessions` 目录，
// 目录里的 `*.jsonl`（traces 下排除 `trace-*.jsonl`）都算会话文件。
// 这样它把 runtime 改名、把账号目录挪位置，甚至把 traces 挪到数据根下，都还能找到；
// 若连 `traces`/`sessions` 这个目录名都换掉，则由 cumulative-cache 的「认不出用量行 ⇒ 报错且不推进游标」兜底，不会静默丢数。
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeCumulativeCacheAdapter } from './cumulative-cache.ts';
import { appDataOf, localAppDataOf, homeOf } from '../env-paths.ts';

/** 旧版（openclaw 内核）会话目录：~/.openclaw-autoclaw/agents。 */
export function locateAutoClawAgents(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeOf(env), '.openclaw-autoclaw', 'agents');
}

/** 官方版会话落盘目录：%APPDATA%\AutoClaw-official\accounts\<accountId>\runtime\traces（每个账号一个）。 */
export async function locateAutoClawTraceDirs(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const accounts = path.join(appDataOf(env), 'AutoClaw-official', 'accounts');
  const entries = await fs.readdir(accounts, { withFileTypes: true }).catch(() => []);
  return entries
    .filter(entry => entry.isDirectory())
    .map(entry => path.join(accounts, entry.name, 'runtime', 'traces'));
}

/** 发现式遍历时要跳过的目录（Chromium 缓存、工作区、日志等无关且可能很大的目录）。 */
const SKIP_DIRS = new Set([
  'cache', 'code cache', 'gpucache', 'dawngraphitecache', 'dawn_graphite_cache', 'gpupersistentcache',
  'grshadercache', 'shadercache', 'blob_storage', 'logs', 'network', 'local storage', 'session storage',
  'shared dictionary', 'sharedstorage', 'dictionaries', 'dips', 'partitions', 'node_modules', '.git',
  'workspace', 'projects', 'artifacts', 'workspace-artifacts', 'desktop-attachments', 'lark-cli-profile',
  'model-catalog', 'pi-resources', 'runtime.snapshots', 'instruction-packs', 'zcode-runtime', 'zwork-agent',
  'skills', 'memory', 'archive', 'outputs', 'vaults', 'attachments', 'toolchain', 'engines', 'updates',
  'office-plugin', 'visible-browser', 'device', 'diagnostics', 'apmplus', 'compile-cache',
  // Chromium 的「Sessions」是浏览器标签页恢复文件（不是会话记录）⇒ 连它的上级 user-data / Default 一起跳过
  'user-data', 'browser', 'default',
]);

/** 在 AutoClaw 数据根下找 `traces` / `sessions` 目录（有界深度，跳过无关目录）。 */
async function findSessionDirs(base: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > 4) return out;
  const entries = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (SKIP_DIRS.has(lower)) continue;
    if (lower === 'traces' || lower === 'sessions') { out.push(path.join(base, entry.name)); continue; }
    await findSessionDirs(path.join(base, entry.name), depth + 1, out);
  }
  return out;
}

/** AutoClaw 数据根候选：AppData(漫游/本地) 与用户目录下名字含 autoclaw / openclaw 的目录（排除 updater）。 */
export async function candidateAutoClawBases(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const roots = [appDataOf(env), localAppDataOf(env), homeOf(env)];
  const bases: string[] = [];
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lower = entry.name.toLowerCase();
      if (!/autoclaw|openclaw|open-claw/.test(lower)) continue;
      if (/updater|update/.test(lower)) continue;
      bases.push(path.join(root, entry.name));
    }
  }
  return bases;
}

/** 发现所有 AutoClaw 会话目录（官方版 traces + 旧版 agents 下各会话目录）；发现不到时退回写死的两个老路径。 */
export async function discoverAutoClawRoots(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const found: string[] = [];
  for (const base of await candidateAutoClawBases(env)) {
    for (const dir of await findSessionDirs(base)) if (!found.includes(dir)) found.push(dir);
  }
  if (found.length) return found;
  return [...await locateAutoClawTraceDirs(env), locateAutoClawAgents(env)];
}

export const autoclawAdapter = makeCumulativeCacheAdapter({
  id: 'autoclaw', label: 'AutoClaw', capabilities: ['cacheTokens', 'backfill'],
  // AutoClaw 的 cacheRead 是 run 内累计值（实测 cacheRead > contextTokens 111/125 行；
  // contextTokens == Δinput + ΔcacheRead 59/59；无 reset）⇒ 必须差分。
  cacheReadMode: 'cumulative',
  roots: async (env = process.env) => await discoverAutoClawRoots(env),
  // 会话目录里的 *.jsonl 都算；traces 目录下的 trace-*.jsonl 是 trace 事件流（也带 usage 字样）⇒ 排除。
  match: f => {
    const base = path.basename(f);
    return base.endsWith('.jsonl') && !base.startsWith('trace-');
  },
  modelOf: row => {
    const message = row.message && typeof row.message === 'object' ? row.message as Record<string, unknown> : null;
    return String(message?.model ?? 'unknown');
  },
  sessionOf: row => (typeof row.sessionId === 'string' ? row.sessionId : null),
  idOf: (row, fallback) => String(row.id ?? fallback),
});
