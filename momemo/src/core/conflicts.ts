// 冲突仲裁（T5.2）：同 project 高相似内容 → 仲裁队列 → 人工确认合并/丢弃。
// 检测挂采集轮末（runCollect 的 postCollect 钩子）；裁决在总览页冲突区（合并=归档重复方）。

import type { MemoryEntry } from '@mofamily/kernel';
import type { MemoryStore } from './store.ts';
import type { VectorIndex } from './vector.ts';

/** 相似度阈值（0~1）：≥ 此值判为"同内容多来源"。v1 定 0.92——宁少报不误报，人工队列贵。 */
export const CONFLICT_THRESHOLD = 0.92;

/** 检测一批新条目与库内既有条目的冲突，命中入队（store.recordConflict 幂等）。 */
export async function detectConflicts(opts: {
  store: MemoryStore;
  vector: VectorIndex;
  entries: MemoryEntry[];
  threshold?: number;
  topk?: number;
  log?: (message: string) => void;
}): Promise<number> {
  const threshold = opts.threshold ?? CONFLICT_THRESHOLD;
  let detected = 0;
  for (const entry of opts.entries) {
    let hits: Array<{ id: string; score: number }>;
    try {
      hits = await opts.vector.search(entry.content, opts.topk ?? 5);
    } catch (error) {
      opts.log?.(`冲突检测跳过（向量不可用）: ${(error as Error).message}`);
      return detected; // embedding 挂了就整批跳过——检测是旁路，绝不阻塞采集
    }
    // 同 project 才算冲突（跨项目相似是正常现象）；排除自身（同 id 重采）
    // M1 修复：收集所有 twin（不再只取第一个），多重冲突全覆盖
    const twins = hits
      .filter(h => h.id !== entry.id && h.score >= threshold)
      .map(h => ({ hit: h, other: opts.store.getEntries([h.id])[0] }))
      .filter(x => x.other && x.other.project === entry.project && x.other.content !== entry.content);
    if (!twins.length) continue;
    for (const twin of twins) {
      // keep 取时间新者（设计：时间新者优先预选）——entry 更新则 entry 为 keep
      const keepIsNew = new Date(entry.time) >= new Date(twin.other.time);
      const recorded = await opts.store.recordConflict({
        project: entry.project,
        keepId: keepIsNew ? entry.id : twin.other.id,
        dupId: keepIsNew ? twin.other.id : entry.id,
        score: twin.hit.score,
      });
      if (recorded) {
        detected++;
        opts.log?.(`冲突入队: ${entry.id} ≈ ${twin.other.id}（score=${twin.hit.score.toFixed(3)}）`);
      }
    }
  }
  return detected;
}
