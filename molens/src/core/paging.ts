// 分页纯函数：用量页明细/榜单与设置页各表共用同一套「总页数 / 当前页切片」口径。
// 约定：page 从 1 开始；total 为 0 时页数仍为 1（界面显示「第 1 / 1 页」）。

/** 总页数（至少 1）。 */
export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1;
  return Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
}

/** 取第 page 页的切片（page 越界时返回空数组，由界面决定是否提示/重置）。 */
export function pageSlice<T>(items: readonly T[], page: number, pageSize: number): T[] {
  const size = Math.max(1, pageSize);
  const start = (Math.max(1, page) - 1) * size;
  return items.slice(start, start + size);
}

/** 把越界的页码夹回 [1, pageCount]。 */
export function clampPage(page: number, total: number, pageSize: number): number {
  return Math.min(Math.max(1, page), pageCount(total, pageSize));
}
