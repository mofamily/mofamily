// 采集调度器（M2 + V17 多源）：遍历启用的采集器（MomemoCollector SPI）→ SQLite 真源
// → zvec 向量索引（失败入待索引队列）。可注入 timer：main 里用 setInterval；测试直接调 run()。
// V17 变更：deps 从单一 wbPaths 改为 collectors() 工厂（每轮动态求值——settings 源开关
// 改完下一轮即生效）；单源失败只记 perSource 不影响其他源。

import type { MemoryEntry } from '@mofamily/kernel';
import type { MomemoCollector } from '../adapters/collector.ts';
import type { MemoryStore } from './store.ts';
import type { VectorIndex } from './vector.ts';
import { throwIfAborted } from '../adapters/collector.ts';

export interface CollectorDeps {
  store: MemoryStore;
  vector: VectorIndex;
  /** 启用的采集器（工厂每轮求值：settings.collectSources 改动即时生效）。
   * 传入前按设置过滤好——这里不做开关逻辑，只按顺序跑。 */
  collectors: () => MomemoCollector[];
  log?: (message: string) => void;
  /** 采集轮末钩子（M5）：冲突检测（T5.2）+ 遗忘归档（T5.3）挂这里——main 注入，测试可不传。 */
  postCollect?: (entries: MemoryEntry[]) => Promise<void>;
  onProgress?: (progress: CollectProgress) => void;
}

export interface CollectProgress {
  stage: 'probing' | 'reading' | 'indexing' | 'retrying' | 'finishing';
  source?: string;
  completed: number;
  total?: number;
}

export interface SourceRunResult {
  source: string;
  collected: number;
  added: number;
  updated: number;
  /** 本源本轮向量索引成功数（失败的留在待索引队列）。 */
  indexed: number;
  /** 非空 = 本源本轮失败/不可用原因（probe 未通过记 'unavailable'）。 */
  error?: string;
}

export interface CollectRunResult {
  collected: number;
  added: number;
  updated: number;
  indexed: number;
  pendingAfter: number;
  /** 各源明细（V17 多源）：UI 按源展示采集结果。 */
  perSource: SourceRunResult[];
  canceled?: boolean;
}

/** 单源采集 + 入库 + 索引。索引失败逐条留在待索引队列（SQLite 已落盘，向量下次补）。 */
async function runOneCollector(
  collector: MomemoCollector,
  deps: CollectorDeps,
  signal: AbortSignal,
): Promise<{ result: SourceRunResult; entries: MemoryEntry[] }> {
  const { store, vector } = deps;
  let entries: MemoryEntry[];
  try {
    throwIfAborted(signal);
    deps.onProgress?.({ stage: 'probing', source: collector.id, completed: 0 });
    if (!(await collector.probe())) {
      return { result: { source: collector.id, collected: 0, added: 0, updated: 0, indexed: 0, error: 'unavailable' }, entries: [] };
    }
    deps.onProgress?.({ stage: 'reading', source: collector.id, completed: 0 });
    entries = await collector.collect(signal);
  } catch (error) {
    throwIfAborted(signal);
    deps.log?.(`源 ${collector.id} 采集失败（跳过）: ${(error as Error).message}`);
    return { result: { source: collector.id, collected: 0, added: 0, updated: 0, indexed: 0, error: (error as Error).message }, entries: [] };
  }

  const { added, updated } = await store.upsertMany(entries, { pendingIndex: true });
  let indexed = 0;
  const indexedIds: string[] = [];
  deps.onProgress?.({ stage: 'indexing', source: collector.id, completed: 0, total: entries.length });
  try {
    for (const entry of entries) {
      throwIfAborted(signal);
      try {
        await vector.upsert(entry);
        throwIfAborted(signal);
        indexedIds.push(entry.id);
        indexed++;
        deps.onProgress?.({ stage: 'indexing', source: collector.id, completed: indexed, total: entries.length });
      } catch (error) {
        deps.log?.(`向量索引失败（留在待索引队列）: ${entry.id}: ${(error as Error).message}`);
      }
    }
  } finally {
    if (indexedIds.length) await store.markIndexedBatch(indexedIds);
  }
  return { result: { source: collector.id, collected: entries.length, added, updated, indexed }, entries };
}

