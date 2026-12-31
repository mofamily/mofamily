// 来源搜索串（P2-15，纯函数）：只拼稳定字段（名称/类型/说明/启动命令/路径）。
// 状态标签（已采集/采集中/源未变化）每 15 秒变化，绝不能参与搜索——否则同一关键词的匹配行会在下一轮采集时整体消失。

export interface SourceSearchFields {
  id: string;
  label: string;
  note?: string;
  startupCommand?: string;
  paths?: string[];
}

/** 拼出用于 includes() 的小写搜索串；detailedPaths 优先于 source.paths。 */
export function sourceSearchText(source: SourceSearchFields, detailedPaths?: string[]): string {
  const paths = detailedPaths ?? source.paths ?? [];
  return [
    source.label,
    source.id.startsWith('custom-') ? '自定义' : '预置',
    source.note ?? '',
    source.startupCommand ?? '',
    paths.join(' '),
  ].join(' ').toLowerCase();
}
