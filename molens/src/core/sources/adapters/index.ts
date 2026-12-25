// 专用适配器注册表（2026-12-24）：本机实测后共 13 款只读适配器全部实现并注册。
// 精确 usage：Claude / Codex / CodeArts / 千问 / ZCode / MiniMax / WPS 灵犀 / AutoClaw / GC Switch / cagent
// 估算口径：WorkBuddy / AtomCode；只读诊断：Qoder（本机无 token 用量字段）。

import { workbuddyAdapter } from './workbuddy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { atomcodeAdapter } from './atomcode.ts';
import { qoderAdapter } from './qoder.ts';
import { gcswitchAdapter, cagentAdapter } from './sqlite-specs.ts';
import { makeSessionAdapter, JSONL_SPECS } from './session-specs.ts';
import type { SourceAdapter } from './types.ts';

export const ADAPTERS: SourceAdapter[] = [
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderAdapter,
  ...JSONL_SPECS.map(makeSessionAdapter),
  gcswitchAdapter, cagentAdapter,
];
export {
  workbuddyAdapter, claudeAdapter, codexAdapter, atomcodeAdapter, qoderAdapter,
  gcswitchAdapter, cagentAdapter,
};
export { probeAdapters, type ProbeReport } from './probes.ts';
export type { SourceAdapter, AdapterResult } from './types.ts';
