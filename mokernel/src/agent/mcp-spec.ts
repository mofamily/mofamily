// 墨家族 MCP 接入规范（2026-12-20 用户定案：接口由墨家族来定义）：传输参数、产品工具的命名、
// agent 服务必须提供的两个工具。这里只有常量、类型和校验函数，不带进程与网络代码。
// 规范正文见 docs/family/design/墨家族MCP接入规范.md；改这里时同步改那份文档。

import type { FamilyChatMessage } from '../ipc/contracts.ts';

/** MCP 的协议版本：与家族 MCP 网关、网关客户端使用的一致。 */
export const MOFAMILY_MCP_PROTOCOL_VERSION = '2025-06-18';

/** 规范要求实现的方法（ping 可选）。 */
export const MOFAMILY_MCP_REQUIRED_METHODS = ['initialize', 'tools/list', 'tools/call'] as const;

/** agent 服务必须提供的两个工具。 */
export const MOFAMILY_AGENT_INFO_TOOL = 'mofamily_agent_info';
export const MOFAMILY_AGENT_RUN_TOOL = 'mofamily_agent_run';

/** agent 能替家族产品做的步骤：甄别、联网验证、取正文、内容梳理、分片。 */
export type MofamilyAgentStep = 'analyze' | 'verify' | 'source' | 'refine' | 'chunk';

export const MOFAMILY_AGENT_STEPS: readonly MofamilyAgentStep[] = ['analyze', 'verify', 'source', 'refine', 'chunk'];

/** mofamily_agent_info 的返回。 */
export interface MofamilyAgentInfo {
  name: string;
  version: string;
  steps: MofamilyAgentStep[];
  models?: string[];
  notes?: string;
}

/** 一次请求：与墨坊的调用约定同形（消息进、回答出）。 */
export interface MofamilyAgentRunRequest {
  step: MofamilyAgentStep;
  skill: { id: string; version: string };
  messages: FamilyChatMessage[];
  temperature?: number;
}

/** mofamily_agent_run 的入参。 */
export interface MofamilyAgentRunInput {
  request: MofamilyAgentRunRequest;
  timeout_ms?: number;
}

/** mofamily_agent_run 的返回。 */
export interface MofamilyAgentRunResult {
  content: string;
  model?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isMessages(value: unknown): value is FamilyChatMessage[] {
  return Array.isArray(value) && value.every(item => isRecord(item)
    && (item.role === 'system' || item.role === 'user' || item.role === 'assistant')
    && typeof item.content === 'string');
}

export function isMofamilyAgentStep(value: unknown): value is MofamilyAgentStep {
  return typeof value === 'string' && (MOFAMILY_AGENT_STEPS as readonly string[]).includes(value);
}

/** 产品工具名：<产品>.<工具>（网关转发时按这个样子改名）。 */
export function mofamilyToolName(product: string, tool: string): string {
  return `${product}.${tool}`;
}

/** 拆开 <产品>.<工具>；不是这个样子时返回 null。 */
export function splitMofamilyToolName(name: string): { product: string; tool: string } | null {
  const index = name.indexOf('.');
  if (index <= 0 || index === name.length - 1) return null;
  return { product: name.slice(0, index), tool: name.slice(index + 1) };
}

/** 读出 agent 报上来的能力；不合格时返回 null（原因交给调用方按实际情况说明）。 */
export function parseMofamilyAgentInfo(value: unknown): MofamilyAgentInfo | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !value.name.trim()) return null;
  if (typeof value.version !== 'string') return null;
  if (!Array.isArray(value.steps)) return null;
  const steps: MofamilyAgentStep[] = [];
  for (const step of value.steps) {
    if (!isMofamilyAgentStep(step)) return null;
    if (!steps.includes(step)) steps.push(step);
  }
  if (!steps.length) return null;
  const models = value.models === undefined ? undefined
    : Array.isArray(value.models) && value.models.every(item => typeof item === 'string') ? value.models.filter((item): item is string => typeof item === 'string') : undefined;
  const notes = typeof value.notes === 'string' ? value.notes : undefined;
  return { name: value.name.trim(), version: value.version, steps, ...(models ? { models } : {}), ...(notes ? { notes } : {}) };
}

/** 读出 mofamily_agent_run 的返回；内容为空或结构不对时返回 null。 */
export function parseMofamilyAgentRunResult(value: unknown): MofamilyAgentRunResult | null {
  if (!isRecord(value) || typeof value.content !== 'string' || !value.content.trim()) return null;
  return { content: value.content, ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}) };
}

/** 校验一份 mofamily_agent_run 的入参是否合规（agent 服务端用来检查收到的请求）。 */
export function isMofamilyAgentRunInput(value: unknown): value is MofamilyAgentRunInput {
  if (!isRecord(value) || !isRecord(value.request)) return false;
  const request = value.request;
  if (!isMofamilyAgentStep(request.step)) return false;
  if (!isRecord(request.skill) || typeof request.skill.id !== 'string' || typeof request.skill.version !== 'string') return false;
  if (!isMessages(request.messages) || !request.messages.length) return false;
  if (request.temperature !== undefined && !(typeof request.temperature === 'number' && Number.isFinite(request.temperature))) return false;
  if (value.timeout_ms !== undefined && !(typeof value.timeout_ms === 'number' && Number.isFinite(value.timeout_ms) && value.timeout_ms > 0)) return false;
  return true;
}
