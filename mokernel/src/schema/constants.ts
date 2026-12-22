// 家族常量：软件标识、写入者标识、schema 版本。
// 这些值是家族契约的一部分——新增取值属于接口变更，须同步各消费方。

/** 接出方/数据源软件标识（schema 里 software 字段的约定取值）。 */
export const SOFTWARE = ['workbuddy', 'mofang', 'qoder', 'trae', 'dsh', 'mobridge-self'] as const;
export type Software = (typeof SOFTWARE)[number];

/**
 * 写入者标识（owner 标记纪律）：谁写进外部文件的条目就带谁的名字，
 * 摘除时只动自己的——与墨桥 sync 的 isOwnedEntry 同一纪律。
 */
export const OWNER = {
  mohub: 'mohub',
  momemo: 'momemo',
  mokb: 'mokb',
  molens: 'molens',
  mochannel: 'mochannel',
  mobridge: 'mobridge',
  manual: 'manual',
} as const;
export type Owner = (typeof OWNER)[keyof typeof OWNER];

/**
 * schema 版本：记忆包/事件/图谱结构的演进判定。
 * 读取方按版本分支兼容，绝不静默猜测字段含义。
 */
export const SCHEMA_VERSION = {
  memory: 1,
  skill: 1,
  event: 1,
  graph: 1,
  envelope: 1,
  registry: 1,
} as const;
