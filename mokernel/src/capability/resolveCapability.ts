// 能力路由（§10）：按能力名从注册表找在线提供方，支持调用方偏好顺序。
// 注册表分片已经带 TTL/心跳过滤；这里只做能力匹配与排序，不重新发明发现协议。

import { list } from './registry.ts';

export interface CapabilityProvider {
  id: string;
  name: string;
  port: number;
  version: string;
  lastSeen: string;
  /** 声明的能力（原样带回，调用方可据此二次判断）。 */
  capabilities: string[];
}

export interface ResolveCapabilityOptions {
  /** 偏好顺序：越靠前优先级越高；未列出的提供方排在后面。 */
  prefer?: readonly string[];
  env?: NodeJS.ProcessEnv;
  maxAgeMs?: number;
  /** 测试注入的时间基准；注册表 list 的 TTL 过滤同样使用它。 */
  now?: Date;
}

function timeOf(value: string): number {
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 返回声明该能力、心跳新鲜、port>0 的提供方；按 prefer 顺序，再按最近心跳排序。
 * 注册表读取失败时返回空数组——能力发现是锦上添花，不把调用方抛崩。
 */
export async function resolveCapability(name: string, opts: ResolveCapabilityOptions = {}): Promise<CapabilityProvider[]> {
  if (!name?.trim()) return [];
  const entries = await list({ env: opts.env, maxAgeMs: opts.maxAgeMs, now: opts.now }).catch(() => []);
  const rank = new Map((opts.prefer ?? []).map((id, index) => [id, index]));
  return entries
    .filter(entry => entry.port > 0 && Array.isArray(entry.capabilities) && entry.capabilities.includes(name))
    .map(entry => ({
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : entry.id,
      port: entry.port,
      version: typeof entry.version === 'string' ? entry.version : '',
      lastSeen: entry.lastSeen,
      capabilities: entry.capabilities,
    }))
    .sort((a, b) => {
      const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return timeOf(b.lastSeen) - timeOf(a.lastSeen);
    });
}
