// 专用适配器注册表（2026-12-27）：15 款只读适配器默认调度。
// qoder 已由只读诊断升级为精确用量（chat_message.token_info）；第三方汇总表已剔除。
// 2026-12-28：商汤小浣熊独立成一款（原先被并进「WPS 灵犀 / 小浣熊」一行），共 16 款。

import { workbuddyAdapter } from './workbuddy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { atomcodeAdapter } from './atomcode.ts';
import { cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter, qoderUsageAdapter } from './sqlite-specs.ts';
import { makeSessionAdapter, JSONL_SPECS } from './session-specs.ts';
import { qoderCnAdapter } from './qoder-cn.ts';
import { xiaohuanxiongAdapter } from './xiaohuanxiong.ts';
import { minimaxAdapter } from './minimax.ts';
import { autoclawAdapter } from './autoclaw.ts';
import { lingxiAdapter } from './lingxi.ts';
import { piAdapter } from './pi.ts';
import { iflowAdapter } from './iflow.ts';
import { teleagentAdapter } from './teleagent.ts';
import { traeAdapter } from './trae.ts';
import { qianwenAdapter } from './qianwen.ts';
import { devecoAdapter } from './deveco.ts';
import type { SourceAdapter } from './types.ts';

export const ADAPTERS: SourceAdapter[] = [
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderUsageAdapter, qoderCnAdapter,
  // minimax / autoclaw 不走通用 session-spec：它们的 cacheRead 是**会话内累计值**，
  // 需要换算成每次调用的增量（见 adapters/cumulative-cache.ts）
  ...JSONL_SPECS.filter(s => s.id !== 'zcode' && s.id !== 'minimax' && s.id !== 'autoclaw' && s.id !== 'lingxi').map(makeSessionAdapter),
  cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter,
  xiaohuanxiongAdapter, minimaxAdapter, autoclawAdapter,
  lingxiAdapter,
  piAdapter, iflowAdapter, teleagentAdapter, traeAdapter, qianwenAdapter, devecoAdapter,
];
export {
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderUsageAdapter, qoderCnAdapter,
  cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter,
  xiaohuanxiongAdapter, minimaxAdapter, autoclawAdapter,
  lingxiAdapter,
  piAdapter, iflowAdapter, teleagentAdapter, traeAdapter, qianwenAdapter, devecoAdapter,
};
export { probeAdapters, type ProbeReport } from './probes.ts';
export type { SourceAdapter, AdapterResult } from './types.ts';
