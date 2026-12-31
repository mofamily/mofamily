// 请求序号守卫（P2-14，纯逻辑）：异步加载只认最后一次发起请求的响应，丢弃过期响应。
// 用于采集历史列表/详情：快速改筛选、翻页或连点两行时，先发后到的响应不会把最新结果覆盖掉。

export interface RequestGuard {
  /** 开始一次新请求，返回本次请求序号。 */
  begin(): number;
  /** 该序号是否仍是最新一次请求（false = 过期响应，应丢弃）。 */
  isLatest(seq: number): boolean;
}

export function createRequestGuard(): RequestGuard {
  let latest = 0;
  return {
    begin: () => ++latest,
    isLatest: seq => seq === latest,
  };
}
