// 墨镜桥（T3.3，V17）：墨枢消费墨镜 /ledger/health——余量感知联动。
// 发现链：kernel registry 分片（maxAgeMs 90s 过滤）拿墨镜 port+dataDir → dataDir\token 拿 Bearer
// → GET /ledger/health?windowHours=24（信封解包）。内存缓存 60s（总览/派发两处共用，不刷爆墨镜）。
//
// 余量感知映射（保守纪律）：
//   degraded（窗口成功率 <90%）→ 建议档位 tight（派发降权——成功率差说明上游不稳）；
//   healthy → 不自动升档（用户手动标记是主观意愿，健康只证明"在正常用"）；
//   no_data / 墨镜未跑 → null（无信息，保持手动标记）。

import fs from 'node:fs/promises';
import path from 'node:path';
import { list, registryDir } from '@mofamily/kernel';

export interface MolensCreditSnapshot {
  software: string;
  provider: string;
  balance: number;
  unit: string;
  source: string;
  time: string;
}

export interface MolensHealthView {
  /** false = 墨镜未跑/未装/端点不可达（error 说明原因）。 */
  available: boolean;
  status?: 'healthy' | 'degraded' | 'no_data';
  successRate?: number;
  calls?: number;
  windowHours?: number;
  lastTime?: string | null;
  /** 近 24h 消耗速率（墨镜重构新增，旧墨镜缺失时 undefined）。 */
  burnRate24h?: { calls: number; tokens: number; cost: number };
  /** 独立积分/余量快照（旧墨镜缺失时 undefined）。 */
  credits?: MolensCreditSnapshot[];
  /** 余量建议档位（degraded→tight；其余 null=保持手动）。 */
  suggestedLevel: 'tight' | null;
  fetchedAt: string;
  error?: string;
}

const CACHE_TTL_MS = 60_000;
let cache: { at: number; view: MolensHealthView } | null = null;

/** registry 分片发现墨镜（在跑才会心跳——lastSeen 90s 内视为运行中）。 */
export async function discoverMolens(entriesDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<{ port: number; dataDir: string; tokenFile: string } | null> {
  const manifests = await list({ entriesDir, env, maxAgeMs: 90_000 });
  const molens = manifests.find(m => m.id === 'molens');
  if (!molens?.port || !molens.dataDir) return null;
  return { port: molens.port, dataDir: molens.dataDir, tokenFile: path.join(molens.dataDir, 'token') };
}

/** 拉取墨镜健康（信封解包）。HTTP/令牌任何失败 → available:false + error（旁观者不抛）。 */
export async function fetchMolensHealth(opts: {
  port: number;
  tokenFile: string;
  windowHours?: number;
  fetchFn?: typeof fetch;
  readFileFn?: typeof fs.readFile;
}): Promise<MolensHealthView> {
  const now = new Date().toISOString();
  let token: string;
  try {
    const read = opts.readFileFn ?? fs.readFile;
    token = (await read(opts.tokenFile, 'utf8')).trim();
  } catch (error) {
    return { available: false, suggestedLevel: null, fetchedAt: now, error: `墨镜令牌不可读（墨镜未运行过？）: ${(error as Error).message}` };
  }
  try {
    const doFetch = opts.fetchFn ?? fetch;
    const res = await doFetch(`http://127.0.0.1:${opts.port}/ledger/health?windowHours=${opts.windowHours ?? 24}`, {
      headers: { Authorization: `Bearer ${token}` },
      // 墨镜进程活着但事件循环卡死时 undici 默认约 5 分钟才超时——总览刷新一直转圈（S-20 类）
      signal: AbortSignal.timeout(3000),
    });
    const json = (await res.json()) as { payload: {
      status?: string; successRate?: number; calls?: number; windowHours?: number; lastTime?: string;
      burnRate24h?: { calls: number; tokens: number; cost: number }; error?: { message?: string };
    } };
    if (!res.ok) {
      return { available: false, suggestedLevel: null, fetchedAt: now, error: json.payload?.error?.message ?? `HTTP ${res.status}` };
    }
    const p = json.payload;
    const status = p.status === 'healthy' || p.status === 'degraded' || p.status === 'no_data' ? p.status : 'no_data';
    const credits = await fetchMolensCredits({ port: opts.port, token, fetchFn: doFetch });
    return {
      available: true,
      status,
      successRate: typeof p.successRate === 'number' ? p.successRate : undefined,
      calls: typeof p.calls === 'number' ? p.calls : undefined,
      windowHours: p.windowHours,
      lastTime: p.lastTime,
      burnRate24h: p.burnRate24h,
      credits,
      suggestedLevel: status === 'degraded' ? 'tight' : null,
      fetchedAt: now,
    };
  } catch (error) {
    return { available: false, suggestedLevel: null, fetchedAt: now, error: (error as Error).message };
  }
}

/** 拉取独立积分/余量快照（旁观者：任何失败静默返回 undefined，不影响 health）。 */
export async function fetchMolensCredits(opts: { port: number; token: string; fetchFn?: typeof fetch }): Promise<MolensCreditSnapshot[] | undefined> {
  try {
    const doFetch = opts.fetchFn ?? fetch;
    const res = await doFetch(`http://127.0.0.1:${opts.port}/ledger/credits`, {
      headers: { Authorization: `Bearer ${opts.token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { payload?: { snapshots?: MolensCreditSnapshot[] } };
    const list = json.payload?.snapshots;
    return Array.isArray(list) ? list : undefined;
  } catch { return undefined; }
}

/** 余量感知映射（纯函数可测）：degraded → tight，其余保持手动。 */
export function healthToQuotaLevel(health: MolensHealthView | null): 'tight' | null {
  return health?.available && health.status === 'degraded' ? 'tight' : null;
}

/** 真实积分余额 + 24h 消耗速率 → 余量档位建议（不猜数：仅 points 量纲明确时推导，不自动升档覆盖手动）。 */
export function suggestQuotaLevelFromCredits(
  health: MolensHealthView | null,
  software: string,
  minDays = 2,
): 'plenty' | 'normal' | 'tight' | null {
  if (!health?.available || health.status === 'degraded') return null;
  const snap = (health.credits ?? []).find(c => c.software === software);
  if (!snap || snap.unit !== 'points') return null;
  const burn = health.burnRate24h?.calls ?? 0;
  if (burn <= 0) return null;
  const daysLeft = snap.balance / burn;
  if (daysLeft < minDays) return 'tight';
  if (daysLeft >= minDays * 7) return 'plenty';
  return 'normal';
}

/** 对外入口：发现 → 拉取（60s 缓存）。墨镜没跑是常态——available:false 不算错误。 */
export async function getMolensHealth(opts: { entriesDir?: string; env?: NodeJS.ProcessEnv; force?: boolean; fetchFn?: typeof fetch } = {}): Promise<MolensHealthView> {
  if (!opts.force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.view;
  let view: MolensHealthView;
  const discovered = await discoverMolens(opts.entriesDir, opts.env).catch(() => null);
  if (!discovered) {
    view = { available: false, suggestedLevel: null, fetchedAt: new Date().toISOString(), error: 'registry 未发现墨镜（未运行）' };
  } else {
    view = await fetchMolensHealth({ port: discovered.port, tokenFile: discovered.tokenFile, fetchFn: opts.fetchFn });
  }
  cache = { at: Date.now(), view };
  return view;
}

/** 清缓存（测试用）。 */
export function resetMolensHealthCache(): void {
  cache = null;
}

// registryDir 引用保持（discoverMolens 的 entriesDir 缺省语义与家族 registry 目录一致——文档锚点）
void registryDir;
