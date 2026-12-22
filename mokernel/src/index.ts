// @mofamily/kernel 导出面：六门——capability/adapter/schema/ipc/fs/log。
// 家族各产品只从这里 import，不深挖内部路径。

export { defineCapability, type CapabilityManifest, type DefineCapabilityInput, type CapabilityMcp } from './capability/defineCapability.ts';
export { register, heartbeat, unregister, list, registryEntriesDir, type RegistryResult } from './capability/registry.ts';
export { FAMILY_CAPABILITIES, type FamilyCapability } from './capability/capabilities.ts';
export { resolveCapability, type CapabilityProvider, type ResolveCapabilityOptions } from './capability/resolveCapability.ts';

export { FamilyAdapter, type ProbeResult, type SessionSummary, type AgentStatus, type DispatchCommand, type DispatchOutcome, type WriteResult } from './adapter/types.ts';

export { SOFTWARE, OWNER, SCHEMA_VERSION, type Software, type Owner } from './schema/constants.ts';
export { MemoryEntry, normalizeMemoryEntry } from './schema/memory.ts';
export { MemoryPack, normalizeMemoryPack, memoryPackToText } from './schema/memory-pack.ts';
export { SkillPack, normalizeSkillPack } from './schema/skill.ts';
export { CallEvent, normalizeCallEvent } from './schema/event.ts';
export { GraphNode, GraphEdge, normalizeGraphNode, normalizeGraphEdge } from './schema/graph.ts';

export { FamilyError, newToken, envelope, verifyEnvelope, bearerOf, tokenEquals, type Envelope } from './ipc/prepare.ts';
export { familyRequest, familyCall, type FamilyCallOptions, type FamilyRequestResult, type FamilyCallResult } from './ipc/family-call.ts';
export {
  FAMILY_API, familyApi, familyStatus,
  type FamilyProductId, type FamilyClientOptions, type FamilyResult, type FamilyMemberStatus,
  type BridgeChatMessage, type BridgeModel, type BridgeChatInput, type BridgeChatResult,
  type ContentRefinePoint, type ContentRefineRequest, type ContentRefineReference, type ContentRefineResult,
  type FamilyChatMessage, type FamilyChatRequest, type FamilyChatResult,
  type FamilySessionRecord, type FamilySessionListResult,
  type FamilySessionCreateInput, type FamilySessionCreateResult,
  type FamilySessionMessageInput, type FamilySessionMessageResult,
  type KbSourceSetting, type KbSettings, type KbScanInput, type KbScanResult, type KbSearchInput, type KbStats,
  type MomemoSearchInput, type MomemoSearchResult, type MomemoStats,
  type LedgerHealth, type LedgerSummary, type ChannelIngestResult,
  type CapabilityProviderRef, type CapabilityCallOptions,
} from './ipc/contracts.ts';

export { atomicWrite, acquireProcessLock } from './fs/atomicWrite.ts';
export { withOwner, pruneByOwner, ownerBlockBegin, ownerBlockEnd, readOwnerBlocks, upsertOwnerBlock, type Owner as OwnerAlias } from './fs/owner.ts';
export { familyRoot, productDir, modelsDir, registryDir, skillsRoot, pathWithin } from './fs/paths.ts';
export { probeDir, probeProcess, type DirProbeResult, type ProcessProbeResult } from './fs/probe.ts';

export { createLogger, type Logger, type LoggerOptions, type LogLevel, type LogRecord } from './log/logger.ts';

// MCP 接入规范（2026-12-20 新增，只增不改）：agent 服务按它提供两个标准工具，产品按它调用外部 agent。
export {
  MOFAMILY_MCP_PROTOCOL_VERSION, MOFAMILY_MCP_REQUIRED_METHODS, MOFAMILY_AGENT_INFO_TOOL, MOFAMILY_AGENT_RUN_TOOL, MOFAMILY_AGENT_STEPS,
  isMofamilyAgentStep, isMofamilyAgentRunInput, mofamilyToolName, splitMofamilyToolName, parseMofamilyAgentInfo, parseMofamilyAgentRunResult,
  type MofamilyAgentStep, type MofamilyAgentInfo, type MofamilyAgentRunRequest, type MofamilyAgentRunInput, type MofamilyAgentRunResult,
} from './agent/mcp-spec.ts';
