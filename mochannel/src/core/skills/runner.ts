// 技能运行器：把一个技能的一次请求交给 agent 处理，并留下调用记录（含技能编号与版本）。
// 架构口径（《墨家族生态扩展蓝图》）：墨渠对接的是 agent——墨坊是内置默认，外部 agent 可选（《外部Agent接入方案》）。
// 墨渠自己不持有模型，需要「想」的步骤一律交给 agent；技能只能通过这里发出请求，运行器不替技能做业务判断。
// 外部 agent 的接口由墨家族定义（《墨家族MCP接入规范》），墨渠不跟着某一家 agent 的私有协议走。

import { FAMILY_API, familyApi, familyStatus, type FamilyClientOptions } from '@mofamily/kernel';
import { withTrace, type CallRecorder, type CallStage, type CallTarget } from '../call-log.ts';
import type { Skill, SkillMessage } from './types.ts';
import { runAgent, DEFAULT_AGENT_TIMEOUT_MS, type AgentPick } from '../agents/router.ts';
import type { AgentRunner, AgentStep } from '../agents/types.ts';

export interface SkillStepOptions {
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** 替换底层传输（单元测试注入用）；生产不传。 */
  fetchImpl?: typeof fetch;
  /** 调用留痕入口。 */
  recorder?: CallRecorder;
  /** 单次请求的最长时间。 */
  timeoutMs?: number;
  /** 这一步由谁来做。不传或 kind='mofang' 走墨坊；kind='agent' 交给那个外部 agent（做不了就抛错，不换别人）。 */
  agent?: AgentPick;
  /** 替换外部 agent 的实际运行方式（单元测试注入用）；生产不传。 */
  agentRunner?: AgentRunner;
}

export interface SkillStepResult {
  content: string;
  model: string;
}

/** 调用记录里的阶段与外部 agent 的步骤一一对应。 */
const STAGE_OF_STEP: Record<AgentStep, CallStage> = { analyze: 'analyze', verify: 'verify', 'source': 'source-agent' };

/** 执行一步：组装消息 → 交给这一步该用的 agent → 记录发出与收回的内容。
 * 成败都留痕：墨坊没运行、超时、返回不合规、外部 agent 没回应，调用记录里都有一行「失败」及原因——
 * 以前失败的那次不留痕，轨迹上只剩一句结论，查不出对方到底回没回、回了什么。 */
export async function runSkillStep(
  skill: Skill,
  stage: CallStage,
  messages: SkillMessage[],
  temperature: number,
  options: SkillStepOptions,
): Promise<SkillStepResult> {
  const pick = options.agent ?? { kind: 'mofang' } as AgentPick;
  const request = JSON.stringify({ skill: `${skill.id}@${skill.version}`, messages, temperature });
  const skillRef = `${skill.id}@${skill.version}`;
  if (pick.kind === 'agent') {
    const agent = pick.agent;
    const step = (Object.keys(STAGE_OF_STEP) as AgentStep[]).find(key => STAGE_OF_STEP[key] === stage) ?? 'analyze';
    return withTrace(options.recorder, {
      stage,
      target: agent.id as CallTarget,
      path: `${agent.method}:${agent.id}`,
      request,
      skill: skillRef,
    }, async () => {
      const result = await runAgent(agent, { step, skill: { id: skill.id, version: skill.version }, messages, temperature }, {
        env: options.env, signal: options.signal, timeoutMs: options.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS, ...(options.agentRunner ? { runner: options.agentRunner } : {}),
      });
      return { result: { content: result.content, model: result.model ?? agent.name }, model: result.model ?? agent.name, response: result.content };
    });
  }
  const chatOptions: FamilyClientOptions = {
    env: options.env,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };
  return withTrace(options.recorder, {
    stage,
    target: 'mofang',
    path: FAMILY_API.mofang.chat,
    request,
    skill: skillRef,
  }, async () => {
    const result = await familyApi.mofang.chat({ messages, temperature, source: 'mochannel' }, chatOptions);
    if (!result.ok) throw new Error(`墨坊没有回应（${result.error}）`);
    return { result: result.data, model: result.data.model, response: result.data.content };
  });
}

/** 墨坊是否在线：registry 有活跃端点且健康端点有回应；不可用时返回原因，不抛错。 */
export async function agentReady(
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; message: string }> {
  const health = await familyStatus(['mofang'], { env, signal, timeoutMs: 3000, ...(fetchImpl ? { fetchImpl } : {}) });
  const peer = health[0];
  return peer?.online ? { ok: true, message: '墨坊在线' } : { ok: false, message: peer?.detail ?? '墨坊未运行' };
}

/** 这一步该用的 agent 现在能不能用。外部 agent 没有便宜的在线检查——它行不行，要到真正调用时才知道，
 *  所以这里只回答「可以去找它」，不提前下结论。 */
export async function stepAgentReady(
  pick: AgentPick,
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; message: string }> {
  if (pick.kind === 'agent') return { ok: true, message: `${pick.agent.name}（能不能用要到调用时才知道）` };
  return agentReady(env, signal, fetchImpl);
}

/** 这一步实际做事的 agent 的名字（状态文案、操作记录用）。 */
export function agentLabel(pick: AgentPick): string {
  return pick.kind === 'agent' ? pick.agent.name : '墨坊';
}
