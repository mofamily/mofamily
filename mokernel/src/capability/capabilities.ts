// 家族能力名（§10 能力路由）：统一常量，避免各产品把能力字符串写散。
// 产品 manifest.capabilities 与 resolveCapability(name) 都使用这里的值。

export const FAMILY_CAPABILITIES = {
  /** 墨忆：语义记忆检索。 */
  memorySearch: 'memory-search',
  memoryStats: 'memory-stats',
  /** 墨库：知识库检索与图/时间线。 */
  kbSearch: 'kb-search',
  kbGraph: 'kb-graph',
  kbTimeline: 'kb-timeline',
  kbStats: 'kb-stats',
  /** 墨坊：家族统一模型通道。 */
  modelChat: 'model-chat',
  contentRefine: 'content-refine',
  /** 墨渠：内容接入与查询。 */
  contentIngest: 'content-ingest',
  channelQuery: 'channel-query',
  /** 墨镜：调用账本。 */
  ledger: 'ledger',
  ledgerHealth: 'ledger-health',
  ledgerSummary: 'ledger-summary',
  /** 墨枢/通用调度。 */
  dispatch: 'dispatch',
  aggregate: 'aggregate',
  memory: 'memory',
  skills: 'skills',
  familyHealth: 'family-health',
  localAiWorkbench: 'local-ai-workbench',
} as const;

export type FamilyCapability = typeof FAMILY_CAPABILITIES[keyof typeof FAMILY_CAPABILITIES];
