// 遗忘策略（T5.3）：衰减排序 + 归档——设计文档第六节。
// score = similarity × recency × frequency（设计原文），v1 权重定案（开发期未做大规模实测，
// 如实标注：半衰期 30 天按设计；frequency 权重取温和值 0.2——后续按真实命中分布调）：
//   recency  = 0.5 ^ (距"最后活跃时间"的天数 / 30)   —— 半衰期 30 天
//     最后活跃时间 = last_hit_at（被检索命中过）?? time（从未命中按条目自身时间）
//   frequency = 0.8 + 0.2 × min(hits, 5) / 5          —— 命中越多越不容易沉底（封顶 +0.2）

export interface HitLike {
  id: string;
  score: number;
}

export interface RerankMeta {
  /** 条目自身时间（从未被命中时的衰减基准）。 */
  time: string;
  /** 被检索命中次数（main 在语义检索后 incrementHits）。 */
  hits: number;
  lastHitAt?: string | null;
}

/** recency 因子：半衰期 30 天（30 天不活跃权重减半）。坏时间取中性值 0.5（不猜数）。 */
export function recencyFactor(timeIso: string, now: Date = new Date(), halfLifeDays = 30): number {
  const time = new Date(timeIso).getTime();
  if (Number.isNaN(time)) return 0.5;
  const ageDays = Math.max(0, (now.getTime() - time) / (24 * 60 * 60 * 1000));
  return 0.5 ** (ageDays / halfLifeDays);
}

/** frequency 因子：温和加成（0 次命中 = 0.8，≥5 次 = 1.0）。 */
export function frequencyFactor(hits: number): number {
  return 0.8 + 0.2 * (Math.min(Math.max(hits, 0), 5) / 5);
}

/** 衰减重排：score' = score × recency × frequency，降序。metaLookup 缺失的 id 保持原样（不猜数）。 */
export function rerankHits<T extends HitLike>(
  hits: T[],
  metaLookup: (id: string) => RerankMeta | undefined,
  now: Date = new Date(),
): Array<T & { decayed: boolean }> {
  const reranked = hits.map(hit => {
    const meta = metaLookup(hit.id);
    if (!meta) return { ...hit, decayed: false };
    const recency = recencyFactor(meta.lastHitAt ?? meta.time, now);
    const freq = frequencyFactor(meta.hits);
    return { ...hit, score: hit.score * recency * freq, decayed: true };
  });
  return reranked.sort((a, b) => b.score - a.score);
}