/**
 * 单轮采集（V17 多源）：
 *   1. 逐源 probe → collect → 幂等写 SQLite（整批标记待索引）→ 逐条写 zvec；
 *   2. 重试历史待索引条目（先补最早的）；
 *   3. 轮末旁路 postCollect（冲突检测 + 遗忘归档——失败只记日志，绝不影响采集主链路）。
 */
export async function runCollect(deps: CollectorDeps, signal?: AbortSignal): Promise<CollectRunResult> {
  const allEntries: MemoryEntry[] = [];
  const perSource: SourceRunResult[] = [];
  let added = 0;
  let updated = 0;
  let indexed = 0;

  for (const collector of deps.collectors()) {
    const { result, entries } = await runOneCollector(collector, deps, signal ?? new AbortController().signal);
    perSource.push(result);
    allEntries.push(...entries);
    added += result.added;
    updated += result.updated;
    indexed += result.indexed;
  }

  // 重试历史积压（含本轮失败）——先补最早的
  const pending = deps.store.pendingEntries(100);
  deps.onProgress?.({ stage: 'retrying', completed: 0, total: pending.length });
  const retryIds: string[] = [];
  try {
    for (const entry of pending) {
      throwIfAborted(signal);
      try {
        await deps.vector.upsert(entry);
        throwIfAborted(signal);
        retryIds.push(entry.id);
        indexed++;
        deps.onProgress?.({ stage: 'retrying', completed: indexed, total: pending.length });
      } catch (error) {
        deps.log?.(`待索引重试失败: ${entry.id}: ${(error as Error).message}`);
      }
    }
  } finally {
    if (retryIds.length) await deps.store.markIndexedBatch(retryIds);
  }

  const collected = perSource.reduce((sum, s) => sum + s.collected, 0);

  // 轮末旁路（M5）：冲突检测（本轮全部条目，多源一并参与）+ 遗忘归档——失败只记日志，绝不影响采集主链路
  throwIfAborted(signal);
  deps.onProgress?.({ stage: 'finishing', completed: 0 });
  if (deps.postCollect) {
    try {
      await deps.postCollect(allEntries);
    } catch (error) {
      deps.log?.(`轮末钩子失败（不影响采集）: ${(error as Error).message}`);
    }
  }

  return { collected, added, updated, indexed, pendingAfter: deps.store.pendingCount(), perSource };
}

/** 周期调度句柄。 */
export interface CollectorScheduler {
  /** 立即跑一轮（手动采集按钮也走这个）。返回本轮结果。 */
  run(): Promise<CollectRunResult>;
  /** 启动周期调度（间隔毫秒）。 */
  start(intervalMs: number): void;
  stop(): void;
  /** 硬中断当前采集；已提交的批次保留，下一轮可继续。 */
  cancel(): void;
  /** 调度是否在跑。 */
  running(): boolean;
  active(): boolean;
  /** 等待当前采集轮结束（不主动取消；退出流程先 cancel 再 await）。 */
  idle(): Promise<void>;
}

export function createScheduler(deps: CollectorDeps): CollectorScheduler {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<CollectRunResult> | null = null;
  let controller: AbortController | null = null;
  const tick = (): Promise<CollectRunResult> => {
    if (inFlight) return inFlight;
    controller = new AbortController();
    const current = controller;
    let task: Promise<CollectRunResult>;
    task = (async () => {
      try {
        const result = await runCollect(deps, current.signal);
        deps.onProgress?.({ stage: 'finishing', completed: 1, total: 1 });
        return result;
      } catch (error) {
        if (current.signal.aborted) deps.log?.('采集已由用户停止');
        else deps.log?.(`采集轮失败: ${(error as Error).message}`);
        return { collected: 0, added: 0, updated: 0, indexed: 0, pendingAfter: deps.store.pendingCount(), perSource: [], canceled: current.signal.aborted };
      } finally {
        inFlight = null;
        controller = null;
      }
    })();
    inFlight = task;
    return task;
  };
  return {
    run: tick,
    start(intervalMs: number) {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, intervalMs);
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
    cancel() {
      controller?.abort();
    },
    running: () => timer !== null,
    active: () => inFlight !== null,
    idle: async () => { if (inFlight) await inFlight.catch(() => {}); },
  };
}
