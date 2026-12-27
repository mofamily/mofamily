// 专用适配器注册表（2026-12-27）：15 款只读适配器默认调度。
// qoder 已由只读诊断升级为精确用量（chat_message.token_info）；第三方汇总表已剔除。

import { workbuddyAdapter } from './workbuddy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { atomcodeAdapter } from './atomcode.ts';
import { cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter, qoderUsageAdapter } from './sqlite-specs.ts';
import { makeSessionAdapter, JSONL_SPECS } from './session-specs.ts';
import { qoderCnAdapter } from './qoder-cn.ts';
import type { SourceAdapter } from './types.ts';

export const ADAPTERS: SourceAdapter[] = [
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderUsageAdapter, qoderCnAdapter,
  ...JSONL_SPECS.filter(s => s.id !== 'zcode').map(makeSessionAdapter),
  cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter,
];
export {
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderUsageAdapter, qoderCnAdapter,
  cagentAdapter, marvisAdapter, lingmaAdapter, zcodeAdapter,
};
export { probeAdapters, type ProbeReport } from './probes.ts';
export type { SourceAdapter, AdapterResult } from './types.ts';
